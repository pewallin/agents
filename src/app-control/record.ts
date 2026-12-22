// A thread's or the coordinator's record (threads rework, step 2): everything it has said and been
// told, kept by the CLI in the project folder, the only source of truth about threads.
//
//   <program>/conversation.jsonl            the coordinator's record
//   <program>/runs.jsonl                    the coordinator's subagents
//   <program>/steps.json                    its live step list, replaced whole
//   <program>/tasks/<task>/conversation.jsonl, runs.jsonl, steps.json   a thread's
//
// conversation.jsonl and runs.jsonl are only appended, one JSON line each, under <dir>/record.lock.
// A run's line is appended again when it changes (it ended, it learned its session): the last line
// of an id is the run as it stands.
//
// Entries of conversation.jsonl (kind):
//   message   {from: "user", text, via?}                    the user's message, before delivery
//   post      {run?, text, notify?}                         `agents post`: what the user reads
//   report    {run?, text, outputs?}                        `agents report`: for the coordinator
//   card      {card, ask: question|permission|resolve, text, options?, run?}   the one orange card
//   answer    {card, text?, choice?}                        the user's answer; the card leaves
//   turn      {run, phase: start|end, outcome?, why?, trouble?}   a subagent's turn; end has its outcome,
//             and what kind of trouble a failed one met (agent-trouble.ts)
//   edit      {post, text}                                  `agents edit`: a post changes in place
//   resolved  {who}  /  reopened {who}                       the thread's own state
//   notice    {notice, reason: silent|held, text, run?, since?, ended?}   something about its subagent
//             the user should know while it lasts (no output for long, a message that cannot reach
//             it); the same notice with ended closes it. reason resume: it goes on by itself at
//             `until`; closed with `resumed` when it did (resume.ts)
//   deleted   {from, run?, how, said, session?, fork?, why?}   Delete From Here: the entries from `from`
//             up to this one are gone from the page and from its agent's context (record-delete.ts)
//   restored  {deleted}                                     its Undo: that cut is taken back
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { workUnderWay, type WorkRun } from "../record-work.js";

export const CONVERSATION_FILE = "conversation.jsonl";
export const RUNS_FILE = "runs.jsonl";
export const STEPS_FILE = "steps.json";

/** stopped: someone stopped the turn (Stop, Esc in its view); interrupted: its agent went. */
export type TurnOutcome = "ok" | "quiet" | "stopped" | "interrupted" | "failed" | "compacted" | "compact-failed";

/** A compaction the user asked for (the page's Compact) is housekeeping, not work: its turn ends
 *  "compacted" (or "compact-failed"), never as a failed or interrupted turn. */
export const COMPACTING_FILE = "compacting.json";
export type CardKind = "question" | "permission";
export type NotifyReason = "waiting" | "done" | "failed";

interface EntryBase { id: string; at: string }

