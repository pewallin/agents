// A page drawn from a thread's or the coordinator's record (threads rework, step 3, M1): it needs no
// agent and opens at once. The app reads the project's records (`agents watch --program`) and hands
// each page its record (`__agentsNextApplyRecord`); the page draws the conversation from it: the
// user's messages and answers, the agent's posts with a footer, one work line per turn, event lines
// only above a post they explain, at most one orange card, a failure said in place, and the live
// step list above the field. No tool calls, thoughts, model picker or context meter.
import { create } from "zustand";
import { PAGE_ENTRIES, definePageEntry } from "./bridge";
import type { SessionUsage } from "./usage";
import type { SentAttachment } from "./session-state";
import { askWords, type AskedToolCall } from "../../../src/permission-ask";
import { NO_AGENT_MS, workUnderWay } from "../../../src/record-work";

export type EntryKind = "message" | "post" | "report" | "card" | "answer" | "turn" | "edit" | "resolved" | "reopened" | "started" | "notice" | "deleted" | "restored" | "purged";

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
  /** A permission card's tool call and its options' kinds (src/acp-host.ts permissionCard). */
  tool?: AskedToolCall;
  kinds?: string[];
  choice?: string;
  phase?: "start" | "end";
  outcome?: "ok" | "quiet" | "stopped" | "interrupted" | "failed" | "compacted" | "compact-failed";
  why?: string;
  post?: string;
  who?: string;
  /** A card for what a subagent asks in its terminal: Open Terminal answers it there. */
  terminal?: boolean;
  /** The page's own id for a message or answer it sent (its optimistic bubble's), and whether it
   *  was sent into the turn under way (steered). */
  cid?: string;
  steer?: boolean;
  /** The user's own messages from the project chat that a coordinator's message passes on (agent
   *  send --forward): shown as theirs; the whole message the agent got (its text) opens under them. */
  forwarded?: Array<{ id: string; at: string; text: string; name?: string; files?: string[] }>;
  /** Files a post or the user's message carries (copies in the record), shown under it. */
  files?: string[];
  /** The file each of a post's or a question's was copied from, in the same order (filesOnce). */
  sources?: string[];
  /** A turn its host's own note or a wake began, not a message (turn starts). */
  woke?: boolean;
  /** A notice about a subagent (no output for long, a message that cannot reach it): its id, why,
   *  since when, and whether this entry ends it. */
  notice?: string;
  reason?: NoticeReason;
  since?: string;
  ended?: boolean;
  /** A "resume" notice: when the record goes on by itself, and on its end, that it did. */
  until?: string;
  resumed?: boolean;
  /** What a failed turn met, and when its limit opens again (agent-trouble.ts). */
  trouble?: { kind: string; resetsAt?: string };
  /** The thread the coordinator started (a `started` entry), and its title then: no row of its own. */
  task?: string;
  title?: string;
  /** Delete From Here (a `deleted` entry): what it cut (its `from` is the first entry's id), how
   *  its agent forgot it, and the threads started in it (they stay); a `restored` entry names the
   *  cut it took back. */
  how?: "fork" | "fresh" | "none";
  said?: { messages: number; relayed: number; posts: number };
  started?: string[];
  /** Lines taken out of the queue: only those went, the turn that ran goes on. */
  only?: string[];
  deleted?: string;
}

export interface RecordRun { id: string; agent: string; start?: string; why?: string; startedAt: string; endedAt?: string; session?: string; freshNext?: boolean }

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
  /** The page host beside the record stream (record-host/loopback.ts): the chips resolve and peek through it. */
  host?: { url: string; token: string; cwd: string; pictures?: string };
  /** What its worker last reported (report.json), shown at the top of its page. */
  report?: { state: string; line: string; at?: string };
  entries: RecordEntry[];
  runs: RecordRun[];
  steps?: { steps: string[]; done: number };
  /** needs-you, working, failed, idle or resolved: the listing's word, never this page's own. */
  state: string;
  /** The project's threads by task and title: a post that names a task links to its thread. */
  threads?: Array<{ task: string; title: string; state?: string; pane?: string }>;
  /** The host does not answer (a remote project): what was last read, and since when. */
  stale?: { host: string; since: string };
  /** The agent, model and effort this record runs (Project Agent Settings), from `agents watch`. */
  settings?: RecordSettings;
  /** The agents the user can choose, as their profiles in the app name them. */
  agents?: Array<{ title: string; command: string }>;
  /** A long record comes in pages (cursor paging): its older entries are left out until the
   *  page asks for them (`earlier`), as the user scrolls up. */
  more?: boolean;
}

export interface Choice { value: string; name: string }

export interface AgentSetting {
  /** The command its TUI runs, as its profile has it; empty while the project has no agent. */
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
  /** Another agent than the chosen one ends the turn it is in, then hands over (switching). */
  running?: { name: string; switching?: boolean };
  /** Each agent's models and efforts, by its name ("claude", "kiro"), as it last offered them. */
  choices: Record<string, { model?: Choice[]; effort?: Choice[] }>;
  /** Compact when resting (Peter, 2026-12-09): this record's, where it comes from, the workers'
   *  default, and why its agent cannot compact (the choice is then dimmed with it). */
  restCompact?: RestCompact;
  /** The coordinator's page: how it takes its threads' notes, and who screens them. */
  notes?: NoteSettings;
}

/** How the coordinator takes its threads' notes (note-screening.ts, Peter 2026-12-20): screened by
 *  a cheap model, all held for its next line, or every one let in. The agent that screens (the
 *  chosen one, else `fallback`: the coordinator's when it can, else Claude) and its model when chosen. */
export interface NoteSettings { mode: "screen" | "hold" | "always"; agent: string; chosen?: string; model?: string; agents: string[]; fallback: string }

export const NOTE_MODES: Array<{ value: NoteSettings["mode"]; name: string; title: string }> = [
  { value: "screen", name: "Screened", title: "A cheap model reads each note and wakes the coordinator only when it should act now; the rest wait for its next turn" },
  { value: "hold", name: "Held", title: "Every note waits for the coordinator's next turn" },
  { value: "always", name: "Every note", title: "Every note wakes the coordinator two minutes on" },
];

/** What the screener's Agent row lists: the default (the coordinator's agent when it can screen,
 *  else Claude, by name), then each agent that can screen, by its profile's title. */
export function screenerOptions(notes: NoteSettings, agents: Array<{ title: string; command: string }> | undefined): Choice[] {
  const title = (agent: string) => agents?.find((entry) => agentKey(entry.command) === agent)?.title ?? agent.charAt(0).toUpperCase() + agent.slice(1);
  return [
    { value: "default", name: `Default (${title(notes.fallback)})` },
    ...notes.agents.map((agent) => ({ value: agent, name: title(agent) })),
  ];
}

export interface RestCompact { on: boolean; from: "coordinator" | "workers" | "thread"; workers: boolean; why?: string }

/** What the context menu's Compact when resting rows say, on the coordinator's page (its own and
 *  the workers' default) or a thread's (its own, and the workers' default to go back to when it
 *  differs). */
