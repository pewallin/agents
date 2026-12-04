// A page drawn from a thread's or the coordinator's record (threads rework, step 3, M1): it needs no
// agent and opens at once. The app reads the project's records (`agents watch --program`) and hands
// each page its record (`__agentsNextApplyRecord`); the page draws the conversation from it: the
// user's messages and answers, the agent's posts with a footer, one work line per turn, event lines
// only above a post they explain, at most one orange card, a failure said in place, and the live
// step list above the field. No tool calls, thoughts, model picker or context meter.
import { create } from "zustand";
import { PAGE_ENTRIES, definePageEntry } from "./bridge";
import type { SessionUsage } from "./usage";

export type EntryKind = "message" | "post" | "report" | "card" | "answer" | "turn" | "edit" | "resolved" | "reopened" | "notice";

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
  outcome?: "ok" | "quiet" | "stopped" | "interrupted" | "failed";
  why?: string;
  post?: string;
  who?: string;
  /** A card for what a subagent asks in its terminal: Open Terminal answers it there. */
  terminal?: boolean;
  /** A notice about a subagent (no output for long, a message that cannot reach it): its id, why,
   *  since when, and whether this entry ends it. */
  notice?: string;
  reason?: "silent" | "held";
  since?: string;
  ended?: boolean;
}

export interface RecordRun { id: string; agent: string; start?: string; why?: string; startedAt: string; endedAt?: string; session?: string }

export interface RecordPageData {
  /** The project's name and its program folder, for the top line and the address. */
  project: string;
  program: string;
  /** A thread's task and title; none on the coordinator's page. */
  task?: string;
  title?: string;
  /** A thread's brief, folded away whole on its page. */
  brief?: string;
  /** What its subagent does right now, as its host says (now.json): the work line's step. */
  now?: { step: string; run?: string; at?: string };
  /** How full its subagent's context is, as its host last saw it. */
  usage?: { tokens: number; size?: number; cost?: { amount: number; currency: string }; run?: string; at?: string };
  /** The page host beside the record stream (page-host.ts): the chips resolve and peek through it. */
  host?: { url: string; token: string; cwd: string };
  /** What its worker last reported (report.json), shown at the top of its page. */
  report?: { state: string; line: string; at?: string };
  entries: RecordEntry[];
  runs: RecordRun[];
  steps?: { steps: string[]; done: number };
  /** needs-you, working, failed, idle or resolved: the listing's word, never this page's own. */
  state: string;
  /** The project's threads by task and title: a post that names a task links to its thread. */
  threads?: Array<{ task: string; title: string; state?: string }>;
  /** The host does not answer (a remote project): what was last read, and since when. */
  stale?: { host: string; since: string };
  /** The agent, model and effort this record runs (Project Agent Settings), from `agents watch`. */
  settings?: RecordSettings;
  /** The agents the user can choose, as their profiles in the app name them. */
  agents?: Array<{ title: string; command: string }>;
}

export interface Choice { value: string; name: string }

export interface AgentSetting {
  /** The command its TUI runs, as its profile has it. */
  agent: string;
  name: string;
  model?: string;
  effort?: string;
  /** Whether the agent takes a model, an effort. */
  takes: { model: boolean; effort: boolean };
  /** Why it takes no effort here (the agent has none, or Kiro's Auto model): said on the dimmed chip. */
  effortWhy?: string;
  /** Its approval level, always said: the chosen one, else what its command gives; its levels, mildest first. */
  approvals?: { value: string; levels: Choice[] };
  /** Why it has no approval level (Pi asks about nothing). */
  approvalsWhy?: string;
}

export interface RecordSettings extends AgentSetting {
  /** Where it comes from: a thread follows the workers, which follow the coordinator. */
  from: "coordinator" | "workers" | "thread";
  /** A thread's page: whether it follows the workers. */
  follows?: boolean;
  workers: AgentSetting & { follows: boolean };
  /** Another agent runs now (it keeps working until it rests), or it ends after its turn. */
  running?: { name: string; switching?: boolean };
  /** Each agent's models and efforts, by its name ("claude", "kiro"), as it last offered them. */
  choices: Record<string, { model?: Choice[]; effort?: Choice[] }>;
}

/** An agent's name as the CLI knows it ("kiro", "claude"), from its command. */
export function agentKey(command: string): string {
  const first = command.trim().split(/\s+/)[0] ?? "";
  const name = (first.split("/").pop() ?? "").toLowerCase();
  return name === "kiro-cli" || name === "kiro-cli-chat" ? "kiro" : name;
}

/** What a setting's menu lists: Default, the agent's choices, and the current one if it is none
 *  of them (an agent that has not run here yet offers none). */