export type RecordEntry = EntryBase & (
  | { kind: "message"; from: "user" | "agent" | "coordinator"; who?: string; text: string; via?: string; cid?: string; steer?: boolean; delivery?: string; files?: string[]; forwarded?: ForwardedMessage[] }
  /** `files`: the copies of what it attaches; `sources`: the file each was copied from, in the same order. */
  | { kind: "post"; run?: string; text: string; notify?: NotifyReason; status?: string; files?: string[]; sources?: string[] }
  | { kind: "report"; run?: string; text: string; outputs?: string[]; state?: "done" | "blocked" }
  | { kind: "card"; card: string; ask: CardKind; text: string; options?: string[]; run?: string; terminal?: boolean; files?: string[]; sources?: string[];
      /** A permission's tool call (title, kind, input, locations) and each option's kind
       *  (allow_once, reject_once…): the page draws the chat view's card from them. */
      tool?: { title?: string; kind?: string; rawInput?: unknown; locations?: Array<{ path: string }> }; kinds?: string[] }
  | { kind: "answer"; card: string; text?: string; choice?: string; cid?: string; steer?: boolean; files?: string[] }
  | { kind: "turn"; run: string; phase: "start" | "end"; outcome?: TurnOutcome; why?: string; woke?: boolean; /** A failed turn its agent refused for want of a login. */ login?: boolean;
      /** What kind of trouble a failed turn met, and when its limit opens again. */ trouble?: import("../agent-trouble.js").Trouble; /** Seen from its agent's hooks while it ran in its terminal: no ACP host saw it. */ terminal?: boolean; /** Begun by someone writing in that terminal, not by a line the CLI typed. */ typedThere?: boolean;
      /** Why it began (start entries, turn-usage.ts TurnCause). */ cause?: string;
      /** What it used (end entries): numbers only, turn-usage.ts TurnUsage. */ usage?: import("../turn-usage.js").TurnUsage }
  /** `post`: the entry it changes, a post or a question's card (its entry id, not its card id). */
  | { kind: "edit"; post: string; text: string }
  | { kind: "resolved"; who: string }
  | { kind: "reopened"; who: string }
  /** The coordinator started a thread (agents spawn): the project chat shows a row for it from the
   *  record, whether or not the coordinator's turn posts anything (Peter, 2026-12-09). */
  | { kind: "started"; task: string; title?: string }
  | { kind: "notice"; notice: string; reason: NoticeReason; text: string; run?: string; since?: string; ended?: boolean; /** resume: when it goes on by itself. */ until?: string; /** resume, ended: it went on by itself. */ resumed?: boolean }
  /** Delete From Here (Peter, 2026-12-11): everything from the entry `from` up to this one is cut,
   *  from the page and from what its agent knows. `how` says how its agent forgot it: its session
   *  went on in a copy cut before the message (fork: `session` the old one, `fork` the copy), or
   *  its next start is a fresh session told the record without it (fresh, with why). `said`
   *  counts what went, for the line the page shows in its place. */
  | { kind: "deleted"; from: string; run?: string; how: CutHow; said: CutCount; session?: string; fork?: string; why?: string; started?: string[]; only?: string[] }
  | { kind: "restored"; deleted: string }
  /** Purge on a cut's line (Peter, 2026-12-11): what the cut took is gone from the record file for
   *  good, and its line from the page; the `deleted` entry stays (it holds no words) so readers and
   *  the stream keep their place. */
  | { kind: "purged"; deleted: string }
);

/** How an agent forgot what was deleted: a copy of its session cut before it, a fresh start, or
 *  none needed (it had not reached the agent, or the agent had no session yet). */
export type CutHow = "fork" | "fresh" | "none";

/** What a cut took: the user's messages (the one deleted first), other agents' messages, posts. */
export interface CutCount { messages: number; relayed: number; posts: number }

/** The user's own message from the project chat that a coordinator's message passes on (agents send
 *  --forward): their words as they wrote them, copied from the coordinator's record by its id, so a
 *  thread's page shows them as theirs, with the whole message the agent got one click away. */
export interface ForwardedMessage { id: string; at: string; text: string; name?: string; files?: string[] }

/** Why the page says something about a subagent: it has said nothing for long (silent), a
 *  message for it waits because nothing tells whether it is at its prompt (held), its provider
 *  makes it wait (limited), it has not begun on a message for a while (unbegun), or its last turn
 *  failed on something that passes and it goes on by itself then (resume). */
export type NoticeReason = "silent" | "held" | "limited" | "unbegun" | "resume";

export type RecordEntryInput = RecordEntry extends infer E ? E extends RecordEntry ? Omit<E, "id" | "at"> & { at?: string } : never : never;

/** Why a subagent started: the user sees it on the subagents page. */
export type RunStart = "fresh" | "continued" | "replaced";