export function restCompactRows(rest: RestCompact | undefined, thread: boolean): Array<{ key: "self" | "workers" | "follow"; label: string; checked?: boolean }> {
  if (!rest) return [];
  if (!thread) return [
    { key: "self", label: "Compact when resting", checked: rest.on },
    { key: "workers", label: "Workers compact when resting", checked: rest.workers },
  ];
  // The workers' default row is always there (checked while the thread follows it), so the menu
  // keeps its height when a click makes the thread's own differ: it grows upwards, and a row that
  // came and went would move the one under the pointer.
  return [
    { key: "self", label: "Compact when resting", checked: rest.on },
    { key: "follow", label: `Use workers' default (${rest.workers ? "on" : "off"})`, checked: rest.from !== "thread" },
  ];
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
  if (!agentProfile(agents, current)) list.unshift({ title: agentTitle(agents, current), command: current.agent });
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

/** Where a project has no agent yet: nothing picks one for the user. */
export const CHOOSE_AGENT = "Choose agent";

/** What the agent is called in the row: its profile's title, else the CLI's name for it. */
export function agentTitle(agents: Array<{ title: string; command: string }> | undefined, setting: AgentSetting): string {
  if (!setting.agent) return CHOOSE_AGENT;
  return agentProfile(agents, setting)?.title ?? setting.name;
}

/** The line above the field while another agent than the chosen one ends the turn it is in. */
export function switchLine(settings: RecordSettings, title: string): string | undefined {
  const running = settings.running;
  if (!running?.switching) return undefined;
  return `${running.name} stops after this turn. ${title} takes your next message.`;
}

export const useRecordPage = create<{ data: RecordPageData | null }>(() => ({ data: null }));

/** What arrived since the page last drew: items it had not seen after the first it had. Older
 *  ones loaded above it (cursor paging) are not new and come without the arrival's fade. */
export function freshItems(items: PageItem[], seen: Set<string> | null): Set<string> {
  const fresh = new Set<string>();
  if (!seen) return fresh;
  const first = items.findIndex((item) => seen.has(item.id));
  if (first < 0) return fresh;
  for (let index = first + 1; index < items.length; index++) if (!seen.has(items[index].id)) fresh.add(items[index].id);
  return fresh;
}

/** The items the page draws: from the first it drew, while older ones it loaded wait for the
 *  scroll to rest (they go in above, where nothing the user sees moves). */
export function drawnItems<T extends { id: string }>(items: T[], from: string | null): T[] {
  if (!from) return items;
  const at = items.findIndex((item) => item.id === from);
  return at > 0 ? items.slice(at) : items;
}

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

/** `pushes`: how many pushes the page has had; with one it has only the session as it was when
 *  the page opened. */
export const useTranscript = create<{ updates: unknown[]; times: TranscriptPush["times"]; ended: boolean; missing: boolean; arrived: boolean; pushes: number; cwd?: string }>(
  () => ({ updates: [], times: [], ended: false, missing: false, arrived: false, pushes: 0 }),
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
export interface PendingSend { id: string; text: string; at: string; task?: string; steer?: boolean; attachments?: SentAttachment[];
  /** Why the app could not send it (its "Not sent" notice): the bubble says so, with Send Again. */
  failed?: string;
  /** What the page asked the app for, without its id: Send Again asks for it again under a new one. */
  body?: Record<string, unknown> }

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|heic|tiff?|bmp|svg)$/i;

/** The files sent with the user's message (copies in the record), as its bubble shows them. */
export function sentFiles(files: string[] | undefined): SentAttachment[] | undefined {
  if (!files?.length) return undefined;
  return files.map((path) => ({ kind: IMAGE_FILE.test(path) ? "image" : "file", name: path.split("/").pop() ?? path, path }));
}
export const usePendingSends = create<{ sends: PendingSend[] }>(() => ({ sends: [] }));

/** A send's own id, which the app hands the CLI (`--cid`) and its record entry keeps. */
export function sendID(now = Date.now()): string {
  return `c-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Sends the record has by now leave: the entry that carries their id (its message, or its answer
 *  to the open question). By identity, never by words or time (Peter, 2026-12-04). */
export function settledSends(sends: PendingSend[], entries: RecordEntry[]): PendingSend[] {
  const recorded = new Set(entries.flatMap((entry) => (entry.cid ? [entry.cid] : [])));
  // A host whose CLI keeps no ids (an older one on a remote host): the same words, recorded since.
  const unnamed = entries.filter((entry) => !entry.cid && (entry.kind === "message" ? (entry.from ?? "user") === "user" : entry.kind === "answer"));
  return sends.filter((send) => !recorded.has(send.id)
    && !unnamed.some((entry) => (entry.text ?? "").trim() === send.text.trim() && Date.parse(entry.at) >= Date.parse(send.at) - 60_000));
}

/** The page with what it sent and the record does not have yet: a steered one in the turn under
 *  way, above its work row, as is an answer to its open question; any other at the end, as the group it opens, with that group's row
 *  (the ids its recorded entry will have, so nothing is drawn again when it lands). Its bubble says
 *  how it goes (Peter, 2026-12-18): into the turn (steering), queued for the turn's end, or not
 *  sent: the app said it could not, or, with `now`, the record has not had it for UNRECORDED_MS
 *  (STEER_UNRECORDED_MS for a steer, which waits on the agent), said instead of a Working row
 *  that only hoped. */
export function withPendingSends(items: PageItem[], sends: PendingSend[], now?: number, runs: RecordRun[] = [], settings?: Pick<RecordSettings, "agent">): PageItem[] {
  if (!sends.length) return items;
  const shown = [...items];
  const runningWork = () => shown.findLastIndex((item) => item.kind === "work" && item.working);
  for (const send of sends) {
    const at = runningWork();
    // Steered, or the answer to the question that waits (the open card): in the turn under way.
    // So is any message while no turn has started on the last one yet (its row waits): both go to
    // the turn that takes them up.
    const waiting = at >= 0 && !(shown[at] as Extract<PageItem, { kind: "work" }>).run;
    const joins = waiting || send.steer || shown.some((item) => item.kind === "card" && item.ask === "question");
    // What is written while its open question waits answers it: no queue.
    const answering = shown.some((item) => item.kind === "card" && item.ask === "question" && !item.answered);
    const unrecorded = now !== undefined && now - Date.parse(send.at) >= (send.steer ? STEER_UNRECORDED_MS : UNRECORDED_MS);
    const mark: YouMark | undefined = send.failed || unrecorded ? { kind: "unsent", ...(send.failed ? { why: send.failed } : {}) }
      : at >= 0 && !waiting && !answering ? { kind: send.steer ? "steering" : "queued" }
      : undefined;
    const bubble: PageItem = { kind: "you", id: send.id, at: send.at, text: send.text, ...(send.attachments?.length ? { attachments: send.attachments } : {}), ...(mark ? { mark } : {}) };
    // The answer to the question that waits goes under it, where the record puts it.
    const asked = answering ? shown.findLastIndex((item) => item.kind === "card" && item.ask === "question" && !item.answered) : -1;
    if (asked > at && at >= 0) { shown.splice(asked + 1, 0, bubble); continue; }
    if (joins && at >= 0) { shown.splice(at, 0, bubble); continue; }
    // It opens the next group: a new session's line comes with it, as the record will draw it.
    const before = shown.flatMap((item) => ((item.kind === "work" || item.kind === "failure") && item.run ? [item.run] : [])).at(-1);
    const line = shown.some((item) => item.kind === "event" && item.ahead) ? undefined : sessionAhead(runs, settings, before, send.at);
    if (line) shown.push({ kind: "event", id: `g-${send.id}-session`, at: send.at, text: line, ahead: true });
    shown.push(bubble);
    if (at < 0 && mark?.kind !== "unsent") shown.push({ kind: "work", id: `g-${send.id}-work`, startedAt: send.at, working: true });
  }
  return shown;
}

/** Sends the app said it could not make (its "Not sent" notice): marked so, with its words, and
 *  kept on the page with Send Again, never dropped with what was written (Peter, 2026-12-18). One
 *  named by its id (`cid`) is the one; without, every send not yet recorded is. */
export function failedSends(sends: PendingSend[], why: string, cid?: string): PendingSend[] {
  return sends.map((send) => (cid ? send.id === cid : !send.failed) ? { ...send, failed: why } : send);
}

/** A press on a page that the agents CLI does (a card's answer, Resolve and Reopen, a setting)
 *  shows at once (Peter's rule: a press shows at once): the page is drawn as if the record had it
 *  until it does. One the app says it could not do goes back, with its notice above the field;
 *  one the record never shows goes back after PENDING_ACT_MS. `id` goes with the request (`cid`),
 *  so the notice names it. */
export interface PendingAct { id: string; at: string; body: Record<string, unknown>;
  /** It took the place of another press on the same control that the record had not shown yet. */
  over?: boolean }
export const usePendingActs = create<{ acts: PendingAct[] }>(() => ({ acts: [] }));
export const PENDING_ACT_MS = 15_000;
/** How long a press that changed another one's mind is held even when the record says the same:
 *  the record may be from before both, and show the first on its way to the last. */
export const PENDING_OVER_MS = 2_000;

/** The control a press is on: a later press on it takes the earlier one's place. */
function pressedControl(body: Record<string, unknown>): string {
  const task = typeof body.task === "string" ? body.task : "";
  if (body.action === "send") return JSON.stringify(["card", task, body.card]);
  if (body.action !== "settings") return JSON.stringify(["resolved", task]);
  const keys = Object.keys(body).filter((key) => !["action", "task", "target", "cid"].includes(key)).map((key) => (key === "follow" ? "agent" : key));
  return JSON.stringify(["settings", task, body.target, keys.sort()]);
}

/** The presses with a new one: only the last press on a control shows (Manual, then Bypass, then
 *  Manual again is Manual). */
export function withPress(acts: PendingAct[], press: PendingAct): PendingAct[] {
  const others = acts.filter((pending) => pressedControl(pending.body) !== pressedControl(press.body));
  return [...others, others.length < acts.length ? { ...press, over: true } : press];
}

/** When the presses are next looked at though no record came. */
export function pressesDue(acts: PendingAct[], now: number): number {
  return Math.min(...acts.map((pending) => {
    const at = Date.parse(pending.at);
    return pending.over && now - at < PENDING_OVER_MS ? at + PENDING_OVER_MS : at + PENDING_ACT_MS;
  }));
}

/** Whether a press is one the page shows before the record has it. */
export function shownAtOnce(body: Record<string, unknown>): boolean {
  return (body.action === "send" && typeof body.card === "string") || body.action === "resolve" || body.action === "reopen" || body.action === "settings";
}

/** The page as if the record had each press: an answer under its card, the thread resolved or
 *  open, a setting chosen. Presses for another record are left out. */
export function withPendingActs(data: RecordPageData, acts: PendingAct[]): RecordPageData {
  let shown = data;
  for (const pending of acts) {
    const { body } = pending;
    if ((typeof body.task === "string" && body.task ? body.task : undefined) !== data.task) continue;
    if (body.action === "send" && typeof body.card === "string") {
      if (shown.entries.some((entry) => entry.kind === "answer" && entry.card === body.card)) continue;
      const card = shown.entries.find((entry) => entry.kind === "card" && entry.card === body.card);
      if (!card) continue;
      const said = typeof body.text === "string" ? body.text : "";
      const answer: RecordEntry = { id: pending.id, at: pending.at, kind: "answer", card: body.card, from: "user", cid: pending.id, ...(card.ask === "permission" ? { choice: said } : { text: said }) };
      shown = { ...shown, entries: [...shown.entries, answer] };
    } else if (body.action === "resolve" || body.action === "reopen") {
      const resolved = body.action === "resolve";
      if ((shown.state === "resolved") !== resolved) shown = { ...shown, state: resolved ? "resolved" : "idle" };
    } else if (body.action === "settings" && shown.settings) {
      shown = { ...shown, settings: chosenSettings(shown.settings, body, Boolean(data.task)) };
    }
  }
  return shown;
}

/** The page of a resolved thread the user writes in: open from the press, with the lines that say so
 *  over the message, as the record will have it. They came after it and pushed it down. */
export function reopenedBySends(data: RecordPageData, sends: PendingSend[]): RecordPageData {
  const send = data.state === "resolved" ? settledSends(sends, data.entries).find((sent) => sent.task === data.task && !sent.failed) : undefined;
  if (!send) return data;
  return { ...data, state: "idle", entries: [...data.entries, { id: `${send.id}-reopened`, at: send.at, kind: "reopened" }] };
}

/** Settings with a choice made (`body`: a settings press), where the page shows it. */
function chosenSettings(settings: RecordSettings, body: Record<string, unknown>, thread: boolean): RecordSettings {
  const text = (key: string) => (typeof body[key] === "string" ? body[key] as string : undefined);
  const chosen = (setting: AgentSetting): AgentSetting => {
    let next = setting;
    // The CLI keeps the command as chosen: two profiles of one agent are two choices.
    const agent = text("agent");
    if (agent && agent !== setting.agent) next = { ...next, agent, ...(agentKey(agent) !== agentKey(setting.agent) ? { name: agentKey(agent) } : {}) };
    const model = text("model");
    if (model) next = { ...next, model: model === "default" ? undefined : model };
    const effort = text("effort");
    if (effort) next = { ...next, effort: effort === "default" ? undefined : effort };
    const approvals = text("approvals");
    if (approvals && next.approvals) next = { ...next, approvals: { ...next.approvals, value: approvals } };
    return next;
  };
  const target = text("target");
  const rest = text("restCompact");
  // Any choice of its own ends a thread's or the workers' following (agent-settings.ts writeSettings).
  const own = ["agent", "model", "effort", "approvals"].some((key) => text(key) !== undefined);
  if (target === "workers") {
    const workers = { ...settings.workers, ...chosen(settings.workers), follows: body.follow === true || (settings.workers.follows && !own) };
    const restCompact = rest && settings.restCompact ? { ...settings.restCompact, workers: rest === "on" } : settings.restCompact;
    return { ...settings, workers, ...(restCompact ? { restCompact } : {}) };
  }
  if ((target === "thread") !== thread) return settings;
  if (thread && body.follow === true) {
    if (settings.follows) return settings;
    const { workers } = settings;
    return { ...settings, agent: workers.agent, name: workers.name, model: workers.model, effort: workers.effort, ...(workers.approvals ? { approvals: workers.approvals } : {}), follows: true, from: "workers" };
  }
  let next: RecordSettings = { ...settings, ...chosen(settings) };
  if (thread && own) next = { ...next, follows: false, from: "thread" };
  if (rest && next.restCompact) {
    if (rest !== "follow" || next.restCompact!.from === "thread") next = { ...next, restCompact: rest === "follow" ? { ...next.restCompact, on: next.restCompact.workers, from: "workers" } : { ...next.restCompact, on: rest === "on", ...(thread ? { from: "thread" as const } : {}) } };
  }
  if (!thread && next.notes) {
    const wakes = text("noteWakes");
    const screener = text("screenerAgent");
    const screenerModel = text("screenerModel");
    let notes = next.notes;
    if (wakes === "screen" || wakes === "hold" || wakes === "always") notes = { ...notes, mode: wakes };
    if (screener) notes = screener === "default" ? { ...notes, chosen: undefined } : { ...notes, chosen: screener, agent: screener };
    if (screenerModel) notes = { ...notes, model: screenerModel === "default" ? undefined : screenerModel };
    next = { ...next, notes };
  }
  return next;
}

/** The presses the record does not show yet and that have not waited too long: one whose page
 *  the record already draws (its answer, its state, its setting) leaves. */
export function settledActs(acts: PendingAct[], data: RecordPageData, now: number): PendingAct[] {
  const drawn = (value: RecordPageData) => JSON.stringify({ state: value.state, settings: value.settings ?? null });
  return acts.filter((pending) => {
    const age = now - Date.parse(pending.at);
    if (age >= PENDING_ACT_MS) return false;
    if (pending.over && age < PENDING_OVER_MS) return true;
    const { body } = pending;
    if ((typeof body.task === "string" && body.task ? body.task : undefined) !== data.task) return true;
    if (body.action === "send") return !data.entries.some((entry) => entry.kind === "answer" && entry.card === body.card);
    return drawn(withPendingActs(data, [pending])) !== drawn(data);
  });
}

/** What the app could not do for the page, said above its field until something else is. */
export const useRecordNotice = create<{ text: string | null }>(() => ({ text: null }));

/** What the app could not do for the page (`cid`: the press or send it is about, when the app
 *  names it): said under a send's bubble, or above the field for anything else. */
export function takeRecordNotice(text: string | null, cid?: unknown): void {
  const said = typeof text === "string" && text.trim() ? text.trim().slice(0, 300) : null;
  const { sends } = usePendingSends.getState();
  // A press shown at once that the app could not do goes back, and its notice says so.
  const { acts } = usePendingActs.getState();
  if (typeof cid === "string" && acts.some((pending) => pending.id === cid)) {
    usePendingActs.setState({ acts: acts.filter((pending) => pending.id !== cid) });
    useRecordNotice.setState({ text: said });
    return;
  }
  const named = typeof cid === "string" && sends.some((send) => send.id === cid) ? cid : undefined;
  if (said && (named || (said.startsWith("Not sent") && sends.some((send) => !send.failed)))) {
    usePendingSends.setState({ sends: failedSends(sends, said.replace(/^Not sent:?\s*/, ""), named) });
    return;
  }
  useRecordNotice.setState({ text: said });
}

if (typeof window !== "undefined") {
  // `cid`: the send it is about, when the app names it. A send the app could not make is said under
  // its bubble, which stays with Send Again (failedSends), not above the field.
  definePageEntry(PAGE_ENTRIES.recordNotice, takeRecordNotice);
  definePageEntry(PAGE_ENTRIES.applyRecord, (value: RecordPageData) => {
    useRecordPage.setState({ data: value }, true);
  });
  definePageEntry(PAGE_ENTRIES.applyTranscript, (value: TranscriptPush) => {
    const have = useTranscript.getState();
    useTranscript.setState({
      updates: takeTranscript(have.updates, value), times: value.times ?? [], ended: Boolean(value.ended),
      missing: Boolean(value.missing), arrived: true, pushes: have.pushes + 1, ...(value.cwd ? { cwd: value.cwd } : {}),
    });
  });
}

/** Why a notice stands: no output for long (silent), a message held (held), a rate limit
 *  (limited), or a message not begun on (unbegun). One the app has not handed on says so under
 *  its own bubble (YouMark). resume has no row of its own: the failure says when it goes on. */
export type NoticeReason = "silent" | "held" | "limited" | "unbegun" | "resume";

/** How long a message may wait with no agent running for it before the page says so, and how
 *  long the page's own send may go unrecorded (Peter, 2026-12-07: "Working" is only the page's hope;
 *  after some seconds it must warn). NO_AGENT_MS is record-work.ts's, which the listing reads by too. */
export { NO_AGENT_MS };
export const UNRECORDED_MS = 15_000;
/** A steer waits on the agent before the record has it (its host gives it 45 s, spawn-support.ts). */
export const STEER_UNRECORDED_MS = 60_000;

function clockOf(at: string | number): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

const latestFirst = (runs: RecordRun[]) => [...runs].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
const runLabel = (agent: string) => agentLabel(agentKey(agent));
/** The user pressed Start fresh on it: marked for its next start when it rested (freshNext), else
 *  what its end or its successor's start says (record-send.ts startAfresh). */
const startedAfresh = (run: RecordRun) => run.freshNext === true || run.why === "the user started it afresh" || run.why === "you started it afresh";

/** The quiet line where the conversation goes on in another session, which knows only what it was
 *  told of the one before (Peter, 2026-12-21: "så det verkligen märks som en ny session"): another
 *  agent's, or the same one's started anew. Undefined when `next` goes on in the session of `before`. */
export function sessionLine(runs: RecordRun[], before: string | undefined, next: string | undefined, at: string): string | undefined {
  const from = runs.find((run) => run.id === before);
  const to = runs.find((run) => run.id === next);
  if (!from || !to || from === to) return undefined;
  if (runLabel(from.agent) !== runLabel(to.agent)) return `${runLabel(to.agent)} took over from ${runLabel(from.agent)} at ${clockOf(at)}`;
  // Runs between the two may have shown nothing (a quiet turn); one that never got a session
  // (its start failed) does not count: the next goes on in the last session there was.
  const since = runs.filter((run) => run === to || (run.session && Date.parse(run.startedAt) > Date.parse(from.startedAt) && Date.parse(run.startedAt) < Date.parse(to.startedAt)));
  if (!since.some((run) => run.start === "fresh" || run.start === "replaced")) return undefined;
  return `New ${runLabel(to.agent)} session at ${clockOf(at)}${[from, ...since].some((run) => run === to ? run.why === "you started it afresh" : startedAfresh(run)) ? ", started afresh" : ""}`;
}

/** The same line over a message no turn has taken up yet, from what will take it: it comes with
 *  the message, not above it seconds later when its turn starts (nothing on the page moves). */
export function sessionAhead(runs: RecordRun[], settings: Pick<RecordSettings, "agent"> | undefined, before: string | undefined, at: string): string | undefined {
  const from = runs.find((run) => run.id === before);
  const [newest, ...older] = latestFirst(runs);
  if (!from || !newest) return undefined;
  const chosen = settings ? agentKey(settings.agent) : agentKey(newest.agent);
  if (!newest.endedAt && agentKey(newest.agent) === chosen) return sessionLine(runs, before, newest.id, at);
  // Another agent was chosen while it works: it hands over once its turn ends (switchLine).
  if (!newest.endedAt) return `${runLabel(chosen)} takes over from ${runLabel(newest.agent)}`;
  // It rests: the next start is the chosen agent's, in the last session there was when that
  // is its own and not marked to start anew (record-resume.ts).
  const last = [newest, ...older].find((run) => run.session || run.freshNext);
  if (last && agentKey(last.agent) === chosen && !last.freshNext) return sessionLine(runs, before, last.id, at);
  if (agentKey(from.agent) !== chosen) return `${runLabel(chosen)} took over from ${runLabel(from.agent)} at ${clockOf(at)}`;
  return `New ${runLabel(chosen)} session at ${clockOf(at)}${last?.freshNext ? ", started afresh" : ""}`;
}

/** How a message of the user's went, said under its bubble (Peter, 2026-12-18): sent into the turn
 *  under way (steered, or steering while the app hands it on), queued for the turn's end, or not
 *  sent (with why, when the app said). Nothing is said of a message that simply went. */
export type YouMark = { kind: "steered" | "steering" | "queued" } | { kind: "unsent"; why?: string };

export type PageItem =
  /** `entry`: the record entry it is (its id is the page's own while it has one), for Delete From Here. */
  | { kind: "you"; id: string; at: string; text: string; attachments?: SentAttachment[]; entry?: string; mark?: YouMark }
  | { kind: "post"; id: string; at: string; text: string; edited?: string; files?: string[]; sources?: string[] }
  /** `waiting`: since when an open card of its turn waits on the user; the row says so, not Working. */
  | { kind: "work"; id: string; run?: string; startedAt: string; turnAt?: string; from?: string; endedAt?: string; working: boolean; woken?: boolean; waiting?: string; /** Its question to the user stands in its place (seenItems). */ asks?: true }
  /** `ahead`: a new session's line over a message no turn has taken up yet (sessionAhead). */
  | { kind: "event"; id: string; at: string; text: string; ahead?: boolean }
  | { kind: "relay"; id: string; at: string; who: string; text: string }
  | { kind: "forwarded"; id: string; at: string; messages: Array<{ id: string; at: string; text: string; attachments?: SentAttachment[] }>; whole: string }
  | { kind: "card"; id: string; at: string; card: string; ask: string; text: string; edited?: string; options?: string[]; run?: string; terminal?: boolean; answered?: boolean; files?: string[]; sources?: string[];
      /** A permission's tool call, its options' kinds and the agent that asks: the chat view's card. */
      tool?: AskedToolCall; kinds?: string[]; agent?: string }
  | { kind: "failure"; id: string; at: string; outcome: "interrupted" | "failed"; run?: string; why?: string; agent?: string; ms?: number; past?: boolean; login?: boolean;
      trouble?: { kind: string; resetsAt?: string }; /** When it goes on by itself (ISO). */ goesOnAt?: string;
      /** Past: when a turn began after it, whose, and whether that one failed too. */ wentOn?: { at: string; agent?: string; failed?: true } }
  | { kind: "notice"; id: string; at: string; reason: NoticeReason; text: string; since?: string; agent?: string; run?: string }
  /** What Delete From Here cut, as one quiet line in its place; Undo while nothing happened since. */
  | { kind: "deleted"; id: string; at: string; text: string; why?: string; undo: boolean };

/** The record as it stands after Delete From Here (the CLI's liveEntries, record.ts): a cut leaves
 *  out its message and everything after it up to its `deleted` entry, which stays for its line; a
 *  cut taken back (`restored`) leaves nothing out, nor a line. A turn that began before the cut keeps its end
 *  (the delete stopped it), so it does not work on for ever. */
export function liveEntries(entries: RecordEntry[]): RecordEntry[] {
  const restored = new Set(entries.flatMap((entry) => (entry.kind === "restored" && entry.deleted ? [entry.deleted] : [])));
  // Purged (Purge on its line): what it took is gone from the record file, and its line goes too;
  // the page may still hold those entries from before, which stay left out.
  const purged = new Set(entries.flatMap((entry) => (entry.kind === "purged" && entry.deleted ? [entry.deleted] : [])));
  const index = new Map(entries.map((entry, at) => [entry.id, at]));
  const gone = new Set<number>();
  entries.forEach((entry, at) => {
    if (entry.kind !== "deleted" || restored.has(entry.id)) return;
    // Its first entry not among those the page has (paged, on an earlier page): all before it go;
    // purged, it is gone from the record, and nothing before the line goes with it.
    const from = index.get(entry.from ?? "") ?? (purged.has(entry.id) ? undefined : 0);
    if (from === undefined || from >= at) return;
    const open = openTurns(entries.slice(0, from));
    const only = entry.only ? new Set(entry.only) : undefined;
    for (let cut = from; cut < at; cut++) {
      const inside = entries[cut];
      if (only) { if (only.has(inside.id)) gone.add(cut); continue; }
      if (inside.kind === "turn" && inside.phase === "end" && inside.run && open.has(inside.run)) { open.delete(inside.run); continue; }
      gone.add(cut);
    }
  });
  return entries.filter((entry, at) => !gone.has(at) && entry.kind !== "restored" && entry.kind !== "purged"
    && !(entry.kind === "deleted" && (restored.has(entry.id) || purged.has(entry.id))));
}

function openTurns(entries: RecordEntry[]): Set<string> {
  const open = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "turn" || !entry.run) continue;
    if (entry.phase === "start") open.add(entry.run);
    else open.delete(entry.run);
  }
  return open;
}

/** The quiet line a cut leaves: what went, in a few words. */
export function deletedLine(said: RecordEntry["said"]): string {
  const { messages = 0, relayed = 0, posts = 0 } = said ?? {};
  const parts = [
    messages === 1 ? "your message" : messages > 1 ? `${messages} of your messages` : "",
    relayed === 1 ? "a message from another agent" : relayed > 1 ? `${relayed} messages from other agents` : "",
    posts === 1 ? "its answer" : posts > 1 ? `${posts} answers` : "",
  ].filter(Boolean);
  if (!parts.length) return "Deleted";
  const last = parts.pop()!;
  return `Deleted ${parts.length ? `${parts.join(", ")} and ${last}` : last}`;
}

/** How long something worked, in a word: 40s, 3m, 1h 5m. */
export function minutes(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.round((ms % 3_600_000) / 60_000)}m`;
}

/** How long a turn worked, for the time under its posts; the last post of the turn folds its
 *  steps out from there (Peter, 2026-12-08: "Worked" again, but only on hover). */
export interface Worked { text: string; turnAt: string; endedAt: string; last: boolean }

/** Each post of an ended turn: how long its turn worked (from when its message was taken up), and
 *  whether it is the turn's last post, under which its steps fold out. */
export function workedForPosts(items: PageItem[]): Map<string, Worked> {
  const worked = new Map<string, Worked>();
  let posts: string[] = [];
  for (const item of items) {
    if (item.kind === "post") posts.push(item.id);
    else if (item.kind === "work") {
      if (!item.working && item.endedAt) {
        const text = `Worked ${minutes(Date.parse(item.endedAt) - Date.parse(item.startedAt))}`;
        posts.forEach((id, index) => worked.set(id, { text, turnAt: item.turnAt ?? item.startedAt, endedAt: item.endedAt!, last: index === posts.length - 1 }));
      }
      posts = [];
    }
  }
  return worked;
}

/**
 * The conversation as the page draws it. A quiet turn leaves nothing; a turn that posts nothing
 * shows only its work line. The one card shown is the open one; a failure shows only while it is
 * the last thing that happened (the red goes as soon as anything new happens).
 */
/**
 * The conversation as the page draws it: a list of TURN GROUPS in the order they were first drawn
 * (Peter, 2026-12-04: the Working row jumped above and below his message as its state changed).
 * A group is [what opened it] [what happened in it] [its one work row]; an open card waits under
 * its work row. A message of the user's (an answer, a coordinator's message) written while a turn
 * runs joins that turn only when it was steered into it; otherwise it opens the next group,
 * after the running one, whose work row shows from then on and the turn that takes it up keeps.
 * Live state changes a row (working, its text), never where it is. Every row's id stays the same
 * for its life: a group's work row is `<group>-work`, a bubble the page sent keeps its `cid`.
 * A quiet turn leaves nothing; a turn nothing began (a wake) shows its row only once it posted.
 */
export function pageItems(entries: RecordEntry[], runs: RecordRun[] = [], now?: number, settings?: Pick<RecordSettings, "agent">): PageItem[] {
  // What Delete From Here cut is not drawn; its line is. Undo stays while nothing came after it.
  entries = liveEntries(entries);
  const lastCut = entries.findLastIndex((entry) => entry.kind === "deleted");
  const undoable = lastCut >= 0 && !entries[lastCut].only && !entries.slice(lastCut + 1).some((entry) => entry.kind === "message" || entry.kind === "answer" || (entry.kind === "turn" && entry.phase === "start"))
    ? entries[lastCut].id : undefined;
  const edits = new Map<string, RecordEntry>();
  const answered = new Map<string, RecordEntry>();
  for (const entry of entries) {
    if (entry.kind === "edit" && entry.post) edits.set(entry.post, entry);
    if (entry.kind === "answer" && entry.card) answered.set(entry.card, entry);
  }
  // What each permission card asked, as a trace says it ("post", "git add …"); a card from before
  // the record kept its tool call says it in its text ("Read File" of "May it: Read File?").
  const permissionOf = new Map(entries.filter((entry) => entry.kind === "card" && entry.ask === "permission" && entry.card)
    .map((entry) => [entry.card!, shortAsk(entry.tool ? askWords(entry.tool, "it").short : (entry.text ?? "").replace(/^May it: /, "").replace(/\?$/, ""))]));
  const agentOf = (run?: string) => runs.find((entry) => entry.id === run)?.agent;

  type Work = Extract<PageItem, { kind: "work" }>;
  interface Group { id: string; openers: PageItem[]; content: PageItem[]; cards: PageItem[]; work?: Work; run?: string; /** The run its message was first given to, when another took it up after a failure. */ firstRun?: string; failed?: boolean; during?: Group; taken?: string }
  const groups: Group[] = [];
  let running: Group | undefined;
  let pending: Group | undefined;
  const open = (id: string): Group => { const group: Group = { id: `g-${id}`, openers: [], content: [], cards: [] }; groups.push(group); return group; };
  const current = () => running ?? pending ?? groups.at(-1) ?? open("start");
  let lastResolve: PageItem | undefined;
  /** A message's group whose turn failed, with nothing said since: a turn that starts on a line
   *  (no wake) is that message sent again (the supervisor sends a line the agent refused again),
   *  and goes on in its group, with a Working row. It ran as an unseen wake's turn, with the
   *  failure last on the page and the Stop button on (Peter's work Mac, 2026-12-10). */
  let failedGroup: Group | undefined;
  /** The agent that failed was just started to go on by itself: its next turn is that one. */
  let resumed = false;
  // When the turn before ended: a message that waited for it is worked on from then, not from
  // when it was sent (its row would count the wait, then jump back when its turn starts).
  let lastEndAt: string | undefined;
  const waitedFrom = (group: Group): string | undefined => {
    const sent = group.openers[0]?.at;
    if (!sent) return undefined;
    return lastEndAt && Date.parse(lastEndAt) > Date.parse(sent) ? lastEndAt : sent;
  };

  for (const entry of entries) {
    const said = (item: PageItem) => {
      // Into the turn under way only when steered there; else it opens (or joins) the next group.
      if (running && entry.steer) running.content.push(item.kind === "you" ? { ...item, mark: { kind: "steered" } } : item);
      else {
        // A group a turn took while it ran is over: what is written after it opens its own, at the
        // end (Peter, 2026-12-08: his message went into a group from an hour before, above a post).
        if (pending?.taken) pending = undefined;
        pending ??= open(entry.cid ?? entry.id);
        pending.openers.push(item);
        // Written while a turn ran: an agent that takes it into that turn starts none for it.
        if (running && !running.work?.woken) pending.during ??= running;
      }
    };
    if (entry.kind === "notice" && entry.resumed) resumed = true;
    switch (entry.kind) {
      case "message":
        // Another agent's words (its coordinator's, or the goal of the agent that made the project)
        // fold to one quiet row the user opens to debug; never the user's bubble.
        // The user's own words the coordinator passed on from the project chat: theirs, marked as
        // forwarded, with the whole of what the agent got one click away (Peter, 2026-12-06).
        if (entry.from === "coordinator" && entry.forwarded?.length) said({ kind: "forwarded", id: entry.id, at: entry.at, whole: entry.text ?? "", messages: entry.forwarded.map((message) => ({ id: message.id, at: message.at, text: message.text, ...(message.files?.length ? { attachments: sentFiles(message.files) } : {}) })) });
        else if (entry.from && entry.from !== "user") said({ kind: "relay", id: entry.id, at: entry.at, who: entry.from === "coordinator" ? "Coordinator" : entry.who ?? "an agent", text: entry.text ?? "" });
        else said({ kind: "you", id: entry.cid ?? entry.id, entry: entry.id, at: entry.at, text: entry.text ?? "", ...(entry.files?.length ? { attachments: sentFiles(entry.files) } : {}) });
        break;
      case "answer":
        if (entry.text || entry.files?.length) {
          const item: PageItem = { kind: "you", id: entry.cid ?? entry.id, entry: entry.id, at: entry.at, text: entry.text ?? "", ...(entry.files?.length ? { attachments: sentFiles(entry.files) } : {}) };
          // The question stays where it was asked, as what the agent asked, and the answer goes
          // under it, whether or not the turn that asked it still runs (Peter, 2026-12-19: answered
          // in its turn, the question went and came back as a cut-off grey line over his answer,
          // its ** unrendered). Answered after, the answer opens the next turn; answered in it, the
          // turn's block ends at the question and the rest of the turn goes on under the answer,
          // in a group of its own, so what it posts next comes after the answer, not above it.
          if (running) {
            for (const group of groups) {
              group.cards = group.cards.flatMap((card) => (card.kind !== "card" || card.card !== entry.card ? [card]
                : card.ask === "question" && !card.terminal ? [{ kind: "card", id: card.id, at: card.at, card: card.card, ask: "question", text: card.text, ...(card.edited ? { edited: card.edited } : {}), answered: true, ...attachedOf(card) }] : []));
            }
            const asked = running;
            const rest = open(item.id);
            rest.openers.push(item);
            rest.run = asked.run;
            if (asked.work) {
              rest.work = { ...asked.work, id: `${rest.id}-work`, from: entry.at, working: asked.work.working };
              delete rest.work.waiting;
              delete rest.work.endedAt;
              asked.work.working = false;
              asked.work.endedAt = entry.at;
              delete asked.work.waiting;
            }
            if (pending?.during === asked) pending.during = rest;
            running = rest;
          } else said(item);
        } else if (entry.choice && permissionOf.has(entry.card ?? "")) {
          // A permission the user answered stays as one quiet line where its card was.
          current().content.push({ kind: "event", id: entry.id, at: entry.at, text: permissionLine(entry.choice, permissionOf.get(entry.card ?? "") ?? "") });
        }
        break;
      case "post": {
        const edit = edits.get(entry.id);
        const group = current();
        group.content.push({ kind: "post", id: entry.id, at: entry.at, text: edit?.text ?? entry.text ?? "", ...(edit ? { edited: edit.at } : {}), ...attachedOf(entry) });
        // A post in the turn under way ends its Working block: the work after it is a new block
        // under the post, folded, counted and with its steps from the post (Peter, 2026-12-07: an
        // answer arriving with Working unfolded looked odd). The block before it, ended, goes as
        // every ended one does; the turn's start stays its own, for how long the turn worked.
        if (group === running && group.work?.working) group.work = { ...group.work, id: `${group.id}-work-${entry.id}`, from: entry.at };
        break;
      }
      case "turn":
        if (entry.phase === "start") {
          // A turn that never said it ended (it hung, its subagent went without a word) is over
          // once a later one starts: one works at a time.
          if (running?.work) running.work.working = false;
          // A turn a note or wake began is not the one a waiting message's group waits for. Nor is
          // a group a turn took long before: the agent moved on.
          if (pending?.taken && Date.parse(entry.at) - Date.parse(pending.taken) >= NO_AGENT_MS) pending = undefined;
          // A line sent again after its message's turn failed: that message's turn goes on, under
          // the failure, said as past.
          // One that goes on by itself (resume.ts) does the same, though the CLI's note began it: the
          // user sees that it works again on what it stopped at, not nothing until it posts.
          const again = resumed || (!entry.woke && !pending) ? failedGroup : undefined;
          const woke = Boolean(entry.woke) && !again;
          failedGroup = undefined;
          resumed = false;
          const group = again || (!woke && pending) || open(entry.id);
          if (!woke && group === pending) pending = undefined;
          // The group's row: the one its opener showed already, taken over in place.
          // It counts from when its message was taken up, as its row did before the turn started;
          // after a failure, which says how long that took, from its own start: the hours it waited
          // for its limit are no work.
          group.work = { kind: "work", id: `${group.id}-work`, run: entry.run, startedAt: (again ? undefined : waitedFrom(group)) ?? entry.at, turnAt: entry.at, working: true, ...(group.openers.length ? {} : { woken: true }) };
          // The session that failed is not the one that goes on: the quiet line comes under the
          // failure, where the new one took the message up, not over the message the old one had.
          const line = again && again.run !== entry.run ? sessionLine(runs, again.run, entry.run, entry.at) : undefined;
          if (line) {
            group.firstRun ??= group.run;
            group.content.push({ kind: "event", id: `${entry.id}-session`, at: entry.at, text: line });
          }
          group.run = entry.run;
          running = group;
        } else {
          lastEndAt = entry.at;
          const group = running && (running.run ?? "") === (entry.run ?? "") ? running : undefined;
          if (group?.work) {
            group.work.working = false;
            group.work.endedAt = entry.at;
            // A quiet turn leaves no trace at all, nor a wake's that posted nothing.
            const posted = group.content.some((item) => item.kind === "post");
            if (entry.outcome === "quiet" || entry.outcome === "compacted" || entry.outcome === "compact-failed" || (group.work.woken && !posted && entry.outcome === "ok")) group.work = undefined;
          }
          if (group) running = undefined;
          // A message written while this turn ran, and no turn started on since, was taken into it
          // (an agent reads what is typed while it works) once none starts for a while; until then
          // its row shows as for any message waiting its turn (Peter, 2026-12-08: a coordinator's
          // message taken mid-turn showed as never begun once the agent rested).
          if (group && pending?.during === group) pending.taken = entry.at;
          const into = group ?? pending ?? current();
          // A start that failed belongs to the message that was to start it.
          if (!group && pending) pending.failed = true;
          // A turn someone stopped says so in a quiet line, not as a failure; so does a compaction
          // the user asked for, whichever way it went (it is housekeeping, not work).
          if (entry.outcome === "stopped") into.content.push({ kind: "event", id: entry.id, at: entry.at, text: "Stopped" });
          if (entry.outcome === "compacted") into.content.push({ kind: "event", id: entry.id, at: entry.at, text: "Compacted the conversation" });
          if (entry.outcome === "compact-failed") into.content.push({ kind: "event", id: entry.id, at: entry.at, text: `Could not compact${entry.why ? `: ${entry.why}` : ""}` });
          if (entry.outcome === "interrupted" || entry.outcome === "failed") {
            failedGroup = group?.openers.length ? group : undefined;
            into.content.push({ kind: "failure", id: entry.id, at: entry.at, outcome: entry.outcome, ...(entry.run ? { run: entry.run } : {}), ...(entry.why ? { why: entry.why } : {}), ...(entry.login ? { login: true } : {}), ...(entry.trouble ? { trouble: entry.trouble } : {}), ...(agentOf(entry.run) ? { agent: agentOf(entry.run) } : {}), ...(group?.work || group ? { ms: Date.parse(entry.at) - Date.parse(group?.work?.startedAt ?? entry.at) } : {}) });
          }
        }
        break;
      case "resolved":
      case "reopened":
        // Reopened is known by what it reopened: the same row before the record has it (reopenedBySends).
        lastResolve = { kind: "event", id: entry.kind === "reopened" && lastResolve ? `${lastResolve.id}-reopened` : entry.id, at: entry.at, text: entry.kind === "resolved" ? "Resolved" : "Reopened" };
        current().content.push(lastResolve);
        break;
      // A thread the coordinator started (`started`) has no row of its own: the coordinator says so
      // in its own words (Peter, 2026-12-19: a "Started" row with a chip felt less like working
      // together); the entry is there for Delete From Here's line.
      case "card": {
        // A question its agent edited reads as it is now (agents edit), marked edited.
        const edit = edits.get(entry.id);
        const text = edit?.text ?? entry.text ?? "";
        const edited = edit ? { edited: edit.at } : {};
        // A question the user answered stays where it was asked, as what the agent asked (it is
        // the conversation; it used to vanish, and what was under it jumped up, 2026-12-05 walk).
        if (answered.has(entry.card ?? "") && entry.ask === "question" && !entry.terminal) current().cards.push({ kind: "card", id: entry.id, at: entry.at, card: entry.card ?? entry.id, ask: "question", text, ...edited, answered: true, ...attachedOf(entry) });
        else if (!answered.has(entry.card ?? "")) current().cards.push({ kind: "card", id: entry.id, at: entry.at, card: entry.card ?? entry.id, ask: entry.ask ?? "question", text, ...edited, ...(entry.options ? { options: entry.options } : {}), ...(entry.run ? { run: entry.run } : {}), ...(entry.terminal ? { terminal: true } : {}), ...attachedOf(entry),
          ...(entry.tool ? { tool: entry.tool } : {}), ...(entry.kinds ? { kinds: entry.kinds } : {}), ...(agentOf(entry.run) ? { agent: agentOf(entry.run) } : {}) });
        break;
      }
      case "deleted": {
        // Lines taken out of the queue: a row where the turn goes on, no group of its own.
        if (entry.only) {
          current().content.push({ kind: "deleted", id: entry.id, at: entry.at, text: deletedLine(entry.said), why: "It had not reached its agent", undo: false });
          break;
        }
        // Its own row where the cut began: what is written after it opens a group of its own.
        pending = undefined;
        failedGroup = undefined;
        const why = [entry.how === "fresh" ? `Its agent starts afresh at your next message, told the conversation without it${entry.why ? ` (${entry.why})` : ""}` : "",
          entry.started?.length ? `What it did stays done, also the threads it started: ${entry.started.join(", ")}` : "What it did stays done"].filter(Boolean).join(". ");
        open(entry.id).content.push({ kind: "deleted", id: entry.id, at: entry.at, text: deletedLine(entry.said), why, undo: entry.id === undoable });
        break;
      }
      default:
        break;
    }
  }
  // What is under way is what the record says (record-work.ts), the same answer the title's mark
  // and the Threads list give: a turn whose subagent has ended is not, whether or not its end was
  // written; a message no turn has started on yet shows its group's row at once, working from
  // when it was sent (or the turn before ended), unless another turn runs (it waits its turn), its
  // start failed, or the turn it was written in took it a while ago. Without `now` nothing goes
  // stale for time alone.
  const work = workUnderWay(entries, runs, now ?? Number.NEGATIVE_INFINITY);
  for (const group of groups) {
    if (group.work?.working && (group !== running || work.turn !== (group.run ?? ""))) group.work.working = false;
  }
  // What the user wrote while a turn runs, and no turn has taken up yet, waits for that turn's end.
  if (pending && running && running !== pending && running.work?.working && !pending.taken && !pending.work) {
    pending.openers = pending.openers.map((item) => (item.kind === "you" ? { ...item, mark: { kind: "queued" } } : item));
  }
  // Behind a turn whose row shows (one that went on by itself), it only waits: one row works.
  const shownRow = running !== undefined && running !== pending && running.work?.working && !running.work.woken;
  if (pending && !pending.work && !shownRow && (work.waitsSince !== undefined || work.stale === "unbegun" || work.stale === "no-agent")) {
    pending.work = { kind: "work", id: `${pending.id}-work`, startedAt: work.waitsSince ?? waitedFrom(pending) ?? new Date().toISOString(), working: true };
  }
  // The notice that stands about a subagent: what keeps the work from going on.
  const ended = new Set(entries.flatMap((entry) => (entry.kind === "notice" && entry.ended && entry.notice ? [entry.notice] : [])));
  // A notice is about its run as it was: once a turn has begun since, or its run has ended, it no
  // longer stands, whether or not its end was written (Peter, 2026-12-07: a notice of a window
  // that was closed stayed under the conversation that went on after it).
  const lastStart = entries.findLastIndex((entry) => entry.kind === "turn" && entry.phase === "start");
  const standing = [...entries].reverse().find((entry) => entry.kind === "notice" && !entry.ended && !ended.has(entry.notice ?? "")
    && entries.indexOf(entry) > lastStart && !runs.find((run) => run.id === entry.run)?.endedAt);
  // One that goes on by itself says so in its failure's own row, where the user reads that it stopped.
  const goesOnAt = standing?.reason === "resume" ? standing.until : undefined;
  let notice: Extract<PageItem, { kind: "notice" }> | undefined = standing && !goesOnAt
    ? { kind: "notice", id: standing.id, at: standing.at, reason: standing.reason ?? "silent", text: standing.text ?? "", ...(standing.since ? { since: standing.since } : {}), ...(agentOf(standing.run) ? { agent: agentOf(standing.run) } : {}), ...(standing.run ? { run: standing.run } : {}) }
    : undefined;
  // A message nothing has begun on is said as such in its row's place, not as work: its agent has
  // not begun on it (said with why), or no agent runs for it at all (Peter, 2026-12-07: Working for
  // minutes while the thread listed no agent). A thread whose agent rests is no news: only what the
  // user wrote here and nothing started on is said, with what to do (Peter, 2026-12-08); another
  // agent's message nothing started on only loses its Working row.
  const waitingWork = pending?.work && !pending.work.run && pending.work.working ? pending.work : undefined;
  if (waitingWork && notice?.reason === "unbegun") pending!.work = undefined;
  else if (waitingWork && !notice && now !== undefined && runs.every((run) => run.endedAt) && now - Date.parse(waitingWork.startedAt) >= NO_AGENT_MS) {
    pending!.work = undefined;
    // Written while the turn before ran, and none started since: that turn took it.
    // The user's message starts the thread's agent by itself (deliverToRecord; a start that fails
    // is said as a failure): what is left to say is that the one started for it ended before it
    // began, or that none was started, and that writing again starts it.
    if (!pending!.taken && pending!.openers.some((item) => item.kind === "you")) {
      const sentAt = Date.parse(pending!.openers[0]!.at);
      const startedFor = runs.filter((run) => Date.parse(run.startedAt) >= sentAt - 1_000).at(-1);
      const text = startedFor?.endedAt
        ? `Its agent ended at ${clockOf(startedFor.endedAt)} before it began on your message; writing again starts it again`
        : `No agent was started for your message at ${clockOf(pending!.openers[0]!.at)}; writing again starts one`;
      notice = { kind: "notice", id: `${pending!.id}-no-agent`, at: waitingWork.startedAt, reason: "unbegun", text, ...(startedFor ? { agent: startedFor.agent, run: startedFor.id } : {}) };
    }
  }
  // A turn held up by a card the user has not answered waits on them, not works: its row says so
  // and counts from the card (Codex review, 2026-12-16: Working went on counting while it waited).
  for (const group of groups) {
    const open = group.cards.findLast((card) => card.kind === "card" && !card.answered);
    if (group.work?.working && open) group.work.waiting = open.at;
    if (group.work?.working && open?.kind === "card" && open.ask === "question" && !open.terminal) group.work.asks = true;
  }
  const items: PageItem[] = [];
  let before: string | undefined;
  for (const group of groups) {
    const shown: PageItem[] = [...group.openers, ...group.content];
    // A wake's turn shows its row only once it has something to show (the title's mark says it works).
    if (group.work && !(group.work.woken && !group.content.some((item) => item.kind === "post"))) shown.push(group.work);
    shown.push(...group.cards);
    if (!shown.length) continue;
    // Where another session than the one before goes on, a quiet line says so over the first the
    // user sees of it. A start that failed has its run in its failure only.
    const run = group.firstRun ?? group.run ?? group.content.flatMap((item) => (item.kind === "failure" && item.run ? [item.run] : []))[0];
    const first = shown[0];
    // From when its message was taken up: one that waited for the turn before, from that turn's end.
    const at = group.work?.startedAt ?? (first.kind === "work" ? first.startedAt : first.at);
    const line = run ? sessionLine(runs, before, run, at) : group === pending && !group.taken && group.openers.length ? sessionAhead(runs, settings, before, at) : undefined;
    if (line) items.push({ kind: "event", id: `${group.id}-session`, at, text: line, ...(run ? {} : { ahead: true }) });
    items.push(...shown);
    before = group.run ?? run ?? before;
  }
  // A failure the user has written past is history: it stays, said quietly (the same row, only
  // its tone changes; nothing goes or moves). A login is past once a turn began after it (the
  // refused turn goes again by itself once the user logged in); any failure is, once a turn began
  // on a line after it (the line went again: failedGroup), or it went on by itself. One that is to
  // go on by itself is not past for what other agents wrote since: that waits with it.
  const wentAgain = new Set(entries.flatMap((entry, index) => entry.kind === "turn" && entry.phase === "end" && (entry.outcome === "failed" || entry.outcome === "interrupted")
    && entries.slice(index + 1).some((later) => later.kind === "turn" && later.phase === "start" && (entry.login || !later.woke) || later.kind === "notice" && later.resumed) ? [entry.id] : []));
  /** The turn that began after a failure: from then on its agent works again. */
  const wentOnFrom = (id: string) => {
    const turns = entries.slice(entries.findIndex((entry) => entry.id === id) + 1).filter((entry) => entry.kind === "turn");
    const start = turns.findIndex((entry) => entry.phase === "start");
    if (start < 0) return undefined;
    const { at, run } = turns[start];
    const end = turns[start + 1];
    const agent = agentOf(run);
    return { at, ...(agent ? { agent } : {}), ...(end?.phase === "end" && (end.outcome === "failed" || end.outcome === "interrupted") ? { failed: true as const } : {}) };
  };
  const last = goesOnAt ? items.findLast((item) => item.kind === "failure") : undefined;
  if (last?.kind === "failure") last.goesOnAt = goesOnAt!;
  for (const [index, item] of items.entries()) {
    // The user's own words take over at once: they do not wait for the time it was to go on.
    if (item === last && !items.slice(index + 1).some((later) => later.kind === "you")) continue;
    if (item.kind === "failure" && (items.slice(index + 1).some((later) => later.kind === "you" || later.kind === "relay" || later.kind === "forwarded" || later.kind === "post") || wentAgain.has(item.id))) {
      item.past = true;
      const wentOn = wentOnFrom(item.id);
      if (wentOn) item.wentOn = wentOn;
    }
  }
  // A thread resolved now says so in the bar over its field, not also as a line at its end.
  if (lastResolve?.kind === "event" && lastResolve.text === "Resolved") items.splice(items.indexOf(lastResolve), 1);
  // At most one orange card: the latest open one.
  const cards = items.filter((item) => item.kind === "card" && !item.answered);
  for (const card of cards.slice(0, -1)) items.splice(items.indexOf(card), 1);
  // The notice, last.
  if (notice) items.push(notice);
  return filesOnce(items);
}

const attachedOf = ({ files, sources }: { files?: string[]; sources?: string[] }) => (files?.length ? { files, ...(sources ? { sources } : {}) } : {});

/** What of the page is drawn: a turn's row goes when the turn ends, and gives its place to an open
 *  question as soon as that comes. The question says itself that the thread waits, and its turn
 *  as a rule ends a second or two later: the row stood over it until then, and what is above the
 *  question dropped by a line as it went (2026-12-22). A permission keeps the row, for its turn
 *  goes on in it once the user has answered. */
export function seenItems(items: PageItem[]): PageItem[] {
  return items.filter((item) => item.kind !== "work" || (item.working && !item.asks));
}

/** A file its agent attaches again (a proposal it goes on working on) shows once, under the latest
 *  post or question that has it: the ones before it would show older versions of the same file
 *  (Peter, 2026-12-22). The same file is the same source path, never the same name: two threads'
 *  report.md are two files. An entry from before the record kept its sources shows all it has. */
export function filesOnce(items: PageItem[]): PageItem[] {
  type Filed = Extract<PageItem, { kind: "post" } | { kind: "card" }>;
  const known = (item: PageItem): item is Filed => (item.kind === "post" || item.kind === "card") && item.files !== undefined && item.sources?.length === item.files.length;
  const latest = new Map<string, Filed>();
  for (const item of items.filter(known)) {
    for (const source of item.sources!) if (item.at >= (latest.get(source)?.at ?? "")) latest.set(source, item);
  }
  return items.map((item) => {
    if (!known(item) || item.sources!.every((source) => latest.get(source) === item)) return item;
    const { files, sources, ...rest } = item;
    const kept = files!.map((file, index) => ({ file, source: sources![index] })).filter(({ source }) => latest.get(source) === item);
    return { ...rest, ...attachedOf({ files: kept.map(({ file }) => file), sources: kept.map(({ source }) => source) }) };
  });
}

/** The subagent that was running when `at` happened: the latest one whose span holds it. */
export function runAt(runs: RecordRun[], at: string): string | undefined {
  const time = Date.parse(at);
  const holding = runs.filter((run) => Date.parse(run.startedAt) <= time && (!run.endedAt || Date.parse(run.endedAt) >= time));
  return holding.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0]?.id;
}