export function settingChoices(offered: Choice[] | undefined, current: string | undefined): Choice[] {
  const list = [{ value: "default", name: "Default" }, ...(offered ?? [])];
  if (current && !list.some((choice) => choice.value === current)) list.push({ value: current, name: current });
  return list;
}

/** The name of a value among choices. */
export function choiceName(offered: Choice[] | undefined, value: string | undefined): string {
  if (!value) return "Default";
  return offered?.find((choice) => choice.value === value)?.name ?? value;
}

/** The agents a menu lists: the user's profiles, and the one it runs if no profile has it. */
export function agentOptions(agents: Array<{ title: string; command: string }> | undefined, current: AgentSetting): Array<{ title: string; command: string }> {
  const list = [...(agents ?? [])];
  if (!agentProfile(agents, current)) list.unshift({ title: current.name, command: current.agent });
  return list;
}

/** The profile a setting runs: the one with its command, else the one of the same agent (a project
 *  says "kiro-cli chat" where the profile says "kiro-cli"), so the list never shows it twice. */
export function agentProfile(agents: Array<{ title: string; command: string }> | undefined, setting: AgentSetting): { title: string; command: string } | undefined {
  const command = setting.agent.trim();
  return agents?.find((entry) => entry.command.trim() === command)
    ?? agents?.find((entry) => agentKey(entry.command) === agentKey(command));
}

/** The value the agent's menu has selected: its profile's command, else its own. */
export function agentValue(agents: Array<{ title: string; command: string }> | undefined, setting: AgentSetting): string {
  return agentProfile(agents, setting)?.command ?? setting.agent;
}

/** What the agent is called in the row: its profile's title, else the CLI's name for it. */
export function agentTitle(agents: Array<{ title: string; command: string }> | undefined, setting: AgentSetting): string {
  return agentProfile(agents, setting)?.title ?? setting.name;
}