export interface RunLine {
  id: string;
  agent: string;
  session?: string;
  start: RunStart;
  why?: string;
  startedAt: string;
  endedAt?: string;
  /** The tmux window in the agents' home while it runs: Open Terminal links it beside the user. */
  window?: string;
  /** Its pane in the agents' home, for Open Terminal. */
  pane?: string;
  /** Its agent's address (@agents_uuid): what is sent to a coordinator's gone subagent finds the
   *  one that runs now by it. */
  uuid?: string;
  /** The ACP view host build it runs on, for Restart on an older one. */
  host?: string;
  /** Another agent was chosen while it was in a turn: it ends once the turn does (followSettings). */
  switchAfterTurn?: boolean;
  /** It ended by itself before it began any turn, within START_FAILED_MS (its command not found, its
   *  agent refusing its options): what waits for it starts no other run of the same agent until the
   *  user writes or chooses another (subagentFor), so a start that cannot work is said once, not
   *  tried every tick. */
  startFailed?: boolean;
  /** Closed by its coordinator while it was in a turn (`agents close`): it rests once the turn ends,
   *  with this why, so the turn's last words reach its page. */
  restAfterTurn?: string;
  /** Ended on purpose (its coordinator closed or replaced it, the user started it afresh or resolved
   *  its thread), not because it rested or went: its failed turn does not go on by itself (resume.ts). */
  closed?: boolean;
  /** Delete From Here could not cut its session: its next start is a fresh session, told the
   *  record without what was deleted (an agent that cannot fork, such as Copilot). */
  freshNext?: boolean;
  /** Whether its session offered `compact` among its commands, once it said which it has: an
   *  agent that offers none (Copilot before 1.0.39) is never asked to compact (Compact when
   *  resting), since it takes "/compact" as a message for its model. */
  compacts?: boolean;
}

export interface StepList { steps: string[]; done: number; at: string }

export type RecordState = "needs-you" | "working" | "failed" | "idle" | "resolved";

/** The record's folder: a thread's under tasks/, the coordinator's the program's own. */
export function recordDir(program: string, task?: string): string {
  return task ? path.join(program, "tasks", task) : program;
}

/** A folder under tasks/ that is a thread: it has the thread's own files (task.json, its brief, its record or
 *  its runs). Any other folder an agent made there is not one (Peter, 2026-12-08: a coordinator
 *  that archived its memory in tasks/_coordinator/ showed as a thread nobody could resolve). */
export function isThreadDir(dir: string): boolean {
  return ["task.json", "brief.md", CONVERSATION_FILE, RUNS_FILE].some((file) => fs.existsSync(path.join(dir, file)));
}

