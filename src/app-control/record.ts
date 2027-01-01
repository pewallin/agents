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
//   reaction  {post, emoji?}                                the user's emoji under a post; with none, taken back (react.ts)
//   asked     {task, card, text, questions?, answer?}        in the project's: a thread's question, shown
//             in its chat too; written again when it is answered or changed (asked-in-project.ts)
//   resolved  {who}  /  reopened {who}                       the thread's own state
//   notice    {notice, reason: silent|held, text, run?, since?, ended?}   something about its subagent
//             the user should know while it lasts (no output for long, a message that cannot reach
//             it); the same notice with ended closes it. reason resume: it goes on by itself at
//             `until`; closed with `resumed` when it did (resume.ts). reason stopped: a background command of
//             its was stopped with it; written ended, a line of what happened (background-work.ts)
//   deleted   {from, run?, how, said, session?, fork?, why?}   Delete From Here: the entries from `from`
//             up to this one are gone from the page and from its agent's context (record-delete.ts)
//   restored  {deleted}                                     its Undo: that cut is taken back
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { withLock } from "./file-lock.js";
import { showInProject } from "./asked-in-project.js";
import { openCard, openNotice, reactionsOf, type RecordEntry, type RecordEntryInput, type RecordState, type RunLine, type StepList, type TurnOutcome } from "../record-entries.js";
import { inTime, workUnderWay, type WorkRun } from "../record-work.js";

/** What it holds, and the rules its page goes by too. */
export * from "../record-entries.js";

export const CONVERSATION_FILE = "conversation.jsonl";
export const RUNS_FILE = "runs.jsonl";
export const STEPS_FILE = "steps.json";

/** A compaction the user asked for (the page's Compact) is housekeeping, not work: its turn ends
 *  "compacted" (or "compact-failed"), never as a failed or interrupted turn. */
export const COMPACTING_FILE = "compacting.json";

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
  message: "m", post: "p", report: "r", card: "c", answer: "a", turn: "t", edit: "e", resolved: "s", reopened: "s", started: "s", asked: "q", notice: "n", sent: "x", reaction: "l",
  deleted: "d", restored: "d", purged: "d",
};

/** How long a folder's time alone is trusted: a file changed in place, by hand, is seen after this. */
export const FOLDER_TRUSTED_MS = 10_000;

/** When anything was last written in a thread's folder: every write there takes a lock beside the
 *  file or puts a new file in its place, and both change the folder's own time. One look at it says
 *  that nothing happened in a thread, which is most of them once a project has hundreds. */
export function folderChangedAt(dir: string): number {
  try { return fs.statSync(dir).mtimeMs; } catch { return 0; }
}

/** Runs `work` holding <dir>/record.lock (or `name`), waiting for whoever holds it (file-lock.ts). */
export function withRecordLock<T>(dir: string, work: () => T, { name = "record.lock", ...times }: { name?: string; waitMs?: number; staleMs?: number } = {}): T {
  return withLock(path.join(dir, name), work, times);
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

/** What showInProject reads and writes records with. */
const RECORDS = { read: (dir: string) => readRecord(dir), append: (dir: string, entry: RecordEntryInput) => appendEntry(dir, entry), file: CONVERSATION_FILE };

/** Appends one entry and answers it with its id and time. */
export function appendEntry(dir: string, input: RecordEntryInput, now = new Date()): RecordEntry {
  const at = input.at ?? now.toISOString();
  const entry = { ...input, id: newID(PREFIX[input.kind], now), at } as RecordEntry;
  if ("text" in entry && typeof entry.text === "string") (entry as { text: string }).text = entry.text.replace(/\r\n?/g, "\n").trim();
  withRecordLock(dir, () => fs.appendFileSync(path.join(dir, CONVERSATION_FILE), `${wellFormedJSON(entry)}\n`, { mode: 0o600 }));
  showInProject(dir, [entry], RECORDS);
  return entry;
}

/** Appends entries as another computer wrote them, by their ids (runner-threads.ts): those the record
 *  has already are left out, so what comes twice is there once. Answers the ones it did not have. */
export function addEntries(dir: string, entries: RecordEntry[]): RecordEntry[] {
  const added = withRecordLock(dir, () => {
    const known = new Set(readRecord(dir).map((entry) => entry.id));
    const fresh = entries.filter((entry) => !known.has(entry.id) && known.add(entry.id));
    if (fresh.length) fs.appendFileSync(path.join(dir, CONVERSATION_FILE), fresh.map((entry) => `${wellFormedJSON(entry)}\n`).join(""), { mode: 0o600 });
    return fresh;
  });
  if (added.length) showInProject(dir, added, RECORDS);
  return added;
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

/**
 * What the record's agent still asks the user in its own posts: the last question in what it posted
 * since they last wrote there, as it stands after its edits. A coordinator asks so, in words; no
 * card closes when the user answers the same thing in a thread (Peter, 2026-12-24: his yes in a
 * thread left the question standing in the project chat, and he asked hours later if he had answered).
 */
export function asksInWords(entries: RecordEntry[]): string | undefined {
  const last = entries.findLastIndex((entry) => (entry.kind === "message" && entry.from === "user") || entry.kind === "answer");
  // 👍 or 👎 under it is their answer (react.ts).
  const reactions = reactionsOf(entries);
  for (const post of shownPosts(entries.slice(last + 1)).reverse()) {
    if (["👍", "👎"].includes(reactions.get(post.id)?.emoji ?? "")) continue;
    const questions = post.text.replace(/```[\s\S]*?(?:```|$)/g, "").split(/\n+/).flatMap((line) => plainLine(line).match(/[^.!?]+(?:[.!?](?!\s|$)[^.!?]*)*\?(?=\s|$)/g) ?? []);
    const question = questions.at(-1)?.trim();
    if (question) return question;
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
 * Idle: anything else, also a message that waits for the other computer the thread runs on (`away`).
 * `runs` undefined: not known, so no turn is over for want of its subagent.
 */
export function recordState(entries: RecordEntry[], runs: readonly WorkRun[] | undefined, now = Date.now(), away = false): RecordState {
  entries = [...inTime(entries, runs)];
  const lastResolve = [...entries].reverse().find((entry) => entry.kind === "resolved" || entry.kind === "reopened");
  if (lastResolve?.kind === "resolved") return "resolved";
  if (openCard(entries)) return "needs-you";
  if (workUnderWay(entries, runs, now, away).working) return "working";
  let lastTurnIndex = -1;
  entries.forEach((entry, index) => { if (entry.kind === "turn") lastTurnIndex = index; });
  const lastTurn = entries[lastTurnIndex];
  if (lastTurn?.kind === "turn" && lastTurn.phase === "end" && (lastTurn.outcome === "failed" || lastTurn.outcome === "interrupted")) {
    const waits = openNotice(entries)?.reason === "resume";
    const after = entries.slice(lastTurnIndex + 1).some((entry) => entry.kind !== "report" && entry.kind !== "edit" && entry.kind !== "notice" && entry.kind !== "reaction" && !(waits && entry.kind === "message" && entry.from !== "user"));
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
      if (entry.kind === "card" && entry.run === id && !entry.native && !answered.has(entry.card)) appendEntry(dir, { kind: "answer", card: entry.card });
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
