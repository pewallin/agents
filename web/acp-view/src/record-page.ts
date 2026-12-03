// A page drawn from a thread's or the coordinator's record (threads rework, step 3, M1): it needs no
// agent and opens at once. The app reads the project's records (`agents watch --program`) and hands
// each page its record (`__agentsNextApplyRecord`); the page draws the conversation from it: the
// user's messages and answers, the agent's posts with a footer, one work line per turn, event lines
// only above a post they explain, at most one orange card, a failure said in place, and the live
// step list above the field. No tool calls, thoughts, model picker or context meter.
import { create } from "zustand";
import { PAGE_ENTRIES, definePageEntry } from "./bridge";

export type EntryKind = "message" | "post" | "report" | "card" | "answer" | "turn" | "edit" | "resolved" | "reopened";

export interface RecordEntry {
  id: string;
  at: string;
  kind: EntryKind;
  text?: string;
  from?: string;
  run?: string;
  notify?: string;
  card?: string;
  ask?: "question" | "permission" | "resolve";
  options?: string[];
  choice?: string;
  phase?: "start" | "end";
  outcome?: "ok" | "quiet" | "interrupted" | "failed";
  why?: string;
  post?: string;
  who?: string;
  /** A card for what a subagent asks in its terminal: Open Terminal answers it there. */
  terminal?: boolean;
}

export interface RecordRun { id: string; agent: string; start?: string; why?: string; startedAt: string; endedAt?: string; session?: string }

export interface RecordPageData {
  /** The project's name and its program folder, for the top line and the address. */
  project: string;
  program: string;
  /** A thread's task and title; none on the coordinator's page. */
  task?: string;
  title?: string;
  /** A thread's brief, folded to three lines on its page. */
  brief?: string;
  entries: RecordEntry[];
  runs: RecordRun[];
  steps?: { steps: string[]; done: number };
  /** needs-you, working, failed, idle or resolved: the listing's word, never this page's own. */
  state: string;
  /** The project's threads by task and title: a post that names a task links to its thread. */
  threads?: Array<{ task: string; title: string }>;
  /** The host does not answer (a remote project): what was last read, and since when. */
  stale?: { host: string; since: string };
}

export const useRecordPage = create<{ data: RecordPageData | null }>(() => ({ data: null }));

/** A subagent's transcript (threads rework, step 4): its session's log as the ACP view's updates,
 *  handed on from `from` (`agents watch --session`). `missing` while its log is not there yet. */
export interface TranscriptPush {
  from: number;
  updates: unknown[];
  times: Array<{ startedAt: number; endedAt?: number }>;
  ended: boolean;
  missing?: boolean;
  harness?: string;
  cwd?: string;
}

export const useTranscript = create<{ updates: unknown[]; times: TranscriptPush["times"]; ended: boolean; missing: boolean; arrived: boolean; cwd?: string }>(
  () => ({ updates: [], times: [], ended: false, missing: false, arrived: false }),
);

/** What a push does to the transcript the page has: from 0 it starts again; from its end it adds;
 *  from anywhere else it is a push the page has partly (it keeps what it has). */
export function takeTranscript(have: unknown[], push: TranscriptPush): unknown[] {
  if (push.from === 0) return push.updates;
  if (push.from === have.length) return [...have, ...push.updates];
  if (push.from < have.length && push.from + push.updates.length > have.length) return [...have, ...push.updates.slice(have.length - push.from)];
  return have;
}

if (typeof window !== "undefined") {
  definePageEntry(PAGE_ENTRIES.applyRecord, (value: RecordPageData) => {
    useRecordPage.setState({ data: value }, true);
  });
  definePageEntry(PAGE_ENTRIES.applyTranscript, (value: TranscriptPush) => {
    const have = useTranscript.getState();
    useTranscript.setState({
      updates: takeTranscript(have.updates, value), times: value.times ?? [], ended: Boolean(value.ended),
      missing: Boolean(value.missing), arrived: true, ...(value.cwd ? { cwd: value.cwd } : {}),
    });
  });
}

export type PageItem =
  | { kind: "you"; id: string; at: string; text: string; answers?: string }
  | { kind: "post"; id: string; at: string; text: string; edited?: string }
  | { kind: "work"; id: string; run?: string; startedAt: string; endedAt?: string; working: boolean }
  | { kind: "event"; id: string; at: string; text: string }
  | { kind: "card"; id: string; at: string; card: string; ask: string; text: string; options?: string[]; run?: string; terminal?: boolean }
  | { kind: "failure"; id: string; at: string; outcome: "interrupted" | "failed"; why?: string; agent?: string; ms?: number };

/**
 * The conversation as the page draws it. A quiet turn leaves nothing; a turn that posts nothing
 * shows only its work line. The one card shown is the open one; a failure shows only while it is
 * the last thing that happened (the red goes as soon as anything new happens).
 */