function newID(prefix: string, at: Date): string {
  return `${prefix}-${at.getTime().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

const PREFIX: Record<RecordEntry["kind"], string> = {
  message: "m", post: "p", report: "r", card: "c", answer: "a", turn: "t", edit: "e", resolved: "s", reopened: "s", started: "s", notice: "n",
  deleted: "d", restored: "d", purged: "d",
};

/** Runs `work` holding <dir>/record.lock; a lock older than 10 s is a writer that died. */
export function withRecordLock<T>(dir: string, work: () => T): T {
  const lock = path.join(dir, "record.lock");
  fs.mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      break;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) { fs.rmSync(lock, { force: true }); continue; }
      } catch { continue; }
      if (Date.now() > deadline) throw new Error(`${lock} is held`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return work();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function readLines<T>(file: string): T[] {
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  const lines: T[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try { lines.push(JSON.parse(raw) as T); } catch { /* a torn line */ }
  }
  return lines;
}

/** Appends one entry and answers it with its id and time. */
export function appendEntry(dir: string, input: RecordEntryInput, now = new Date()): RecordEntry {
  const at = input.at ?? now.toISOString();
  const entry = { ...input, id: newID(PREFIX[input.kind], now), at } as RecordEntry;
  if ("text" in entry && typeof entry.text === "string") (entry as { text: string }).text = entry.text.replace(/\r\n?/g, "\n").trim();
  withRecordLock(dir, () => fs.appendFileSync(path.join(dir, CONVERSATION_FILE), `${wellFormedJSON(entry)}\n`, { mode: 0o600 }));
  return entry;
}

/** The record, entries after `after` (an id) only. */
export function readRecord(dir: string, options: { after?: string } = {}): RecordEntry[] {
  const entries = readLines<RecordEntry>(path.join(dir, CONVERSATION_FILE)).filter((entry) => entry && typeof entry.id === "string" && typeof entry.kind === "string");
  if (!options.after) return entries;
  const from = entries.findIndex((entry) => entry.id === options.after);
  return from < 0 ? entries : entries.slice(from + 1);
}

/** How much of a record's end readRecordEnd reads. */
const RECORD_END_BYTES = 32 * 1024;

/** The end of a record, enough for its row line (rowLine), without reading all of a long one: its
 *  last entries, or the whole record when those hold no post, or a cut whose start may lie earlier. */
export function readRecordEnd(dir: string, bytes = RECORD_END_BYTES): RecordEntry[] {
  const file = path.join(dir, CONVERSATION_FILE);
  let text = "";
  try {
    const descriptor = fs.openSync(file, "r");
    try {
      const { size } = fs.fstatSync(descriptor);
      if (size <= bytes) return readRecord(dir);
      const buffer = Buffer.alloc(bytes);
      const read = fs.readSync(descriptor, buffer, 0, bytes, size - bytes);
      // From the first whole line; a character the cut split is in the line before it.
      text = buffer.subarray(0, read).toString("utf8");
      text = text.slice(text.indexOf("\n") + 1);
    } finally { fs.closeSync(descriptor); }
  } catch { return []; }
  const entries = text.split("\n").flatMap((raw) => {
    try { return raw.trim() ? [JSON.parse(raw) as RecordEntry] : []; } catch { return []; }
  }).filter((entry) => entry && typeof entry.id === "string" && typeof entry.kind === "string");
  const isCut = entries.some((entry) => entry.kind === "deleted" || entry.kind === "restored" || entry.kind === "purged");
  return isCut || !entries.some((entry) => entry.kind === "post") ? readRecord(dir) : entries;
}

/** The cuts that stand (Delete From Here): each `deleted` no `restored` took back, with the
 *  index of its first entry and its own. A purged cut no longer stands: what it took is gone. */
export function standingCuts(entries: RecordEntry[]): Array<{ entry: Extract<RecordEntry, { kind: "deleted" }>; from: number; at: number }> {
  const over = new Set(entries.flatMap((entry) => (entry.kind === "restored" || entry.kind === "purged" ? [entry.deleted] : [])));
  const index = new Map(entries.map((entry, at) => [entry.id, at]));
  return entries.flatMap((entry, at) => {
    if (entry.kind !== "deleted" || over.has(entry.id)) return [];
    const from = index.get(entry.from);
    return from === undefined || from >= at ? [] : [{ entry, from, at }];
  });
}

/** The entries a cut takes, by index: from its first up to its own `deleted`, but the end of a
 *  turn that began before it (the delete stopped that turn; else it would work on for ever in what
 *  readers make of the record), and only the lines taken out of the queue for such a cut. */
export function cutIndexes(entries: RecordEntry[], cut: { entry: Extract<RecordEntry, { kind: "deleted" }>; from: number; at: number }): number[] {
  const open = new Set<string>();
  for (const entry of entries.slice(0, cut.from)) {
    if (entry.kind === "turn") entry.phase === "start" ? open.add(entry.run) : open.delete(entry.run);
  }
  const only = cut.entry.only ? new Set(cut.entry.only) : undefined;
  const gone: number[] = [];
  for (let index = cut.from; index < cut.at; index++) {
    const entry = entries[index];
    if (only) { if (only.has(entry.id)) gone.push(index); continue; }
    if (entry.kind === "turn" && entry.phase === "end" && open.has(entry.run)) { open.delete(entry.run); continue; }
    gone.push(index);
  }
  return gone;
}

/** The record as its agent and its readers know it now: what Delete From Here cut is left out
 *  (the `deleted` entry stays, the page draws its line from it); a cut taken back or purged leaves
 *  nothing, not even its line. */
export function liveEntries(entries: RecordEntry[]): RecordEntry[] {
  const over = new Set(entries.flatMap((entry) => (entry.kind === "restored" || entry.kind === "purged" ? [entry.deleted] : [])));
  const kept = (entry: RecordEntry) => entry.kind !== "restored" && entry.kind !== "purged" && !(entry.kind === "deleted" && over.has(entry.id));
  const gone = new Set(standingCuts(entries).flatMap((cut) => cutIndexes(entries, cut)));
  return entries.filter((entry, index) => !gone.has(index) && kept(entry));
}

/** The cut Undo can still take back: the latest that stands, while no turn has begun and no
 *  message come since (after that its agent has gone on from the cut). Not lines taken out of the queue. */
export function undoableCut(entries: RecordEntry[]): Extract<RecordEntry, { kind: "deleted" }> | undefined {
  const last = standingCuts(entries).at(-1);
  // A line taken out of the queue has left it: nothing to take back.
  if (!last || last.entry.only) return undefined;
  const after = entries.slice(last.at + 1);
  if (after.some((entry) => entry.kind === "message" || entry.kind === "answer" || (entry.kind === "turn" && entry.phase === "start") || entry.kind === "deleted")) return undefined;
  return last.entry;
}

/** Where a page of a long record may begin (cursor paging, Peter 2026-12-09: a long thread's page
 *  gets only its newest entries, and older ones as he scrolls up): before an entry of the user's or a
 *  wake's turn while no turn runs, so a turn and the messages it took never split over two pages. */
function pageBoundary(entries: RecordEntry[], running: boolean[], index: number): boolean {
  if (index === 0) return true;
  const entry = entries[index];
  // A turn's start begins a page only when nothing waits for it (a wake): else its messages do.
  return !running[index] && (entry.kind === "message" || (entry.kind === "turn" && entry.phase === "start" && entries[index - 1].kind === "turn"));
}

/** Whether a turn runs at each entry (before it is read): a start opens one, an end closes it. */
function runningAt(entries: RecordEntry[]): boolean[] {
  const running: boolean[] = [];
  let open = false;
  for (const entry of entries) {
    running.push(open);
    if (entry.kind === "turn") open = entry.phase === "start";
  }
  return running;
}

/** The page of about `limit` entries that ends before `end` (exclusive): its first index, moved back
 *  to a boundary (at most four pages further; past that the plain cut). A page that ends at the
 *  record's end also takes the open card that waits on the user, however old: a question to the
 *  user is never left out. */
export function recordPageStart(entries: RecordEntry[], end: number, limit: number): number {
  const running = runningAt(entries);
  const back = (from: number): number => {
    for (let index = from; index >= Math.max(0, from - 4 * limit); index--) if (pageBoundary(entries, running, index)) return index;
    return from;
  };
  let start = back(Math.max(0, end - limit));
  if (end === entries.length) {
    const card = openCard(entries);
    const at = card ? entries.findIndex((entry) => entry.id === card.id) : -1;
    if (at >= 0 && at < start) start = back(at);
  }
  return start;
}

/** The entries before `before` (an entry's id): one page of them, and whether there are older ones. */
export function recordEarlier(entries: RecordEntry[], before: string, limit: number): { entries: RecordEntry[]; more: boolean } {
  const end = entries.findIndex((entry) => entry.id === before);
  if (end <= 0) return { entries: [], more: false };
  const start = recordPageStart(entries, end, limit);
  return { entries: entries.slice(start, end), more: start > 0 };
}

/** Posts as the user reads them: an edited post has its new text and `edited`. */
export function shownPosts(entries: RecordEntry[]): Array<Extract<RecordEntry, { kind: "post" }> & { edited?: string }> {
  const edits = new Map<string, Extract<RecordEntry, { kind: "edit" }>>();
  for (const entry of entries) if (entry.kind === "edit") edits.set(entry.post, entry);
  return entries.flatMap((entry) => {
    if (entry.kind !== "post") return [];
    const edit = edits.get(entry.id);
    return [edit ? { ...entry, text: edit.text, edited: edit.at } : entry];
  });
}

/** Cards as the user reads them: an edited question has its new text and `edited` (agents edit);
 *  `open` while no answer took it. */
export function shownCards(entries: RecordEntry[]): Array<Extract<RecordEntry, { kind: "card" }> & { edited?: string; open: boolean }> {
  const edits = new Map<string, Extract<RecordEntry, { kind: "edit" }>>();
  const answered = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "edit") edits.set(entry.post, entry);
    if (entry.kind === "answer") answered.add(entry.card);
  }
  return entries.flatMap((entry) => {
    if (entry.kind !== "card") return [];
    const edit = edits.get(entry.id);
    return [{ ...entry, ...(edit ? { text: edit.text, edited: edit.at } : {}), open: !answered.has(entry.card) }];
  });
}

/** The card that waits on the user, if any: the latest card no answer took, with its edited text
 *  (a copy then: find its place in the record by its id). */
export function openCard(entries: RecordEntry[]): (Extract<RecordEntry, { kind: "card" }> & { edited?: string }) | undefined {
  const answered = new Set(entries.flatMap((entry) => (entry.kind === "answer" ? [entry.card] : [])));
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.kind !== "card" || answered.has(entry.card)) continue;
    let edit: Extract<RecordEntry, { kind: "edit" }> | undefined;
    for (const other of entries.slice(index)) if (other.kind === "edit" && other.post === entry.id) edit = other;
    return edit ? { ...entry, text: edit.text, edited: edit.at } : entry;
  }
  return undefined;
}

/**
 * The open question its agent had the user's answer to in words, in a turn that has ended since:
 * the user's own message after it, or the coordinator's passing on the user's words (--forward).
 * It is answered, though nobody answered the card itself (Peter, 2026-12-08: a thread that thanked
 * him for his yes stayed under Needs you). A permission, or a wait in a terminal, is never answered
 * so: its host or its terminal says when it is.
 */
export function answeredInWords(entries: RecordEntry[]): Extract<RecordEntry, { kind: "card" }> | undefined {
  const card = openCard(entries);
  if (!card || card.ask === "permission" || card.terminal) return undefined;
  const after = entries.slice(entries.findIndex((entry) => entry.id === card.id) + 1);
  const reply = after.findIndex((entry) => entry.kind === "message" && (entry.from === "user" || (entry.from === "coordinator" && Boolean(entry.forwarded?.length))));
  if (reply < 0) return undefined;
  return after.slice(reply + 1).some((entry) => entry.kind === "turn" && entry.phase === "end" && (entry.outcome === "ok" || entry.outcome === "quiet")) ? card : undefined;
}

/** The notice that stands now: the latest one opened and not ended, and none from before the last
 *  turn began (it was about its run as it was then). */
export function openNotice(entries: RecordEntry[]): Extract<RecordEntry, { kind: "notice" }> | undefined {
  const ended = new Set(entries.flatMap((entry) => (entry.kind === "notice" && entry.ended ? [entry.notice] : [])));
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.kind === "turn" && entry.phase === "start") return undefined;
    if (entry.kind === "notice" && !entry.ended && !ended.has(entry.notice)) return entry;
  }
  return undefined;
}

/**
 * Where a thread stands, from its record and its runs; whether a subagent's agent works is never
 * an input. Resolved: the last of resolved/reopened is resolved. Needs you: an open card. Working:
 * work is under way as record-work.ts says, which its page's Working row says too (a turn whose
 * subagent ended is over; a message steered into a turn, or taken into the one it was written in,
 * waits for none). Failed: the last turn ended failed or interrupted and nothing came after; an
 * agent's message that waits with it for its limit to open again (resume.ts) changes nothing.
 * Idle: anything else. `runs` undefined: not known, so no turn is over for want of its subagent.
 */
export function recordState(entries: RecordEntry[], runs: readonly WorkRun[] | undefined, now = Date.now()): RecordState {
  const lastResolve = [...entries].reverse().find((entry) => entry.kind === "resolved" || entry.kind === "reopened");
  if (lastResolve?.kind === "resolved") return "resolved";
  if (openCard(entries)) return "needs-you";
  if (workUnderWay(entries, runs, now).working) return "working";
  let lastTurnIndex = -1;
  entries.forEach((entry, index) => { if (entry.kind === "turn") lastTurnIndex = index; });
  const lastTurn = entries[lastTurnIndex];
  if (lastTurn?.kind === "turn" && lastTurn.phase === "end" && (lastTurn.outcome === "failed" || lastTurn.outcome === "interrupted")) {
    const waits = openNotice(entries)?.reason === "resume";
    const after = entries.slice(lastTurnIndex + 1).some((entry) => entry.kind !== "report" && entry.kind !== "edit" && entry.kind !== "notice" && !(waits && entry.kind === "message" && entry.from !== "user"));
    if (!after) return "failed";
  }
  return "idle";
}

/** A text as one plain line: Markdown links left as their label, URLs, emphasis, code marks,
 *  headings, quotes and list bullets dropped. A row shows it, never the Markdown. */
export function plainLine(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<https?:\/\/[^>\s]*>/g, "")
    .replace(/\bhttps?:\/\/[^\s)]*[^\s).,;:!?]/g, "")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|`+)/g, "")
    .replace(/(^|\s)[*_]([^*_\s][^*_]*?)[*_](?=\s|[.,;:!?)]|$)/g, "$1$2")
    .replace(/\(\s*\)/g, "")
    .replace(/\s+([.,;:!?)])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function firstSentence(text: string, limit = 120): string {
  const line = plainLine(text);
  const end = line.search(/[.!?](\s|$)/);
  const sentence = end > 0 ? line.slice(0, end + 1) : line;
  return sentence.length > limit ? `${sentence.slice(0, limit - 1).trimEnd()}…` : sentence;
}

