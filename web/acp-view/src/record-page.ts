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
import { liveEntries, openNotice, reactionsOf, undoableCut, type CutCount, type NoticeReason, type RecordEntry, type RunLine } from "../../../src/record-entries";
import type { AgentSetting, Choice, NoteSettings, RecordSettings, RestCompact } from "../../../src/record-settings";
import { picksOf, type Asked } from "../../../src/asked";
import { inTime, NO_AGENT_MS, workUnderWay } from "../../../src/record-work";

export { liveEntries };
export type { AgentSetting, Choice, NoteSettings, NoticeReason, RecordEntry, RecordSettings, RestCompact };
/** A subagent's run, as far as its page needs it. */
export type RecordRun = Pick<RunLine, "id" | "agent" | "startedAt"> & Partial<RunLine>;

/** The newest entry a page of a record has shown the user, and when that was written. */
export interface Seen { entry: string; at: string }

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
  host?: { url: string; token: string; cwd: string; pictures?: string;
    /** A hub's: whether this device approves with its passkey (passkey.ts), and whether `agents approve` takes a yes there. */
    approves?: "set-up" | "ready"; terminal?: true };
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
  /** How far the user has read it, on any of their devices; null when they have not opened it, and
   *  none from a host that keeps no such mark. */
  seen?: Seen | null;
  /** The user's other computer this thread runs on (docs/runner.md), and whether it is connected. */
  runner?: { name: string; connected: boolean; since?: string; /** The folder it works in there. */ folder?: string; /** What is asked there can only be refused. */ onlyNo?: boolean };
  /** The agent, model and effort this record runs (Project Agent Settings), from `agents watch`. */
  settings?: RecordSettings;
  /** The agents the user can choose, as their profiles in the app name them. */
  agents?: Array<{ title: string; command: string }>;
  /** A long record comes in pages (cursor paging): its older entries are left out until the
   *  page asks for them (`earlier`), as the user scrolls up. */
  more?: boolean;
}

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

/** What a thread's page says while the computer it runs on is out of reach: what the user writes is
 *  kept, and read when it is back. */