/** The line above the field while another agent than the chosen one runs. */
export function switchLine(settings: RecordSettings, title: string): string | undefined {
  const running = settings.running;
  if (!running) return undefined;
  if (running.switching) return `${running.name} stops after this turn. ${title} takes your next message.`;
  return `${running.name} keeps working until it rests. ${title} takes over at the next start.`;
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

/** What the user just sent from this page and the record does not have yet: shown at once as
 *  their bubble with a working line under it, so nothing waits on the app (Peter, 2026-12-03:
 *  silent for seconds before "Working"). The record's own message takes its place. */
export interface PendingSend { id: string; text: string; at: string; task?: string }
export const usePendingSends = create<{ sends: PendingSend[] }>(() => ({ sends: [] }));

/** Sends the record has by now leave: its message with the same words, or its answer to the open
 *  question (what the user writes while a question waits answers it), at most a minute earlier.
 *  An answer missed here drew the user's words twice, Working between (Peter, 2026-12-04). */
export function settledSends(sends: PendingSend[], entries: RecordEntry[]): PendingSend[] {
  return sends.filter((send) => !entries.some((entry) => (entry.kind === "message" ? (entry.from ?? "user") === "user" : entry.kind === "answer")
    && (entry.text ?? "").trim() === send.text.trim() && Date.parse(entry.at) >= Date.parse(send.at) - 60_000));
}

/** What the app could not do for the page, said above its field until something else is. */
export const useRecordNotice = create<{ text: string | null }>(() => ({ text: null }));

if (typeof window !== "undefined") {
  definePageEntry(PAGE_ENTRIES.recordNotice, (text: string | null) => {
    useRecordNotice.setState({ text: typeof text === "string" && text.trim() ? text.trim().slice(0, 300) : null });
  });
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
  | { kind: "work"; id: string; run?: string; startedAt: string; endedAt?: string; working: boolean; woken?: boolean }
  | { kind: "event"; id: string; at: string; text: string }
  | { kind: "relay"; id: string; at: string; who: string; text: string }
  | { kind: "card"; id: string; at: string; card: string; ask: string; text: string; options?: string[]; run?: string; terminal?: boolean }
  | { kind: "failure"; id: string; at: string; outcome: "interrupted" | "failed"; why?: string; agent?: string; ms?: number }
  | { kind: "notice"; id: string; at: string; reason: "silent" | "held" | "limited"; text: string; since?: string; agent?: string; run?: string };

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
  // What each permission card asked, as a trace says it ("Read File" of "May it: Read File?").
  const permissionOf = new Map(entries.filter((entry) => entry.kind === "card" && entry.ask === "permission" && entry.card)
    .map((entry) => [entry.card!, shortAsk((entry.text ?? "").replace(/^May it: /, "").replace(/\?$/, ""))]));
  const work = new Map<string, Extract<PageItem, { kind: "work" }>>();
  const agentOf = (run?: string) => runs.find((entry) => entry.id === run)?.agent;
  let lastEvent: PageItem | undefined;
  // Whether the page shows what the next turn answers (the user's words, a coordinator's message):
  // a turn nothing on the page began (a wake: a thread's news, a reminder) shows no Working line,
  // and stays without one unless it posts (Peter, 2026-12-04: a row came and went on every quiet
  // wake of the coordinator).
  let asked = false;
  for (const entry of entries) {
    if ((entry.kind === "message") || (entry.kind === "answer" && entry.text)) asked = true;
    switch (entry.kind) {
      case "message":
        // An agent's words (it made the project with this goal) are never shown as the user's.
        // Another agent's words to it (its coordinator's, or the goal of the agent that made the
        // project) fold to one quiet row the user opens to debug (Peter, 2026-12-04).
        if (entry.from && entry.from !== "user") items.push({ kind: "relay", id: entry.id, at: entry.at, who: entry.from === "coordinator" ? "Coordinator" : entry.who ?? "An agent", text: entry.text ?? "" });
        else items.push({ kind: "you", id: entry.id, at: entry.at, text: entry.text ?? "" });
        break;
      case "answer":
        if (entry.text) items.push({ kind: "you", id: entry.id, at: entry.at, text: entry.text, answers: cardText.get(entry.card ?? "") });
        // A permission the user answered stays as one quiet line where its card was: what they
        // allowed is on record, and what came after hardly moves.
        else if (entry.choice && permissionOf.has(entry.card ?? "")) {
          items.push({ kind: "event", id: entry.id, at: entry.at, text: `${entry.choice}: ${permissionOf.get(entry.card ?? "")}` });
        }
        break;
      case "post": {
        const edit = edits.get(entry.id);
        items.push({ kind: "post", id: entry.id, at: entry.at, text: edit?.text ?? entry.text ?? "", ...(edit ? { edited: edit.at } : {}) });
        break;
      }
      case "turn": {
        const key = entry.run ?? "";
        if (entry.phase === "start") {
          // A turn that never said it ended (it hung, or its subagent went without a word) is
          // over once a later turn starts, of the same subagent or another: one works at a time.
          for (const [other, open] of work) {
            open.working = false;
            work.delete(other);
          }
          const line = { kind: "work" as const, id: entry.id, run: entry.run, startedAt: entry.at, working: true, ...(asked ? {} : { woken: true }) };
          asked = false;
          work.set(key, line);
          items.push(line);
        } else {
          const line = work.get(key);
          work.delete(key);
          if (line) {
            line.working = false;
            line.endedAt = entry.at;
            // A quiet turn leaves no trace at all, nor a wake's that posted nothing.
            const posted = items.slice(items.indexOf(line) + 1).some((item) => item.kind === "post");
            if (entry.outcome === "quiet" || (line.woken && !posted && entry.outcome === "ok")) items.splice(items.indexOf(line), 1);
          }
          // A turn someone stopped says so in a quiet line, not as a failure.
          if (entry.outcome === "stopped") items.push({ kind: "event", id: entry.id, at: entry.at, text: "Stopped" });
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
  // A thread resolved now says so in the bar over its field, not also as a line at its end.
  if (lastEvent?.kind === "event" && lastEvent.text === "Resolved") items.splice(items.indexOf(lastEvent), 1);
  // At most one orange card: the latest open one.
  const cards = items.filter((item) => item.kind === "card");
  for (const card of cards.slice(0, -1)) items.splice(items.indexOf(card), 1);
  // A failure shows while nothing came after it.
  const failures = items.filter((item) => item.kind === "failure");
  for (const failure of failures) {
    if (items.indexOf(failure) !== items.length - 1) items.splice(items.indexOf(failure), 1);
  }
  // The user's last message no turn has started on yet: its work line shows at once, working
  // from when it was sent, and the turn's own line takes its place when it starts.
  // The user's or its coordinator's: either starts the thread's work.
  const lastMessage = [...entries].reverse().find((entry) => entry.kind === "message");
  const lastStart = [...entries].reverse().find((entry) => entry.kind === "turn" && entry.phase === "start");
  if (lastMessage && (!lastStart || Date.parse(lastStart.at) < Date.parse(lastMessage.at)) && ![...work.values()].some((line) => line.working)
    && !entries.some((entry) => entry.kind === "turn" && entry.phase === "end" && Date.parse(entry.at) > Date.parse(lastMessage.at))) {
    items.push({ kind: "work", id: `waiting-${lastMessage.id}`, startedAt: lastMessage.at, working: true });
  }
  // A turn whose subagent has ended is not under way, whether or not its end was written.
  for (const open of work.values()) {
    const run = runs.find((entry) => entry.id === open.run);
    if (run?.endedAt) open.working = false;
  }
  // The turn under way is last, under what its agent has posted in it, by the field (Peter,
  // 2026-12-04), as the ACP view's Working is; only the open card waits below it.
  const working = items.filter((item) => item.kind === "work" && item.working);
  if (working.length) {
    for (const line of working) items.splice(items.indexOf(line), 1);
    // A wake's turn shows nothing while it works (the title's mark says it works): a row only
    // once it has something to show.
    for (const line of [...working]) if (line.kind === "work" && line.woken && !items.some((item) => item.kind === "post" && Date.parse(item.at) >= Date.parse(line.startedAt))) working.splice(working.indexOf(line), 1);
    let at = items.length;
    while (at > 0 && items[at - 1].kind === "card") at -= 1;
    items.splice(at, 0, ...working);
  }
  // The notice that stands about a subagent, last: what keeps the work from going on.
  const ended = new Set(entries.flatMap((entry) => (entry.kind === "notice" && entry.ended && entry.notice ? [entry.notice] : [])));
  const notice = [...entries].reverse().find((entry) => entry.kind === "notice" && !entry.ended && !ended.has(entry.notice ?? ""));
  if (notice) items.push({ kind: "notice", id: notice.id, at: notice.at, reason: notice.reason ?? "silent", text: notice.text ?? "", ...(notice.since ? { since: notice.since } : {}), ...(agentOf(notice.run) ? { agent: agentOf(notice.run) } : {}), ...(notice.run ? { run: notice.run } : {}) });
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
export function working(entries: RecordEntry[], runs: RecordRun[] = []): boolean {
  const last = [...entries].reverse().find((entry) => entry.kind === "turn");
  return last?.phase === "start" && !runs.find((run) => run.id === last.run)?.endedAt;
}

/** An agent's name as people say it: "kiro-cli" is Kiro, "claude" Claude. */
export function agentLabel(agent: string): string {
  const name = agent.replace(/-cli$/, "");
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

/** Why a subagent started, and why it ended, in plain words for the subagents page. A run line
 *  keeps one `why`: its start's while it runs, its end's once it has ended. */
export function subagentLine(run: RecordRun): string {
  const started = run.start === "replaced" ? "Started again by the coordinator"
    : run.start === "continued" ? "Picked up where the one before stopped"
    : "Started";
  const why = (run.why ?? "").trim();
  if (run.endedAt) return why ? `${started} · ended: ${why}` : started;
  if (!why || why === "its coordinator started it again") return started;
  if (why === "the user wrote") return "Started when you wrote";
  if (/ made the project$/.test(why)) return "Started on the project's goal";
  return `${started}: ${why}`;
}

/** What a thread is for, from its brief: its first line that says so, without a heading, the
 *  role line or a "Goal:" label. */
export function briefGoal(brief: string): string | undefined {
  const line = brief.split("\n").map((text) => text.trim())
    .find((text) => text && !text.startsWith("#") && !/^ROLE:/i.test(text) && !/^\*{0,2}(goal|context|done when|report)\*{0,2}:?\*{0,2}$/i.test(text));
  return line?.replace(/^\*{0,2}goal\*{0,2}:\*{0,2}\s*/i, "");
}

/** A worker's report state as the top of its page says it. */
export function reportWord(state: string): string {
  return ({ done: "Done", blocked: "Blocked", progress: "In progress", "ask-user": "Waits for you", "ask-coordinator": "Asked the coordinator", started: "Started" } as Record<string, string>)[state] ?? state;
}

/** The subagents icon's count and tooltip: "3 subagents · Claude running". */
/** What the subagents icon says: how many run now (Peter, 2026-12-04: ended ones are history,
 *  not a count beside the icon), and what it opens: the one running, else the only one there was,
 *  else the list. */
export function subagentsLabel(runs: RecordRun[]): { count: number; title: string; opens?: string } {
  const running = runs.filter((run) => !run.endedAt);
  const earlier = subagentSessions(runs).filter((session) => !session.running).length;
  const name = running.length === 1 ? `${agentLabel(running[0].agent)} running` : running.length ? `${running.length} running` : "None running";
  const opens = running.length === 1 ? running[0].id : running.length === 0 && runs.length === 1 ? runs[0].id : undefined;
  return { count: running.length, title: `${name}${earlier ? ` · ${earlier} earlier` : ""}`, ...(opens ? { opens } : {}) };
}

/** A record's subagents as the Subagents page lists them: one row per session, its latest run
 *  standing for it (a run that went on in the session before it is the same subagent), newest
 *  first; `runs` how many runs it had. */
export function subagentSessions(runs: RecordRun[]): Array<{ run: RecordRun; runs: number; running: boolean }> {
  const bySession = new Map<string, RecordRun[]>();
  for (const run of runs) {
    const key = run.session ? `s:${run.session}` : `r:${run.id}`;
    bySession.set(key, [...(bySession.get(key) ?? []), run]);
  }
  return [...bySession.values()]
    .map((all) => {
      const sorted = [...all].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
      return { run: sorted.find((run) => !run.endedAt) ?? sorted[0], runs: all.length, running: all.some((run) => !run.endedAt) };
    })
    .sort((a, b) => Date.parse(b.run.startedAt) - Date.parse(a.run.startedAt));
}

/**
 * What an answered permission names on a page: a tool's own short title as it is ("Read File"), a
 * shell line by the command it runs ("git commit …"), never the whole line with its paths and
 * arguments (coordinator test, 2026-12-04: the page read like a session log).
 */
export function shortAsk(asked: string): string {
  const text = asked.split("\n")[0].trim();
  if (text.length <= 40 && !text.includes("/")) return text;
  // Past variables set and a cd at the start: the command that does the work.
  const commands = text.split(/\s*(?:&&|\|\||;|\|)\s*/).filter((part) => part && !/^[A-Za-z_][A-Za-z0-9_]*=\S*$/.test(part) && !/^cd\s/.test(part));
  const first = commands[0] ?? text;
  const words = first.split(/\s+/);
  const name = (words[0] ?? "").replace(/^["']|["']$/g, "").split("/").pop() || words[0] || text;
  const sub = words.slice(1, 3).filter((word) => /^[a-z][a-z-]*$/.test(word));
  const short = [name, ...sub].join(" ");
  return short.length < first.length || commands.length > 1 ? `${short} …` : short;
}

/** What a notice says, counted on: "No output from Kiro for 14m". */
export function noticeText(item: Extract<PageItem, { kind: "notice" }>, now: number): string {
  if (item.reason === "silent" && item.since) {
    const minutes = Math.max(1, Math.round((now - Date.parse(item.since)) / 60_000));
    return `No output from ${agentLabel(item.agent ?? "its agent")} for ${minutes}m`;
  }
  return item.text;
}

/** What the failure box says: "Stopped unexpectedly after 4m (Claude ended)". */
export function failureText(item: Extract<PageItem, { kind: "failure" }>): string {
  const took = item.ms !== undefined && item.ms >= 60_000 ? ` after ${Math.round(item.ms / 60_000)}m` : "";
  if (item.outcome === "interrupted") return `Stopped unexpectedly${took}${item.why ? ` (${item.why})` : ""}`;
  return `Could not go on${item.why ? `: ${item.why}` : ""}`;
}

/** The app's rule for a large context (InventoryContextPill.largeContextTokens): past it every
 *  request costs more, and the page offers to compact or start afresh; nothing happens by itself. */
export const LARGE_CONTEXT_TOKENS = 150_000;

/** The field's gauge and spend (the ACP view's ring): the newest run's usage as its agent last
 *  gave it; nothing from an earlier run, or when the agent gave none, never a figure of another
 *  session's. */
export function pageUsage(data: Pick<RecordPageData, "usage" | "runs">): SessionUsage | undefined {
  const usage = data.usage;
  const newest = data.runs.reduce<RecordRun | undefined>((best, run) => (!best || run.startedAt > best.startedAt ? run : best), undefined);
  if (!usage || !usage.run || !newest || usage.run !== newest.id) return undefined;
  if (!(usage.tokens > 0) && !usage.cost) return undefined;
  return { used: usage.tokens, size: usage.tokens > 0 && usage.size && usage.size > 0 ? usage.size : 0, ...(usage.cost ? { cost: usage.cost } : {}) };
}

/** The context warning a page shows over its field: the running subagent's context past the
 *  rule, "152k context"; nothing for an ended run or a small context. */
export function contextWarning(data: Pick<RecordPageData, "usage" | "runs">): string | undefined {
  const usage = data.usage;
  if (!usage || usage.tokens < LARGE_CONTEXT_TOKENS) return undefined;
  const run = usage.run ? data.runs.find((entry) => entry.id === usage.run) : undefined;
  if (!run || run.endedAt) return undefined;
  return `${Math.round(usage.tokens / 1000)}k context`;
}