/** The thread's latest status, as its agent gave it: a post's `status`, or a report's line (a
 *  report is one short line that stands on its own). With when it was given. */
export function latestStatus(entries: RecordEntry[]): { text: string; at: string } | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const text = entry.kind === "post" ? entry.status : entry.kind === "report" ? entry.text.split("\n")[0] : undefined;
    const line = text ? plainLine(text) : "";
    if (line) return { text: line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line, at: entry.at };
  }
  return undefined;
}

/** A row's one line, where the thread stands now, as plain text: the open question while it waits
 *  on the user; a notice about its subagent; else the status its agent last gave (`agents post
 *  --status`, or a report); else the first sentence of its last post. Nothing for a thread that
 *  has said nothing yet: its title says what it is for, its brief is not a status. */
export function rowLine(entries: RecordEntry[]): string | undefined {
  const card = openCard(entries);
  if (card) return firstSentence(card.text);
  const notice = openNotice(entries);
  if (notice) return firstSentence(notice.text);
  // A status stands until a post that gives none comes after it: that post is newer news.
  const status = latestStatus(entries);
  const post = shownPosts(entries).at(-1);
  if (status && !(post && !post.status && post.at > status.at)) return status.text;
  return post ? firstSentence(post.text) : undefined;
}

/**
 * How a thread's last post ends, as plain text, from the start of a sentence where one begins near.
 * What a thread waits on usually stands last ("It goes in once you have looked at the pull request."),
 * and its report to the coordinator often leaves it out: a coordinator given only the report resolved
 * threads that waited on the user (seen in a test run, 2026-12-22).
 */