export function pageItems(entries: RecordEntry[], runs: RecordRun[] = []): PageItem[] {
  const items: PageItem[] = [];
  const edits = new Map<string, RecordEntry>();
  const answered = new Map<string, RecordEntry>();
  for (const entry of entries) {
    if (entry.kind === "edit" && entry.post) edits.set(entry.post, entry);
    if (entry.kind === "answer" && entry.card) answered.set(entry.card, entry);
  }
  const cardText = new Map(entries.filter((entry) => entry.kind === "card" && entry.card).map((entry) => [entry.card!, entry.text ?? ""]));
  const work = new Map<string, Extract<PageItem, { kind: "work" }>>();
  const agentOf = (run?: string) => runs.find((entry) => entry.id === run)?.agent;
  let lastEvent: PageItem | undefined;
  for (const entry of entries) {
    switch (entry.kind) {
      case "message":
        // An agent's words (it made the project with this goal) are never shown as the user's.
        if (entry.from && entry.from !== "user") items.push({ kind: "event", id: entry.id, at: entry.at, text: `${entry.who ?? "An agent"}: ${entry.text ?? ""}` });
        else items.push({ kind: "you", id: entry.id, at: entry.at, text: entry.text ?? "" });
        break;
      case "answer":
        if (entry.text) items.push({ kind: "you", id: entry.id, at: entry.at, text: entry.text, answers: cardText.get(entry.card ?? "") });
        break;
      case "post": {
        const edit = edits.get(entry.id);
        items.push({ kind: "post", id: entry.id, at: entry.at, text: edit?.text ?? entry.text ?? "", ...(edit ? { edited: edit.at } : {}) });
        break;
      }
      case "turn": {
        const key = entry.run ?? "";
        if (entry.phase === "start") {
          const line = { kind: "work" as const, id: entry.id, run: entry.run, startedAt: entry.at, working: true };
          work.set(key, line);
          items.push(line);
        } else {
          const line = work.get(key);
          work.delete(key);
          if (line) {
            line.working = false;
            line.endedAt = entry.at;
            // A quiet turn leaves no trace at all.
            if (entry.outcome === "quiet") items.splice(items.indexOf(line), 1);
          }
          if (entry.outcome === "interrupted" || entry.outcome === "failed") {
            items.push({ kind: "failure", id: entry.id, at: entry.at, outcome: entry.outcome, ...(entry.why ? { why: entry.why } : {}), ...(agentOf(entry.run) ? { agent: agentOf(entry.run) } : {}), ...(line ? { ms: Date.parse(entry.at) - Date.parse(line.startedAt) } : {}) });
          }
        }
        break;
      }
      case "resolved":
      case "reopened":
        lastEvent = { kind: "event", id: entry.id, at: entry.at, text: entry.kind === "resolved" ? "Resolved" : "Reopened" };
        items.push(lastEvent);
        break;
      case "card":
        if (!answered.has(entry.card ?? "")) items.push({ kind: "card", id: entry.id, at: entry.at, card: entry.card ?? entry.id, ask: entry.ask ?? "question", text: entry.text ?? "", ...(entry.options ? { options: entry.options } : {}), ...(entry.run ? { run: entry.run } : {}), ...(entry.terminal ? { terminal: true } : {}) });
        break;
      default:
        break;
    }
  }
  void lastEvent;
  // At most one orange card: the latest open one.
  const cards = items.filter((item) => item.kind === "card");
  for (const card of cards.slice(0, -1)) items.splice(items.indexOf(card), 1);
  // A failure shows while nothing came after it.
  const failures = items.filter((item) => item.kind === "failure");
  for (const failure of failures) {
    if (items.indexOf(failure) !== items.length - 1) items.splice(items.indexOf(failure), 1);
  }
  // A work line whose turn ended without anything shown after it stays: it says the turn happened.
  return items;
}

/** The subagent that was running when `at` happened: the latest one whose span holds it. */
export function runAt(runs: RecordRun[], at: string): string | undefined {
  const time = Date.parse(at);
  const holding = runs.filter((run) => Date.parse(run.startedAt) <= time && (!run.endedAt || Date.parse(run.endedAt) >= time));
  return holding.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0]?.id;
}

/** Whether a turn is under way: the field queues (⏎) while one is. */
export function working(entries: RecordEntry[]): boolean {
  const last = [...entries].reverse().find((entry) => entry.kind === "turn");
  return last?.phase === "start";
}

/** An agent's name as people say it: "kiro-cli" is Kiro, "claude" Claude. */
export function agentLabel(agent: string): string {
  const name = agent.replace(/-cli$/, "");
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

/** The subagents icon's count and tooltip: "3 subagents · Claude running". */
export function subagentsLabel(runs: RecordRun[]): { count: number; title: string } {
  const running = runs.find((run) => !run.endedAt);
  const count = runs.length;
  const name = running ? `${agentLabel(running.agent)} running` : undefined;
  return { count, title: `${count} subagent${count === 1 ? "" : "s"}${name ? ` · ${name}` : ""}` };
}

/** What the failure box says: "Stopped unexpectedly after 4m (Claude ended)". */
export function failureText(item: Extract<PageItem, { kind: "failure" }>): string {
  const took = item.ms !== undefined && item.ms >= 60_000 ? ` after ${Math.round(item.ms / 60_000)}m` : "";
  if (item.outcome === "interrupted") return `Stopped unexpectedly${took}${item.why ? ` (${item.why})` : ""}`;
  return `Could not go on${item.why ? `: ${item.why}` : ""}`;
}