export function awayLine(runner: RecordPageData["runner"], now = Date.now()): string | undefined {
  if (!runner || runner.connected) return undefined;
  return `${runner.name} is not connected${runner.since ? ` since ${whenOf(runner.since, now)}` : " yet"}. What you write waits for it.`;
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
  /** The computer has not answered for it: it goes by itself once it does (record-host-client.ts). */
  again?: boolean;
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

/** An entry's own words, if it has any. */
export const entryText = (entry: RecordEntry): string => ("text" in entry ? entry.text ?? "" : "");

/** Sends the record has by now leave: the entry that carries their id (its message, or its answer
 *  to the open question). By identity, never by words or time (Peter, 2026-12-04). */
export function settledSends(sends: PendingSend[], entries: RecordEntry[]): PendingSend[] {
  const recorded = new Set(entries.flatMap((entry) => ("cid" in entry && entry.cid ? [entry.cid] : [])));
  // A host whose CLI keeps no ids (an older one on a remote host): the same words, recorded since.
  const unnamed = entries.flatMap((entry) => (((entry.kind === "message" && entry.from === "user") || entry.kind === "answer") && !entry.cid ? [{ at: entry.at, text: entry.text ?? "" }] : []));
  return sends.filter((send) => !recorded.has(send.id)
    && !unnamed.some((entry) => entry.text.trim() === send.text.trim() && Date.parse(entry.at) >= Date.parse(send.at) - 60_000));
}

/** The page with what it sent and the record does not have yet: a steered one in the turn under
 *  way, above its work row, as is an answer to its open question; any other at the end, as the group it opens, with that group's row
 *  (the ids its recorded entry will have, so nothing is drawn again when it lands). Its bubble says
 *  how it goes (Peter, 2026-12-18): into the turn (steering), queued for the turn's end, or not
 *  sent: the app said it could not, or, with `now`, the record has not had it for UNRECORDED_MS
 *  (STEER_UNRECORDED_MS for a steer, which waits on the agent), said instead of a Working row
 *  that only hoped. */
export function withPendingSends(items: PageItem[], sends: PendingSend[], now?: number, runs: RecordRun[] = [], settings?: Pick<RecordSettings, "agent">, away = false): PageItem[] {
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
      // Into a turn that shows no row (a wake's).
      : at < 0 && send.steer ? { kind: "steering" }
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
    if (at < 0 && !away && mark?.kind !== "unsent") shown.push({ kind: "work", id: `g-${send.id}-work`, startedAt: send.at, working: true });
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
  if (body.action === "react") return JSON.stringify(["reaction", task, body.post]);
  if (body.action !== "settings") return JSON.stringify(["resolved", task]);
  // Each rule has its own Remove.
  if (typeof body.forget === "string") return JSON.stringify(["forget", body.forget]);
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
  return (body.action === "send" && typeof body.card === "string") || body.action === "resolve" || body.action === "reopen" || body.action === "settings" || body.action === "react";
}

/** The page as if the record had each press: an answer under its card, the thread resolved or
 *  open, a setting chosen. Presses for another record are left out. */
export function withPendingActs(data: RecordPageData, acts: PendingAct[]): RecordPageData {
  let shown = data;
  for (const pending of acts) {
    const { body } = pending;
    // A thread's question answered in the project's chat.
    const asked = body.action === "send" && !data.task && body.task ? shown.entries.findLast((entry) => entry.kind === "asked" && entry.card === body.card) : undefined;
    if (asked?.kind === "asked") {
      if (!asked.answer) shown = { ...shown, entries: [...shown.entries, { ...asked, id: pending.id, at: pending.at, answer: { at: pending.at, text: String(body.text ?? ""), pressed: true } }] };
      continue;
    }
    if ((typeof body.task === "string" && body.task ? body.task : undefined) !== data.task) continue;
    if (body.action === "send" && typeof body.card === "string") {
      if (shown.entries.some((entry) => entry.kind === "answer" && entry.card === body.card)) continue;
      const card = shown.entries.flatMap((entry) => (entry.kind === "card" && entry.card === body.card ? [entry] : []))[0];
      if (!card) continue;
      const said = typeof body.text === "string" ? body.text : "";
      const answer: RecordEntry = { id: pending.id, at: pending.at, kind: "answer", card: body.card, cid: pending.id, ...(card.ask === "permission" ? { choice: said } : { text: said, ...(card.questions ? { pressed: true as const } : {}) }) };
      shown = { ...shown, entries: [...shown.entries, answer] };
    } else if (body.action === "react" && typeof body.post === "string") {
      const emoji = typeof body.emoji === "string" ? body.emoji : undefined;
      if (reactionsOf(shown.entries).get(body.post)?.emoji !== emoji) shown = { ...shown, entries: [...shown.entries, { id: pending.id, at: pending.at, kind: "reaction", post: body.post, cid: pending.id, ...(emoji ? { emoji } : {}) }] };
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
  return { ...data, state: "idle", entries: [...data.entries, { id: `${send.id}-reopened`, at: send.at, kind: "reopened", who: "user" }] };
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
  const forgotten = text("forget");
  if (forgotten && next.allowed) next = { ...next, allowed: next.allowed.filter((row) => row.id !== forgotten) };
  const others = text("otherProjects");
  if (!thread && next.otherProjects && (others === "allowed" || others === "off")) next = { ...next, otherProjects: others };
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
    if (data.entries.some((entry) => entry.kind === "asked" && entry.card === body.card && entry.answer)) return false;
    if ((typeof body.task === "string" && body.task ? body.task : undefined) !== data.task) return true;
    if (body.action === "react") return !data.entries.some((entry) => entry.kind === "reaction" && entry.cid === pending.id);
    if (body.action === "send") return !data.entries.some((entry) => entry.kind === "answer" && entry.card === body.card);
    return drawn(withPendingActs(data, [pending])) !== drawn(data);
  });
}

/** What the app could not do for the page, said above its field until something else is. */
export const useRecordNotice = create<{ text: string | null }>(() => ({ text: null }));

/** What the app could not do for the page (`cid`: the press or send it is about, when the app
 *  names it): said under a send's bubble, or above the field for anything else. */
export function takeRecordNotice(text: string | null, cid?: unknown): void {
  takeUnderWay(withNotice(underWay(), text, cid));
}

/** What a page has under way that its record does not show: a hub's page keeps it for the record
 *  as the user goes to another one (hub-router.ts). */
export interface UnderWay { sends: PendingSend[]; acts: PendingAct[]; notice: string | null }

export const underWay = (): UnderWay => ({ sends: usePendingSends.getState().sends, acts: usePendingActs.getState().acts, notice: useRecordNotice.getState().text });

export function takeUnderWay({ sends, acts, notice }: UnderWay): void {
  if (usePendingSends.getState().sends !== sends) usePendingSends.setState({ sends });
  if (usePendingActs.getState().acts !== acts) usePendingActs.setState({ acts });
  useRecordNotice.setState({ text: notice });
}

/** What is under way once the page is told what could not be done. */
export function withNotice(page: UnderWay, text: string | null, cid?: unknown): UnderWay {
  const said = typeof text === "string" && text.trim() ? text.trim().slice(0, 300) : null;
  const { sends, acts } = page;
  // A press shown at once that the app could not do goes back, and its notice says so.
  if (typeof cid === "string" && acts.some((pending) => pending.id === cid)) return { ...page, acts: acts.filter((pending) => pending.id !== cid), notice: said };
  const named = typeof cid === "string" && sends.some((send) => send.id === cid) ? cid : undefined;
  if (said && (named || (said.startsWith("Not sent") && sends.some((send) => !send.failed)))) return { ...page, sends: failedSends(sends, said.replace(/^Not sent:?\s*/, ""), named) };
  return { ...page, notice: said };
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

/** How long a message may wait with no agent running for it before the page says so, and how
 *  long the page's own send may go unrecorded (Peter, 2026-12-07: "Working" is only the page's hope;
 *  after some seconds it must warn). NO_AGENT_MS is record-work.ts's, which the listing reads by too. */
export { NO_AGENT_MS };
export const UNRECORDED_MS = 15_000;
/** A steer waits on the agent before the record has it (its host gives it 45 s, spawn-support.ts). */
export const STEER_UNRECORDED_MS = 60_000;

export function clockOf(at: string | number): string {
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
  | { kind: "you"; id: string; at: string; text: string; attachments?: SentAttachment[]; entry?: string; mark?: YouMark; /** Pressed on its question, which shows it. */ pressed?: true }
  | { kind: "post"; id: string; at: string; text: string; edited?: string; files?: string[]; sources?: string[]; /** The thread it is about: a line over it. */ about?: { task: string; title?: string }; /** The user's emoji under it. */ reaction?: string }
  /** A thread's question, in the project's chat. `brief`: one of more open ones than stand here in full. */
  | { kind: "asked"; id: string; at: string; task: string; title?: string; card: string; text: string; questions?: Asked[]; final?: true; answered?: true; answer?: CardAnswer; brief?: true }
  /** `waiting`: since when an open card of its turn waits on the user; the row says so, not Working.
   *  `waits`: when answered cards of its turn waited on them, which is none of its work. */
  | { kind: "work"; id: string; run?: string; startedAt: string; turnAt?: string; from?: string; endedAt?: string; working: boolean; woken?: boolean; waiting?: string; waits?: Array<{ from: string; to: string }>; /** Its question to the user stands in its place (seenItems). */ asks?: true }
  /** `ahead`: a new session's line over a message no turn has taken up yet (sessionAhead). */
  | { kind: "event"; id: string; at: string; text: string; ahead?: boolean }
  /** `as`: what it is of an exchange with another thread or project (peers.ts); a message else. */
  | { kind: "relay"; id: string; at: string; who: string; text: string; as?: "question" | "answer" }
  /** `place`: where the user wrote them, when that is not the project chat. */
  | { kind: "forwarded"; id: string; at: string; messages: Array<{ id: string; at: string; text: string; attachments?: SentAttachment[] }>; whole: string; place?: string }
  /** What this record's agent asked, told or answered another thread or project. A question's answers
   *  come in its own row, which says so in place: no row of theirs. */
  | { kind: "sent"; id: string; at: string; to: string; as: "question" | "answer" | "message"; text: string; task?: string; withWords?: true; answers?: Array<{ at: string; text: string }>; failed?: string }
  | { kind: "card"; id: string; at: string; card: string; ask: string; text: string; edited?: string; questions?: Asked[]; final?: true; background?: string; answer?: CardAnswer; options?: string[]; run?: string; terminal?: boolean; answered?: boolean; files?: string[]; sources?: string[];
      /** A permission's tool call, its options' kinds and the agent that asks: the chat view's card. */
      tool?: AskedToolCall; kinds?: string[]; agent?: string }
  | { kind: "failure"; id: string; at: string; outcome: "interrupted" | "failed"; run?: string; why?: string; agent?: string; ms?: number; past?: boolean; login?: boolean;
      trouble?: { kind: string; resetsAt?: string }; /** When it goes on by itself (ISO). */ goesOnAt?: string;
      /** Past: when a turn began after it, whose, and whether that one failed too. */ wentOn?: { at: string; agent?: string; failed?: true } }
  | { kind: "notice"; id: string; at: string; reason: NoticeReason; text: string; since?: string; agent?: string; run?: string }
  /** What Delete From Here cut, as one quiet line in its place; Undo while nothing happened since. */
  | { kind: "deleted"; id: string; at: string; text: string; why?: string; undo: boolean };

/** What a `sent` row says: who, and how it stands. */
export function sentLine(item: Extract<PageItem, { kind: "sent" }>): string {
  if (item.failed) return `Not sent to ${item.to}: ${item.failed}`;
  if (item.as === "question") return `Asked ${item.to}, ${item.answers?.length ? "answered" : "waiting"}`;
  return `${item.as === "answer" ? "Answered" : "Told"} ${item.to}`;
}

/** The quiet line a cut leaves: what went, in a few words. */
export function deletedLine({ messages, relayed, posts }: CutCount): string {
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

/** How long a turn's row worked up to `until`, without the time a permission card held it up (the
 *  user's wait, not its work: "Worked 2h 59m" was a card nobody had answered). */
export function workedMs(item: Extract<PageItem, { kind: "work" }>, until: number, from = item.from ?? item.startedAt): number {
  let at = Date.parse(from);
  let ms = 0;
  for (const wait of [...(item.waits ?? [])].sort((a, b) => Date.parse(a.from) - Date.parse(b.from))) {
    const [began, ended] = [Date.parse(wait.from), Math.min(Date.parse(wait.to), until)];
    if (began > at) ms += Math.min(began, until) - at;
    at = Math.max(at, ended);
  }
  return Math.max(0, ms + until - at);
}

/** How long a turn worked, for the time under its posts; the last post of the turn folds its
 *  steps out from there (Peter, 2026-12-08: "Worked" again, but only on hover). */
export interface Worked { text: string; turnAt: string; endedAt: string; last: boolean }

/** Each post of an ended turn: how long its turn worked (from when its message was taken up), and
 *  whether it is the turn's last post, under which its steps fold out. */
export function workedForPosts(items: PageItem[]): Map<string, Worked> {
  const worked = new Map<string, Worked>();
  let posts: Array<{ id: string; at: string }> = [];
  for (const item of items) {
    if (item.kind === "post") posts.push(item);
    else if (item.kind === "work") {
      if (!item.working && item.endedAt) {
        const text = `Worked ${minutes(workedMs(item, Date.parse(item.endedAt), item.startedAt))}`;
        const turnAt = item.turnAt ?? item.startedAt;
        // A post from before the turn (a new project's start message) is none of its work.
        const own = posts.filter((post) => Date.parse(post.at) >= Date.parse(turnAt));
        own.forEach(({ id }, index) => worked.set(id, { text, turnAt, endedAt: item.endedAt!, last: index === own.length - 1 }));
      }
      posts = [];
    }
  }
  return worked;
}

/** When each permission card waited on the user, from when it was asked to its answer. */
function answeredWaits(entries: RecordEntry[]): Array<{ from: string; to: string; run?: string }> {
  const answers = new Map(entries.flatMap((entry) => (entry.kind === "answer" ? [[entry.card, entry.at] as const] : [])));
  return entries.flatMap((entry) => {
    const to = entry.kind === "card" && entry.ask === "permission" ? answers.get(entry.card) : undefined;
    return to && entry.kind === "card" ? [{ from: entry.at, to, ...(entry.run ? { run: entry.run } : {}) }] : [];
  });
}

/** When a row is from: a work row counts from its start. */
const atOf = (item: PageItem): string => (item.kind === "work" ? item.startedAt : item.at);

/**
 * The conversation as the page draws it: a list of TURN GROUPS in the order they were first drawn
 * (Peter, 2026-12-04: the Working row jumped above and below his message as its state changed).
 * A group is [what opened it] [what happened in it] [its one work row]; an open card waits under
 * its work row. A message of the user's (an answer, a coordinator's message) written while a turn
 * runs joins that turn only when it was steered into it; otherwise it opens the next group,
 * after the running one, whose work row shows from then on and the turn that takes it up keeps.
 * Live state changes a row (working, its text), never where it is. Every row's id stays the same
 * for its life: a group's work row is `<group>-work`, a bubble the page sent keeps its `cid`.
 * A quiet turn leaves nothing; a turn nothing began (a wake) shows its row only once it posted, or
 * the user steered a message into it.
 * `away`: the other computer the thread runs on is not connected. A message waits for that, which
 * the line above the field says (awayLine), and shows no work.
 */
export function pageItems(entries: RecordEntry[], runs: RecordRun[] = [], now?: number, settings?: Pick<RecordSettings, "agent">, away = false): PageItem[] {
  // What Delete From Here cut is not drawn; its line is. Undo stays while nothing came after it.
  // A long record comes in pages: a cut may have begun before the entries this one has.
  const undoable = undoableCut(entries, true)?.id;
  entries = [...inTime(liveEntries(entries, true), runs)];
  const reactions = reactionsOf(entries);
  const edits = new Map(entries.flatMap((entry) => (entry.kind === "edit" ? [[entry.post, entry] as const] : [])));
  const answers = new Map(entries.flatMap((entry) => (entry.kind === "answer" ? [[entry.card, entry] as const] : [])));
  const answered = new Set(answers.keys());
  const askedHere = new Set<string>();
  // What each permission card asked, as a trace says it ("post", "git add …"); a card from before
  // the record kept its tool call says it in its text ("Read File" of "May it: Read File?").
  const permissionOf = new Map(entries.flatMap((entry) => (entry.kind === "card" && entry.ask === "permission"
    ? [[entry.card, shortAsk(entry.tool ? askWords(entry.tool, "it").short : entry.text.replace(/^May it: /, "").replace(/\?$/, ""))] as const] : [])));
  const agentOf = (run?: string) => runs.find((entry) => entry.id === run)?.agent;

  type Work = Extract<PageItem, { kind: "work" }>;
  interface Group { id: string; openers: PageItem[]; content: PageItem[]; cards: PageItem[]; work?: Work; run?: string; /** The run its message was first given to, when another took it up after a failure. */ firstRun?: string; failed?: boolean; during?: Group; taken?: string; /** An answer to what its agent asked another opened it: it draws nothing itself, its turn does. */ heard?: boolean }
  const groups: Group[] = [];
  let running: Group | undefined;
  let pending: Group | undefined;
  const open = (id: string): Group => { const group: Group = { id: `g-${id}`, openers: [], content: [], cards: [] }; groups.push(group); return group; };
  /** A wake's turn shows its row only once there is something to show: a post, or a message the user
   *  steered into it (the title's mark says it works until then). */
  const rowShows = (group: Group) => !group.work?.woken || group.content.some((item) => item.kind === "post" || item.kind === "you");
  const current = () => running ?? pending ?? groups.at(-1) ?? open("start");
  let lastResolve: PageItem | undefined;
  /** The questions its agent asked other threads and projects, by their exchange. */
  const asks = new Map<string, Extract<PageItem, { kind: "sent" }>>();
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
    const sent = group.openers[0] && atOf(group.openers[0]);
    if (!sent) return undefined;
    return lastEndAt && Date.parse(lastEndAt) > Date.parse(sent) ? lastEndAt : sent;
  };

  for (const entry of entries) {
    const said = (item: PageItem) => {
      // Into the turn under way only when steered there; else it opens (or joins) the next group.
      if (running && "steer" in entry && entry.steer) {
        // A turn no row shows (a wake's) shows one from the user's message on: the row the page drew
        // under it as it was sent, which went as the record came, so the page sank back and nothing
        // said the message was taken up (Peter, 2026-12-24).
        if (item.kind === "you" && running.work && !rowShows(running)) running.work = { ...running.work, id: `g-${item.id}-work`, from: entry.at };
        running.content.push(item.kind === "you" ? { ...item, mark: { kind: "steered" } } : item);
      } else {
        // A group a turn took while it ran is over: what is written after it opens its own, at the
        // end (Peter, 2026-12-08: his message went into a group from an hour before, above a post).
        if (pending?.taken) pending = undefined;
        pending ??= open(("cid" in entry && entry.cid) || entry.id);
        pending.openers.push(item);
        // Written while a turn ran: an agent that takes it into that turn starts none for it.
        if (running && !running.work?.woken) pending.during ??= running;
      }
    };
    if (entry.kind === "notice" && entry.resumed) resumed = true;
    switch (entry.kind) {
      case "notice":
        if (entry.reason === "stopped") current().content.push({ kind: "event", id: entry.id, at: entry.at, text: entry.text });
        break;
      case "message":
        // Another agent's words (its coordinator's, or the goal of the agent that made the project)
        // fold to one quiet row the user opens to debug; never the user's bubble.
        // The user's own words the coordinator passed on from the project chat: theirs, marked as
        // forwarded, with the whole of what the agent got one click away (Peter, 2026-12-06).
        if (entry.exchange && entry.from === "agent") {
          const asked = entry.as === "answer" ? asks.get(entry.exchange) : undefined;
          const row: PageItem | undefined = asked ? undefined
            : entry.forwarded?.length ? { kind: "forwarded", id: entry.id, at: entry.at, whole: entry.text, place: entry.project ?? entry.who ?? "another thread", messages: entry.forwarded.map((message) => ({ id: message.id, at: message.at, text: message.text, ...(message.files?.length ? { attachments: sentFiles(message.files) } : {}) })) }
            : { kind: "relay", id: entry.id, at: entry.at, who: entry.who ?? "an agent", text: entry.text, ...(entry.as && entry.as !== "message" ? { as: entry.as } : {}) };
          if (asked) asked.answers = [...(asked.answers ?? []), { at: entry.at, text: entry.text }];
          // Only for knowing: it begins nothing.
          if (entry.rides) { if (row) current().content.push(row); }
          else if (row) said(row);
          else if (!entry.steer) {
            if (pending?.taken) pending = undefined;
            pending ??= open(entry.id);
            pending.heard = true;
            if (running && !running.work?.woken) pending.during ??= running;
          }
          break;
        }
        if (entry.from === "coordinator" && entry.forwarded?.length) said({ kind: "forwarded", id: entry.id, at: entry.at, whole: entry.text ?? "", messages: entry.forwarded.map((message) => ({ id: message.id, at: message.at, text: message.text, ...(message.files?.length ? { attachments: sentFiles(message.files) } : {}) })) });
        else if (entry.from && entry.from !== "user") said({ kind: "relay", id: entry.id, at: entry.at, who: entry.from === "coordinator" ? "Coordinator" : entry.who ?? "an agent", text: entry.text ?? "" });
        else said({ kind: "you", id: entry.cid ?? entry.id, entry: entry.id, at: entry.at, text: entry.text ?? "", ...(entry.files?.length ? { attachments: sentFiles(entry.files) } : {}) });
        break;
      case "answer":
        if (entry.text || entry.files?.length) {
          const item: PageItem = { kind: "you", id: entry.cid ?? entry.id, entry: entry.id, at: entry.at, text: entry.text ?? "", ...(entry.files?.length ? { attachments: sentFiles(entry.files) } : {}), ...(entry.pressed ? { pressed: true as const } : {}) };
          // The question stays where it was asked, as what the agent asked, and the answer goes
          // under it, whether or not the turn that asked it still runs (Peter, 2026-12-19: answered
          // in its turn, the question went and came back as a cut-off grey line over his answer,
          // its ** unrendered). Answered after, the answer opens the next turn; answered in it, the
          // turn's block ends at the question and the rest of the turn goes on under the answer,
          // in a group of its own, so what it posts next comes after the answer, not above it.
          if (running) {
            for (const group of groups) {
              group.cards = group.cards.flatMap((card) => (card.kind !== "card" || card.card !== entry.card ? [card]
                : card.ask === "question" && !card.terminal ? [{ kind: "card", id: card.id, at: card.at, card: card.card, ask: "question", text: card.text, ...(card.edited ? { edited: card.edited } : {}), ...askedOf(card), answered: true, ...answerOf(entry, card.questions), ...attachedOf(card) }] : []));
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
        } else if (entry.closed) {
          // One closed unanswered stays where it stood: what its turn posts next comes under it.
          for (const group of groups) {
            const over = group.cards.filter((card) => card.kind === "card" && card.card === entry.card);
            if (!over.length) continue;
            group.cards = group.cards.filter((card) => !over.includes(card));
            group.content.push(...over);
          }
        } else if (entry.choice && permissionOf.has(entry.card ?? "")) {
          // A permission the user answered stays as one quiet line where its card was.
          current().content.push({ kind: "event", id: entry.id, at: entry.at, text: permissionLine(entry.choice, permissionOf.get(entry.card ?? "") ?? "") });
        }
        break;
      case "asked": {
        // Where it was first asked; what it says now is the last of its entries.
        if (askedHere.has(entry.card)) break;
        askedHere.add(entry.card);
        const last = entries.findLast((other) => other.kind === "asked" && other.card === entry.card) as typeof entry;
        current().content.push({ kind: "asked", id: `asked-${entry.card}`, at: entry.at, task: entry.task, ...(last.title ? { title: last.title } : {}), card: entry.card, text: last.text, ...(last.questions ? { questions: last.questions } : {}), ...(last.final ? { final: true } : {}),
          ...(last.answer ? { answered: true as const, answer: answerSaid(last.answer, last.questions) } : {}) });
        break;
      }
      case "sent": {
        const row: Extract<PageItem, { kind: "sent" }> = { kind: "sent", id: entry.id, at: entry.at, to: entry.to, as: entry.as, text: entry.text, ...(entry.task ? { task: entry.task } : {}), ...(entry.forwarded?.length ? { withWords: true } : {}), ...(entry.failed ? { failed: entry.failed } : {}) };
        if (entry.as === "question" && !entry.failed) asks.set(entry.exchange, row);
        current().content.push(row);
        break;
      }
      case "post": {
        const edit = edits.get(entry.id);
        const group = current();
        group.content.push({ kind: "post", id: entry.id, at: entry.at, text: edit?.text ?? entry.text ?? "", ...(edit ? { edited: edit.at } : {}), ...(entry.about ? { about: entry.about } : {}), ...(reactions.get(entry.id)?.emoji ? { reaction: reactions.get(entry.id)!.emoji } : {}), ...attachedOf(entry) });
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
          group.work = { kind: "work", id: `${group.id}-work`, run: entry.run, startedAt: (again ? undefined : waitedFrom(group)) ?? entry.at, turnAt: entry.at, working: true, ...(group.openers.length || group.heard ? {} : { woken: true }) };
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
        // What was written before it waits for no agent (record-work.ts).
        if (entry.kind === "resolved") pending = undefined;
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
        if (answered.has(entry.card ?? "") && entry.ask === "question" && !entry.terminal) current().cards.push({ kind: "card", id: entry.id, at: entry.at, card: entry.card ?? entry.id, ask: "question", text, ...edited, ...askedOf(entry), answered: true, ...answerOf(answers.get(entry.card ?? "")!, entry.questions), ...attachedOf(entry) });
        else if (!answered.has(entry.card ?? "")) current().cards.push({ kind: "card", id: entry.id, at: entry.at, card: entry.card ?? entry.id, ask: entry.ask ?? "question", text, ...edited, ...askedOf(entry), ...(entry.options ? { options: entry.options } : {}), ...(entry.run ? { run: entry.run } : {}), ...(entry.terminal ? { terminal: true } : {}), ...attachedOf(entry),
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
  const work = workUnderWay(entries, runs, now ?? Number.NEGATIVE_INFINITY, away);
  for (const group of groups) {
    if (group.work?.working && (group !== running || work.turn !== (group.run ?? ""))) group.work.working = false;
  }
  // What the user wrote while a turn runs, and no turn has taken up yet, waits for that turn's end.
  if (pending && running && running !== pending && running.work?.working && !pending.taken && !pending.work) {
    pending.openers = pending.openers.map((item) => (item.kind === "you" ? { ...item, mark: { kind: "queued" } } : item));
  }
  // Behind a turn whose row shows (one that went on by itself), it only waits: one row works.
  const shownRow = running !== undefined && running !== pending && running.work?.working && rowShows(running);
  if (pending && !pending.work && !shownRow && (work.waitsSince !== undefined || work.stale === "unbegun" || work.stale === "no-agent")) {
    pending.work = { kind: "work", id: `${pending.id}-work`, startedAt: work.waitsSince ?? waitedFrom(pending) ?? new Date().toISOString(), working: true };
  }
  // The notice that stands about a subagent: what keeps the work from going on.
  const standing = openNotice(entries, runs);
  // One that goes on by itself says so in its failure's own row, where the user reads that it stopped.
  const goesOnAt = standing?.reason === "resume" ? standing.until : undefined;
  let notice: Extract<PageItem, { kind: "notice" }> | undefined = standing && !goesOnAt
    ? { kind: "notice", id: standing.id, at: standing.at, reason: standing.reason, text: standing.text, ...(standing.since ? { since: standing.since } : {}), ...(agentOf(standing.run) ? { agent: agentOf(standing.run) } : {}), ...(standing.run ? { run: standing.run } : {}) }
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
      const sentAt = Date.parse(atOf(pending!.openers[0]!));
      const startedFor = runs.filter((run) => Date.parse(run.startedAt) >= sentAt - 1_000).at(-1);
      const text = startedFor?.endedAt
        ? `Its agent ended at ${clockOf(startedFor.endedAt)} before it began on your message; writing again starts it again`
        : `No agent was started for your message at ${clockOf(atOf(pending!.openers[0]!))}; writing again starts one`;
      notice = { kind: "notice", id: `${pending!.id}-no-agent`, at: waitingWork.startedAt, reason: "unbegun", text, ...(startedFor ? { agent: startedFor.agent, run: startedFor.id } : {}) };
    }
  }
  // A turn held up by a card the user has not answered waits on them, not works: its row says so
  // and counts from the card (Codex review, 2026-12-16: Working went on counting while it waited).
  for (const group of groups) {
    const open = group.cards.findLast((card) => card.kind === "card" && !card.answered);
    if (group.work?.working && open) group.work.waiting = atOf(open);
    if (group.work?.working && open?.kind === "card" && open.ask === "question" && !open.terminal) group.work.asks = true;
  }
  for (const { from, to, run } of answeredWaits(entries)) {
    const held = groups.find((group) => group.work && group.run !== undefined && (run === undefined || group.run === run)
      && Date.parse(group.work.startedAt) <= Date.parse(from) && (!group.work.endedAt || Date.parse(group.work.endedAt) >= Date.parse(from)));
    if (held) held.work!.waits = [...(held.work!.waits ?? []), { from, to }];
  }
  const items: PageItem[] = [];
  let before: string | undefined;
  for (const group of groups) {
    const shown: PageItem[] = [...group.openers, ...group.content];
    if (group.work && rowShows(group)) shown.push(group.work);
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
  // More threads that wait than can be read at once: one still open when the third after it came is a
  // line, and stays one. Counted so, an answer changes the height of no other question.
  const asked = items.flatMap((item) => (item.kind === "asked" ? [item] : []));
  asked.forEach((item, index) => {
    const third = asked[index + ASKED_IN_FULL];
    if (third && (!item.answer || Date.parse(item.answer.at) > Date.parse(third.at))) item.brief = true;
  });
  return filesOnce(items);
}

const ASKED_IN_FULL = 3;

/** What a question's answer said of it: the answers pressed (or named in words), or why it closed without one. */
export interface CardAnswer { at: string; picks?: number[][]; closed?: string }

const askedOf = ({ questions, background, final }: { questions?: Asked[]; background?: string; final?: true }) => ({ ...(final ? { final } : {}), ...(questions ? { questions } : {}), ...(background ? { background } : {}) });

function answerSaid({ at, text, closed }: { at: string; text?: string; closed?: string }, questions: Asked[] | undefined): CardAnswer {
  const picks = picksOf(questions, text);
  return { at, ...(picks ? { picks } : {}), ...(closed ? { closed } : {}) };
}

function answerOf(entry: Extract<RecordEntry, { kind: "answer" }>, questions: Asked[] | undefined): { answer?: CardAnswer } {
  if (!questions && !entry.closed) return {};
  return { answer: answerSaid({ ...entry, text: entry.files?.length ? undefined : entry.text }, questions) };
}

const attachedOf = ({ files, sources }: { files?: string[]; sources?: string[] }) => (files?.length ? { files, ...(sources ? { sources } : {}) } : {});

/** What of the page is drawn: a turn's row goes when the turn ends, and gives its place to an open
 *  question as soon as that comes. The question says itself that the thread waits, and its turn
 *  as a rule ends a second or two later: the row stood over it until then, and what is above the
 *  question dropped by a line as it went (2026-12-22). A permission keeps the row, for its turn
 *  goes on in it once the user has answered. */
export function seenItems(items: PageItem[]): PageItem[] {
  // An answer that was pressed shows on the question itself, as its row's check: no bubble says it again.
  return items.filter((item) => (item.kind === "you" ? !item.pressed : item.kind !== "work" || (item.working && !item.asks)));
}

/** A line between two items: the day where it changes, and New where the user stopped reading. */
export interface PageLine { kind: "line"; id: string; /** The item it stands over. */ over: string; /** When that was, where its day is new. */ day?: string; isNew?: true }

/** What is new to a user who was away: what the agent said, asked, or failed at. What only says what
 *  it did (its work, messages between agents) is not. */
const NEWS: ReadonlySet<PageItem["kind"]> = new Set(["post", "card", "asked", "failure", "notice"]);

/** The first item the user has not seen: after the last one a page showed them and after all they
 *  wrote themselves, which they wrote having read. None in a record nobody has opened. */
export function firstNew(items: PageItem[], seen: Seen | null | undefined): string | undefined {
  if (!seen) return undefined;
  const own = items.findLast((item) => item.kind === "you");
  const read = Math.max(Date.parse(seen.at), own ? Date.parse(itemAt(own)) : 0);
  return items.find((item) => NEWS.has(item.kind) && Date.parse(itemAt(item)) > read)?.id;
}

/** The later of two marks. */
export const furthest = (a: Seen | null | undefined, b: Seen | undefined): Seen | null | undefined =>
  (!b ? a : !a || Date.parse(b.at) >= Date.parse(a.at) ? b : a);

/** Where the New line stands now. It is held while the page is in front, so it never moves as the user
 *  reads; behind, it follows what comes. `was`: null until the page has said how far the user has read.
 *  `mine`: how far this page has shown them, which the record may not have yet. */
export function newLineAt(was: string | null | undefined, { items, seen, mine, front }: { items: PageItem[]; seen: Seen | null | undefined; mine?: Seen; front: boolean }): string | null | undefined {
  if (seen === undefined || (front && was !== null)) return was;
  const read = furthest(seen, mine);
  // Nothing new since: the line stays as it was read here, and goes when another device read on.
  return firstNew(items, read) ?? (was !== null && read === mine ? was : undefined);
}

const itemAt = (item: PageItem) => (item.kind === "work" ? item.startedAt : item.at);

/** The items with their lines: the day over the first item of each, New over the first new one; both
 *  in one place are one line. */
export function withLines(items: PageItem[], newID?: string | null): Array<PageItem | PageLine> {
  let last = 0;
  return items.flatMap((item): Array<PageItem | PageLine> => {
    const date = new Date(itemAt(item));
    // A turn's own row goes as it ends: the day stands over what stays.
    const key = item.kind === "work" ? 0 : date.getFullYear() * 10_000 + date.getMonth() * 100 + date.getDate();
    const begins = key > last;
    if (begins) last = key;
    const isNew = item.id === newID;
    if (!begins && !isNew) return [item];
    return [{ kind: "line", id: begins ? `day-${key}` : "new", over: item.id, ...(begins ? { day: itemAt(item) } : {}), ...(isNew ? { isNew } : {}) }, item];
  });
}

/** What a line says: "Today 07:02", "Yesterday 22:26", "Monday 09:10" within a week, then
 *  "28 Dec 09:10", with the year when that is not this one; and New. */
export function lineText({ day, isNew }: Pick<PageLine, "day" | "isNew">, now = Date.now()): string {
  return [day && dayOf(day, now), isNew && "New"].filter(Boolean).join(" · ");
}

function dayOf(at: string, now: number): string {
  const date = new Date(at), today = new Date(now);
  const midnight = (back: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - back).getTime();
  const time = date.getTime();
  const name = time >= midnight(0) ? "Today"
    : time >= midnight(1) ? "Yesterday"
    : time >= midnight(6) ? date.toLocaleDateString([], { weekday: "long" })
    : date.toLocaleDateString([], { month: "short", day: "numeric", ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
  return `${name} ${clockOf(at)}`;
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
 *  "Allowed Edit for the session", "Allowed npm test from now on", "Refused rm …"; another option by its own name. */
export function permissionLine(choice: string, asked: string): string {
  if (/^(no|deny|reject|refuse)/i.test(choice)) return `Refused ${asked}`;
  if (/^(yes|allow|always|ok)/i.test(choice)) return /\balways\b/i.test(choice) ? `Allowed ${asked} from now on` : /\b(all|session)\b/i.test(choice) ? `Allowed ${asked} for the session` : `Allowed ${asked}`;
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

/** A time of something that is not where it stands on the page (an answer, an edit): the clock, with
 *  its day when that is not today, and its year when that is not this one. What stands in its own
 *  place has its day over it (withLines) and says the clock alone. */
export function whenOf(at: string, now = Date.now()): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date(now);
  if (date.toDateString() === today.toDateString()) return clockOf(at);
  const year = date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" as const };
  return `${date.toLocaleDateString([], { month: "short", day: "numeric", ...year })}, ${clockOf(at)}`;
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

/** What the failure box says: "Claude failed after 4m: <why>. Write to go on." (`on`: the other
 *  computer its thread runs on, where a login is made.) A turn the user
 *  stopped is no failure: it is the quiet "Stopped" line. */
export function failureText(item: Extract<PageItem, { kind: "failure" }>, now = Date.now(), on?: string): string {
  const who = item.agent ? agentLabel(item.agent) : "The agent";
  // Not the work failing: the agent wants its login made again, and nothing goes on until then.
  if (item.login) return item.past ? `${who} was not logged in` : `${who} is not logged in, so it cannot go on. Log in${on ? ` on ${on}` : ""}, and its turn goes on by itself.`;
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