export function lastPostEnd(entries: RecordEntry[], limit = 220): string | undefined {
  const post = shownPosts(entries).at(-1);
  const text = post ? plainLine(post.text) : "";
  if (text.length <= limit) return text || undefined;
  const end = text.slice(-limit);
  const sentence = end.search(/(?<=[.!?:]\s)\S/);
  // Half of it at least: a short last sentence alone may not say what it is about.
  return wellFormed(`…${sentence > 0 && sentence <= limit / 2 ? end.slice(sentence) : end.replace(/^\S*\s/, "")}`);
}

/** Why the last turn failed, for the failure box and the row: the end's `why`. */
export function failure(entries: RecordEntry[], runs: readonly WorkRun[] | undefined): { outcome: TurnOutcome; why?: string; at: string } | undefined {
  if (recordState(entries, runs) !== "failed") return undefined;
  const end = [...entries].reverse().find((entry): entry is Extract<RecordEntry, { kind: "turn" }> => entry.kind === "turn" && entry.phase === "end");
  return end ? { outcome: end.outcome ?? "failed", ...(end.why ? { why: end.why } : {}), at: end.at } : undefined;
}

// ---------------------------------------------------------------- runs

/** Text with each lone surrogate (half of an emoji a slice cut through, such as a pane's last
 *  words under a prompt with one) as U+FFFD: Foundation's JSON reader refuses a line that holds
 *  one, and the app dropped a record's whole list of runs with it (its pages said None running). */