/** Whether a turn is under way: the field queues (⏎) while one is. */
export function working(entries: RecordEntry[], runs: RecordRun[] = []): boolean {
  return workUnderWay(entries, runs).turn !== undefined;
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
  // Nothing running: the one agent there was opens (it goes on in its session). Runs that went on
  // in one session after a rest are that one agent, and a start that never got a session (it
  // failed) is none (Peter, 2026-12-08: the coordinator's icon showed a list, never the agent).
  const agents = subagentSessions(runs.filter((run) => run.session));
  const opens = running.length === 1 ? running[0].id
    : running.length === 0 && agents.length === 1 ? agents[0].run.id
      : running.length === 0 && runs.length === 1 ? runs[0].id : undefined;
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
/** What the user picked on a permission, as its quiet line says it: "Allowed git add …",
 *  "Allowed Edit for the session", "Refused rm …"; another option by its own name. */
export function permissionLine(choice: string, asked: string): string {
  if (/^(no|deny|reject|refuse)/i.test(choice)) return `Refused ${asked}`;
  if (/^(yes|allow|always|ok)/i.test(choice)) return /\b(all|always|session)\b/i.test(choice) ? `Allowed ${asked} for the session` : `Allowed ${asked}`;
  return `${choice}: ${asked}`;
}

export function shortAsk(asked: string): string {
  const text = asked.split("\n")[0].trim();
  // A command of several lines says so, never ends on its first line's open quote.
  if (text.length <= 40 && !text.includes("/")) return asked.trim().includes("\n") ? `${text.replace(/\s*['"(]$/, "")} …` : text;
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
    return `No output from ${item.agent ? agentLabel(item.agent) : "its agent"} for ${minutes}m`;
  }
  return item.text;
}