export function wellFormed(text: string): string {
  return text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}

/** JSON whose strings are all well formed (wellFormed). */
export function wellFormedJSON(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === "string" ? wellFormed(item) : item));
}

export function appendRun(dir: string, run: RunLine): RunLine {
  withRecordLock(dir, () => fs.appendFileSync(path.join(dir, RUNS_FILE), `${wellFormedJSON(run)}\n`, { mode: 0o600 }));
  return run;
}

export function newRunID(now = new Date()): string {
  return newID("run", now);
}

/** Every subagent as it stands, newest first: the last line of each id wins. */
export function readRuns(dir: string): RunLine[] {
  const byID = new Map<string, RunLine>();
  for (const line of readLines<RunLine>(path.join(dir, RUNS_FILE))) {
    if (line && typeof line.id === "string") byID.set(line.id, { ...byID.get(line.id), ...line });
  }
  return [...byID.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

/** The agent that ran the record's latest turn, and its run: the run of the last turn begun, else
 *  the newest run (one that started and has not begun a turn yet). Threads and a thread's page show
 *  its mark, and a click on it opens that agent. */
export function latestTurnAgent(entries: RecordEntry[], runs: RunLine[]): { agent: string; run: string } | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.kind !== "turn") continue;
    const run = runs.find((line) => line.id === entry.run);
    if (run?.agent) return { agent: run.agent, run: run.id };
  }
  const newest = runs.find((line) => line.agent);
  return newest ? { agent: newest.agent, run: newest.id } : undefined;
}