/** A time to come as the page says it: the clock, with its day when that is not today. */
function whenOf(at: string, now: number): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  if (date.toDateString() === new Date(now).toDateString()) return clockOf(at);
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${clockOf(at)}`;
}

/** What a failure says once it is past: that it was, and when the work went on; no full stop, for
 *  its session's link ends the line. What an agent says of its limit ("resets 5:20pm") is about a
 *  time that has been, so it is in the line's tooltip and its session (Peter, 2026-12-22: the
 *  error stood as if it still held once his usage was back). */
function pastFailureText(item: Extract<PageItem, { kind: "failure" }>, who: string, failed: string, now: number): string {
  const limit = item.trouble?.kind === "usage" ? `${who} stopped at its usage limit` : item.trouble?.kind === "throttled" ? `${who} was held back by its provider` : undefined;
  const { wentOn } = item;
  if (!wentOn) return limit ?? failed;
  const day = new Date(wentOn.at).toDateString() === new Date(now).toDateString() ? "at" : "on";
  const did = `${wentOn.failed ? "tried again" : "went on"} ${day} ${whenOf(wentOn.at, now)}`;
  const other = wentOn.agent && wentOn.agent !== item.agent ? agentLabel(wentOn.agent) : undefined;
  if (!limit) return `${failed}. ${other ?? "It"} ${did}`;
  return other ? `${limit}, and ${other} ${did}` : `${limit} and ${did}`;
}

/** What the failure box says: "Claude failed after 4m: <why>. Write to go on." A turn the user
 *  stopped is no failure: it is the quiet "Stopped" line. */
export function failureText(item: Extract<PageItem, { kind: "failure" }>, now = Date.now()): string {
  const who = item.agent ? agentLabel(item.agent) : "The agent";
  // Not the work failing: the agent wants its login made again, and nothing goes on until then.
  if (item.login) return item.past ? `${who} was not logged in` : `${who} is not logged in, so it cannot go on. Log in, and its turn goes on by itself.`;
  const minutes = item.ms !== undefined ? Math.round(item.ms / 60_000) : 0;
  const took = minutes >= 1 ? ` after ${minutes >= 60 ? `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}` : `${minutes}m`}` : "";
  // Its own words, without its name again before them and with one full stop.
  const said = (item.why ?? (item.outcome === "interrupted" ? "it ended unexpectedly" : "it could not go on"));
  const why = (said.startsWith(`${who}: `) ? said.slice(who.length + 2) : said).replace(/\.$/, "");
  const failed = `${who} failed${took}: ${why}.`;
  if (item.past) return pastFailureText(item, who, failed.slice(0, -1), now);
  if (item.goesOnAt) {
    return Date.parse(item.goesOnAt) > now ? `${failed} It goes on by itself at ${whenOf(item.goesOnAt, now)}, or when you write.` : `${failed} It goes on by itself in a moment.`;
  }
  // Its limit opens too late for it to wait for: another agent can take over (its Agent menu).
  if (item.trouble?.kind === "usage" && item.trouble.resetsAt && Date.parse(item.trouble.resetsAt) > now) return `${failed} Its limit opens again ${whenOf(item.trouble.resetsAt, now)}. Choose another agent to go on now.`;
  if (item.trouble?.kind === "login") return `${failed} Log in to ${who} in a terminal, then write to go on.`;
  return `${failed} Write to go on.`;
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

/** Whether a page colours its field's figures and offers Compact and Start fresh on them: the running subagent's context past the
 *  rule, "152k context"; nothing for an ended run or a small context. */
export function contextWarning(data: Pick<RecordPageData, "usage" | "runs">): string | undefined {
  const usage = data.usage;
  if (!usage || usage.tokens < LARGE_CONTEXT_TOKENS) return undefined;
  const run = usage.run ? data.runs.find((entry) => entry.id === usage.run) : undefined;
  if (!run || run.endedAt) return undefined;
  return `${Math.round(usage.tokens / 1000)}k context`;
}

/** What the field's figures say while the context action runs: from the press until the record
 *  shows it done (the compaction's turn ended, or the old run rested), at most two minutes. */
export function contextActionLine(action: { kind: "compact" | "fresh"; at: string } | null, data: Pick<RecordPageData, "entries" | "runs">, now = Date.now()): string | undefined {
  if (!action || now - Date.parse(action.at) > 120_000) return undefined;
  if (action.kind === "compact") {
    const done = data.entries.some((entry) => entry.kind === "turn" && (entry.outcome === "compacted" || entry.outcome === "compact-failed") && entry.at >= action.at);
    return done ? undefined : "Compacting…";
  }
  // Done once the old run rested: its new session starts at the next message, or at once when
  // its work was cut off (startAfresh). One that rested already is only marked to start anew
  // (freshNext): nothing more comes, so the press is done once the mark shows.
  const done = data.runs.some((run) => run.startedAt >= action.at || (run.endedAt !== undefined && (run.endedAt >= action.at || run.freshNext === true)));
  return done ? undefined : "Starting fresh…";
}