/** Records a change to a run (it ended, it has its session now). */
export function updateRun(dir: string, id: string, change: Partial<RunLine>): RunLine | undefined {
  const current = readRuns(dir).find((run) => run.id === id);
  if (!current) return undefined;
  const updated = appendRun(dir, { ...current, ...change, id });
  // What an ended subagent asked (a permission, a wait in its terminal) nobody can answer any more:
  // its card closes, so the thread does not wait on the user for it.
  if (change.endedAt && !current.endedAt) {
    const entries = readRecord(dir);
    const answered = new Set(entries.flatMap((entry) => (entry.kind === "answer" ? [entry.card] : [])));
    for (const entry of entries) {
      if (entry.kind === "card" && (entry as { run?: string }).run === id && !answered.has(entry.card)) appendEntry(dir, { kind: "answer", card: entry.card });
    }
  }
  return updated;
}

// ---------------------------------------------------------------- steps

export function writeSteps(dir: string, steps: string[], done: number, now = new Date()): StepList | undefined {
  const file = path.join(dir, STEPS_FILE);
  fs.mkdirSync(dir, { recursive: true });
  if (steps.length === 0) { fs.rmSync(file, { force: true }); return undefined; }
  const value: StepList = { steps, done: Math.max(0, Math.min(steps.length, Math.round(done))), at: now.toISOString() };
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
  return value;
}

export function readSteps(dir: string): StepList | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dir, STEPS_FILE), "utf8")) as { steps?: unknown; done?: unknown; at?: unknown };
    if (!Array.isArray(value.steps)) return undefined;
    // The same file holds an agent's own todo list as its ACP host writes it (acp-plan.ts: each
    // step a text and a status): read as texts and how many are done, as the page draws them.
    const texts = value.steps.map((step) => (typeof step === "string" ? step : typeof (step as { text?: unknown })?.text === "string" ? (step as { text: string }).text : "")).filter(Boolean);
    const done = typeof value.done === "number" ? value.done : value.steps.filter((step) => (step as { status?: unknown })?.status === "completed").length;
    return { steps: texts, done: Math.max(0, Math.min(texts.length, done)), at: typeof value.at === "string" ? value.at : "" };
  } catch {
    return undefined;
  }
}

/** Whether text an agent wrote is more than a remark along the way: a paragraph, a list, or some
 *  length. A thread page shows such text under Working while it works (turnSaid in the view), and
 *  its coordinator hears of it when the agent then works on (the ACP host). */
export function saysToUser(text: string): boolean {
  const said = text.trim();
  return said.length >= 160 || /\n\s*\n|\n\s*(?:[-*]|\d+[.)])\s/.test(said);
}
