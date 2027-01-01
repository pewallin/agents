// Message queues and the lines that wake an agent.

import { appControlCommandText } from "./self.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { sharedCLIPath } from "./briefs.js";
import { protocolFile } from "./coordinator.js";
import { newMessageID } from "./delivery.js";
import { shellQuote } from "./launch.js";
import { SETTLED_REPORTS, oneLine } from "./processes.js";
import { programLanguage, readJSON, taskPaths, writeFileAtomic } from "./program.js";
import { appInputState, deliveredAt, userDeliveredAt } from "./user-input.js";
import { readFileOr } from "./supervisor-control.js";
import { clockText } from "./watch.js";
import { asksInWords, liveEntries, openCard, readRecord, recordDir } from "./record.js";
import { envelopeBlock, envelopeLine, USER_WROTE, type EnvelopeAttributes } from "../agent-envelope.js";
import type { CodedError, MessageEvent, PaneRecord, PassedOn, QueuedMessage, TaskMeta, ThreadReport } from "./types.js";

// A queued line carries its message and a few words on what it is about: the agent's prompt gets
// only those words and the file the message waits in (deliveryLine).
// Every queued line has an id, which names its delivery record (messageRecord); the queue file
// starts with the time, so lines go out in the order they came.
// A message is one line, but for one written as Markdown (`lines`: a coordinator's start), whose
// paragraphs and lists stay: the prompt only names the file that holds it.
// `event` is what its envelope says of it (agent-envelope.ts): kind, from, words, thread and
// replyTo; a wake from the CLI by default.
export function enqueueMessage(program: string, targetUUID: string, text: string | undefined, summary: string, id = newMessageID(), { lines = false, event = {}, at = undefined, starts = false, atOnce = false, said = [] }: { lines?: boolean; event?: MessageEvent; at?: number; starts?: boolean; atOnce?: boolean; said?: PassedOn[] } = {}) {
  const dir = path.join(program, ".queue", targetUUID);
  fs.mkdirSync(dir, { recursive: true });
  const body = lines ? String(text || "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim() : oneLine(text, 2000);
  const entry = { id, summary: oneLine(summary, summaryLimit(event)), text: body, event: messageEvent(event), ...(starts ? { starts: true } : {}), ...(atOnce ? { atOnce: true } : {}), ...(said.length ? { said } : {}) };
  // `at` orders it among the queued lines (a fresh run's start goes before the wake that came).
  writeFileAtomic(path.join(dir, `${at ?? Date.now()}-${id}.txt`), `${JSON.stringify(entry)}\n`);
  return id;
}

/** Whether a line is only for the subagent it was queued for: its start, the reminders of its turns,
 *  and the threads' digest it was given. The one after it gets its own. */
export function isOfOneRun(entry: QueuedMessage) {
  return entry.event?.kind === "start" || (entry.event?.kind === "note" && (entry.summary === "Reminder" || entry.summary === THREADS_NOW));
}

/** The lines that wait, moved from the address of one subagent of a record to the next one's; each keeps
 *  its place in time. Its riders too: they go in with its first line, and came after it when they
 *  waited for the supervisor's next look (a coordinator was asked for a computer it had not heard of). */
export function moveQueued(program: string, from: string, to: string) {
  const names = from === to ? [] : [...queueNames(program, from, ".txt"), ...queueNames(program, from, RIDER_SUFFIX)];
  if (names.length > 0) fs.mkdirSync(path.join(program, ".queue", to), { recursive: true });
  for (const name of names) {
    const entry = readQueued(path.join(program, ".queue", from, name));
    if (entry && isOfOneRun(entry)) { fs.rmSync(path.join(program, ".queue", from, name), { force: true }); continue; }
    try { fs.renameSync(path.join(program, ".queue", from, name), path.join(program, ".queue", to, name)); } catch { /* taken meanwhile */ }
  }
}

/** Whether a message that was to go in at once still waits for the agent at `uuid` to stand there:
 *  one steered now would reach the agent before it. `byUser`: only their own count, since what
 *  agents sent waits for the end of the user's turn. What is on its way in: linesAreIn (taken.ts). */
export function waitsToBegin(program: string, uuid: string | undefined, { byUser = false } = {}) {
  if (!uuid) return false;
  const dir = path.join(program, ".queue", uuid);
  return queueNames(program, uuid, ".txt").some((name) => {
    const entry = readQueued(path.join(dir, name));
    return entry?.atOnce && (!byUser || entry.event?.from === "user");
  });
}

// Takes a line back that still waits in an agent's queue; a line that went in stays.
export function dropQueued(program: string, uuid: string, id: string) {
  for (const name of queueNames(program, uuid, `-${id}.txt`)) fs.rmSync(path.join(program, ".queue", uuid, name), { force: true });
}

/** Takes back a line or a rider an agent has not got yet; whether it was still there. */
export function takeBack(program: string, uuid: string, id: string): boolean {
  const waits = [".txt", RIDER_SUFFIX].flatMap((suffix) => queueNames(program, uuid, `-${id}${suffix}`));
  for (const name of waits) fs.rmSync(path.join(program, ".queue", uuid, name), { force: true });
  return waits.length > 0;
}

// A line sent with --no-wake (from before every send woke) waits beside the queued lines as a
// rider: it wakes nobody, and goes out with the next line typed into that agent's prompt
// (typeQueuedLines).
export const RIDER_SUFFIX = ".info";

// `due`: when a rider that nobody's line took yet goes in by itself (promoteDueRiders), so what a
// coordinator should know never waits on another line for long. Without it, it waits for one.
// `lines`: a rider written as Markdown (the threads' digest), kept as written.
// `held`: a note only for knowing (THREAD_NOTE_DUE_MS): once due it is screened (note-screening.ts)
// before it may go in by itself; `screened` then says how that went (settleScreened).
export function enqueueRider(program: string, targetUUID: string, text: string | undefined, summary: string, id = newMessageID(), event: MessageEvent = {}, { due = undefined, lines = false, held = false, stillAsks = undefined }: { due?: number; lines?: boolean; held?: boolean; stillAsks?: string } = {}) {
  const dir = path.join(program, ".queue", targetUUID);
  fs.mkdirSync(dir, { recursive: true });
  const kept = messageEvent({ kind: "note", ...event });
  const body = lines ? String(text || "").replace(/[ \t]+$/gm, "").trim() : oneLine(text, 2000);
  const entry = { id, summary: oneLine(summary, summaryLimit(kept)), text: body, event: kept, ...(Number(due) > 0 ? { due: Number(due) } : {}), ...(held ? { held: true } : {}), ...(stillAsks ? { stillAsks } : {}) };
  writeFileAtomic(path.join(dir, `${Date.now()}-${id}${RIDER_SUFFIX}`), `${JSON.stringify(entry)}\n`);
  return id;
}

/** How long a note of a thread (its post, the user's message there) waits for the coordinator's
 *  next line before it goes in by itself (Peter, 2026-12-08: notes are for knowing, but must not
 *  lie unread while something may need the coordinator). Notes that come meanwhile go in with it,
 *  as one line: one turn for them all. Once due, a cheap model first screens them
 *  (note-screening.ts, Peter 2026-12-20): only those that need the coordinator now go in; the rest
 *  wait for its next line. AGENTS_THREAD_NOTE_DUE_MS shortens it for scripts/usage-scenarios. */
export const THREAD_NOTE_DUE_MS = Number(process.env.AGENTS_THREAD_NOTE_DUE_MS) > 0 ? Number(process.env.AGENTS_THREAD_NOTE_DUE_MS) : 2 * 60 * 1000;
/** A thread's question to the user: sooner, as another thread or the coordinator may have its
 *  answer; it also starts a coordinator that rested (RESTED_NOTE_DELAY_MS), which a note does not. */
export const QUESTION_NOTE_DUE_MS = 60 * 1000;
/** A coordinator that rested is started for its threads' notes only this long after they were due:
 *  a start costs more than a turn, and more notes go in with it. */
export const RESTED_NOTE_DELAY_MS = 8 * 60 * 1000;

/** Whether a user's reaction is an answer whose time has come (react.ts): it starts its agent. One
 *  that is only a remark has no time, and waits for what starts it next. */
export function answersNow(entry: QueuedMessage | undefined, now = Date.now()) {
  return entry?.event?.kind === "reaction" && Number(entry.due) > 0 && entry.due! <= now;
}

/** Whether a line for a coordinator that rested starts one: anything but a note does at once; a
 *  thread's question once it waited RESTED_NOTE_DELAY_MS past its time, with the rest that came; a
 *  note only for knowing (held) never does, and waits for what starts it next. What it asked to be
 *  told (`starts`: its own reminder or watch) does at once: it ended its turn on it. */
export function startsRestedCoordinator(entry: QueuedMessage | undefined, now = Date.now()) {
  if (entry?.event?.kind === "reaction") return answersNow(entry, now);
  if (entry?.starts || (entry?.event?.kind !== "thread" && entry?.event?.kind !== "note")) return true;
  // A screened note: as its screening said; one still to be screened waits for it.
  if (entry.screened === "wake") return true;
  if (entry.screened === "hold" || (entry.held && !entry.screened)) return false;
  return Boolean(entry.due) && now - entry.due! >= RESTED_NOTE_DELAY_MS;
}

/** The riders of an agent's queue whose time came go in as lines of their own; the rest ride on.
 *  A note to be screened is not one of them: it is named in `screen` (settleScreened decides).
 *  Answers how many went in and how many still wait to (a supervisor stays for those). */
export function promoteDueRiders(program: string, uuid: string, now = Date.now()) {
  const dir = path.join(program, ".queue", uuid);
  let promoted = 0;
  let waiting = 0;
  const screen: string[] = [];
  for (const name of queueNames(program, uuid, RIDER_SUFFIX)) {
    const entry = readQueued(path.join(dir, name));
    const due = entry?.due;
    if (!due) continue;
    if (due > now) { waiting += 1; continue; }
    if (entry!.held && !entry!.screened) { waiting += 1; screen.push(name); continue; }
    try {
      fs.renameSync(path.join(dir, name), path.join(dir, `${name.slice(0, -RIDER_SUFFIX.length)}.txt`));
      promoted += 1;
    } catch (error) {
      if ((error as CodedError)?.code !== "ENOENT") throw error;
    }
  }
  return { promoted, waiting, screen };
}

/**
 * What a screening of a coordinator's notes (riders named by `names`) decided: "wake" goes in now
 * as a line, and starts a coordinator that rested; "hold" rides with its next line however long
 * that takes; no verdict (no screening here, or it failed) goes in now as before. Answers how many
 * notes it settled (some may have gone in with a line meanwhile).
 */
export function settleScreened(program: string, uuid: string, names: string[], verdict: string | undefined) {
  const dir = path.join(program, ".queue", uuid);
  let settled = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    let entry;
    try { entry = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
    const screened = verdict === "wake" ? "wake" : verdict === "hold" ? "hold" : "unscreened";
    const { due, ...rest } = entry;
    const next = verdict === "hold" ? { ...rest, screened } : { ...entry, screened };
    writeFileAtomic(file, `${JSON.stringify(next)}\n`);
    if (verdict !== "hold") {
      try { fs.renameSync(file, path.join(dir, `${name.slice(0, -RIDER_SUFFIX.length)}.txt`)); } catch (error) { if ((error as CodedError)?.code !== "ENOENT") throw error; continue; }
    }
    settled += 1;
  }
  return settled;
}

export function queueNames(program: string, uuid: string, suffix: string) {
  try {
    return fs.readdirSync(path.join(program, ".queue", uuid)).filter(name => name.endsWith(suffix)).sort();
  } catch {
    return [];
  }
}

// A queue file: { id, summary, text } as JSON, or (written by an older CLI) the bare line.
export function readQueued(file: string): QueuedMessage | undefined {
  const raw = readFileOr(file, "").trim();
  if (!raw) return undefined;
  try {
    const entry = JSON.parse(raw);
    if (entry && typeof entry.text === "string" && entry.text.trim()) {
      return { id: entry.id, summary: oneLine(entry.summary || entry.text, summaryLimit(entry.event)), text: entry.text.trim(), event: messageEvent(entry.event), ...(Number(entry.tries) > 0 ? { tries: Number(entry.tries) } : {}), ...(Number(entry.due) > 0 ? { due: Number(entry.due) } : {}), ...(entry.held === true ? { held: true } : {}), ...(entry.starts === true ? { starts: true } : {}), ...(entry.atOnce === true ? { atOnce: true } : {}), ...(typeof entry.screened === "string" ? { screened: entry.screened } : {}), ...(typeof entry.stillAsks === "string" ? { stillAsks: entry.stillAsks } : {}), ...(Array.isArray(entry.said) && entry.said.length ? { said: entry.said } : {}) };
    }
  } catch {
    // The bare line.
  }
  const text = raw.replace(/^\[agents\]\s*/, "");
  return { summary: oneLine(text, SUMMARY_LIMIT), text, event: messageEvent() };
}

// What an envelope says of a message: the CLI's own wake unless told otherwise. Only the user's
// own words are verbatim; anything an agent wrote, or the CLI wrote about it, is data.
export function messageEvent(event: MessageEvent = {}): EnvelopeAttributes {
  const from = typeof event.from === "string" && event.from ? event.from : "agents";
  const kind = typeof event.kind === "string" && event.kind ? event.kind : "wake";
  // The CLI's own protocol text (a role and how to work, or its own reminder of them: `own`) is
  // neither the user's nor another agent's. A reminder marked data read as another agent's text, and
  // a coordinator that did not know its role refused it as an injection (2026-12-21).
  const words = from === "user" ? "verbatim" : from === "agents" && (kind === "start" || event.own === true) ? undefined : "data";
  return {
    kind,
    from,
    ...(words ? { words } : {}),
    ...(typeof event.thread === "string" && event.thread ? { thread: event.thread } : {}),
    ...(typeof event.replyTo === "string" && event.replyTo ? { replyTo: event.replyTo } : {}),
    ...(event.own === true && from === "agents" ? { own: true } : {}),
    ...(typeof event.sentFrom === "string" && event.sentFrom ? { sentFrom: event.sentFrom } : {}),
  };
}

// What a line typed into an agent's prompt is: one short row the user can read at a glance, that
// says what came and where the whole of it is, in its envelope (agent-envelope.ts): the agent and
// the app tell it from the user's own typing, and the user's words from another agent's. The
// messages themselves wait in a file under <program>/messages/, each in an envelope of its own.
export const SUMMARY_LIMIT = 80;
// A message in one of the coordinator's threads says it in the line itself, with about 200
// characters of it, so the coordinator need not open a file to know what was said.
export const THREAD_SUMMARY_LIMIT = 280;
export const THREAD_PREVIEW_LIMIT = 200;

/** The user's own words name their line in full up to this many characters (a view draws them as
 *  the user's bubble; the file has them all). */
export const USER_SUMMARY_LIMIT = 2000;

export function summaryLimit(event: MessageEvent | undefined) {
  if (event?.from === "user" && (event?.kind === "message" || event?.kind === "answer")) return USER_SUMMARY_LIMIT;
  return event?.kind === "thread" || event?.kind === "reaction" ? THREAD_SUMMARY_LIMIT : SUMMARY_LIMIT;
}

// One message in a coordinator's thread (Peter, 2026-11-27, "as Claude"): the user's message to a
// worker, or the worker's answer to the user. The coordinator is woken for each; several that come
// while it works go to it as one line at the end of its turn. It reads the whole thread only when
// it needs to.
export function threadEvent(program: string, task: string, by: string, text: string | undefined, sentFrom?: string) {
  const preview = oneLine(text || "", THREAD_PREVIEW_LIMIT);
  const said = preview ? `: "${preview}"` : " (no text)";
  const summary = by === "user" ? `Worker ${task} got a message from the user${said}` : `Worker ${task} answered the user${said}`;
  const whole = `The whole thread: ${shellQuote(sharedCLIPath())} session-log --task ${shellQuote(task)} --program ${shellQuote(program)} --json`;
  return {
    summary,
    // What the user writes in a thread is for that thread: the coordinator is told so that it
    // knows, and acts only when asked or when it changes the project's plan.
    text: by === "user"
      ? `${summary}. It is for that thread; you are told so that you know. ${whole}. Act only when they ask you or it changes the project's plan; otherwise end your turn with only "·".`
      : `${summary}. ${whole}. If it changes nothing for you, end your turn with only "·".`,
    event: { kind: "thread", thread: task, from: by === "user" ? "agents" : `worker:${task}`, ...(sentFrom ? { sentFrom } : {}) },
  };
}

/** A worker wrote to the user in its turn and works on, without posting it (Peter, 2026-12-04: a
 *  result and what he must do sat in a closed fold while it watched a deploy). Its page shows the
 *  text under Working; the coordinator decides whether the user is needed and tells them. */
export function enqueueWorkerWrote(program: string, coordinatorUUID: string, task: string, text: string | undefined) {
  const preview = oneLine(text || "", THREAD_PREVIEW_LIMIT);
  const summary = `Worker ${task} wrote to the user while still working: "${preview}"`;
  const whole = `Its whole turn: ${shellQuote(sharedCLIPath())} session-log --task ${shellQuote(task)} --program ${shellQuote(program)} --json`;
  const body = `${summary}. It is not a post: its page shows it only while the worker works. If it needs the user (an answer, a decision, something they must do), tell them in your own words with agents post; otherwise end your turn with only "·". ${whole}.`;
  return enqueueMessage(program, coordinatorUUID, body, summary, undefined, { event: { kind: "thread", thread: task, from: `worker:${task}` } });
}

// A note for knowing (Peter, 2026-12-08): it starts no turn of its own, but goes in with the
// coordinator's next line, or by itself once due, with whatever else came meanwhile.
export function enqueueThreadEvent(program: string, coordinatorUUID: string, task: string, by: string, text: string | undefined, now = Date.now(), sentFrom?: string) {
  const event = threadEvent(program, task, by, text, sentFrom);
  const stillAsks = by === "user" ? chatQuestion(program) : undefined;
  return enqueueRider(program, coordinatorUUID, `${event.text}${stillAsks ? ` ${settleChatQuestion(stillAsks, "their words there answer it")}` : ""}`, event.summary, undefined, event.event, { due: now + THREAD_NOTE_DUE_MS, held: true, stillAsks: stillAsks?.text });
}

/** What the coordinator still asks the user in the project chat: its open question, or one in the
 *  words of a post (asksInWords), and how it takes that away. */
function chatQuestion(program: string) {
  const entries = liveEntries(readRecord(recordDir(program)));
  const open = openCard(entries);
  if (open?.ask === "question") return { text: oneLine(open.text, 160), settle: 'agents ask --withdraw "<where it is settled>"' };
  const question = asksInWords(entries);
  return question ? { text: oneLine(question, 160), settle: 'agents edit "<that answer of yours without the question, saying where it is settled>" --match "<words from it>"' } : undefined;
}

/** One question stands in one place (Peter, 2026-12-24): what the coordinator does about its own
 *  when a thread asks the same, or the user answered it in one. An edit notifies nobody. */
function settleChatQuestion({ text, settle }: { text: string; settle: string }, when: string) {
  return `You still ask the user in the project chat: "${text}". If ${when}, take your question away: ${settle}.`;
}

/**
 * What a thread did that the user sees, for its coordinator to know (Peter, 2026-12-08: it must
 * know what goes on in every thread to coordinate, but as a rule answers none of it): its question
 * to the user, or its post. A rider, due soon (enqueueRider); `kind` is "question" or "post".
 */
export function threadNote(program: string, task: string, kind: string, text: string | undefined) {
  const preview = oneLine(text || "", THREAD_PREVIEW_LIMIT);
  const said = preview ? `: "${preview}"` : "";
  const summary = kind === "question" ? `Thread ${task} asked the user${said}` : `Thread ${task} posted${said}`;
  const whole = `The whole thread: ${shellQuote(sharedCLIPath())} session-log --task ${shellQuote(task)} --program ${shellQuote(program)} --json`;
  return {
    summary,
    text: `${summary}. For you to know: it is that thread's, and the user answers it there. Step in only when it changes the plan, repeats another thread's work, or another thread or you already have what it asks; otherwise post nothing, and end a turn this note began with only "·". ${whole}.`,
    event: { kind: "thread", thread: task, from: `worker:${task}` },
  };
}

/** What a thread and another agent (a thread, another project) said to each other, for its
 *  coordinator to know (Peter, 2026-12-23): as a post's note, it starts no turn. `said` leads it:
 *  "asked thread b", "answered Shop". */
export function enqueuePeerNote(program: string, coordinatorUUID: string, task: string, said: string, text: string | undefined, now = Date.now()) {
  const summary = `Thread ${task} ${said}: "${oneLine(text || "", THREAD_PREVIEW_LIMIT)}"`;
  const body = `${summary}. For you to know: they settle it between them. Step in only when it changes the plan or you know better; otherwise post nothing, and end a turn this note began with only "·".`;
  return enqueueRider(program, coordinatorUUID, body, summary, undefined, { kind: "thread", thread: task, from: `worker:${task}` }, { due: now + THREAD_NOTE_DUE_MS, held: true });
}

export function enqueueThreadNote(program: string, coordinatorUUID: string, task: string, kind: string, text: string | undefined, now = Date.now()) {
  const note = threadNote(program, task, kind, text);
  const stillAsks = kind === "question" ? chatQuestion(program) : undefined;
  return enqueueRider(program, coordinatorUUID, `${note.text}${stillAsks ? ` ${settleChatQuestion(stillAsks, "the thread asks the same")}` : ""}`, note.summary, undefined, note.event, kind === "question" ? { due: now + QUESTION_NOTE_DUE_MS } : { due: now + THREAD_NOTE_DUE_MS, held: true });
}

/** The summary the threads' digest goes by: one waiting is replaced by a newer one. */
export const THREADS_NOW = "Threads now";

/** The threads' digest for a coordinator whose context lost them (a compaction, a start in its
 *  last session): a rider with its next line. An older one still waiting goes. */
export function enqueueThreadsNow(program: string, coordinatorUUID: string, digest: string | undefined) {
  if (!digest) return undefined;
  const dir = path.join(program, ".queue", coordinatorUUID);
  for (const name of queueNames(program, coordinatorUUID, RIDER_SUFFIX)) {
    if (readQueued(path.join(dir, name))?.summary === THREADS_NOW) fs.rmSync(path.join(dir, name), { force: true });
  }
  return enqueueRider(program, coordinatorUUID, digest, THREADS_NOW, undefined, { kind: "note" }, { lines: true });
}
export const MESSAGE_KEEP_MS = 14 * 24 * 60 * 60 * 1000;

// Several messages too long to name together: what the first says, and how many more there are.
function firstOf(entries: QueuedMessage[]) {
  return `${oneLine(entries[0].summary, SUMMARY_LIMIT - 12)} and ${entries.length - 1} more`;
}

/** A thread's title as the user sees it on Threads, when it has one (task.json `title`). */
export function threadTitle(program: string, task: string) {
  const title = readJSON<TaskMeta>(taskPaths(program, task).meta, {})?.title;
  return typeof title === "string" && title.trim() && !/^(\[agents\]\s*)?ROLE:/i.test(title.trim()) ? oneLine(title, 100) : undefined;
}

/** The CLI's own text to an agent with each thread it names ("Worker <task>", "Thread <task>")
 *  followed the first time by its title (Peter, 2026-12-18: a coordinator told only the task wrote
 *  the thread to the user in words of its own, which the page could not link; by its title it
 *  can). */
export function withThreadTitles(program: string | undefined, text: string) {
  if (!program || !text) return text;
  const named = new Set();
  return String(text).replace(/\b(Worker|Thread|thread) ([A-Za-z0-9][\w.-]*[A-Za-z0-9])(?=[\s:,;)]|\.(?:\s|$)|$)/g, (whole, word, task) => {
    if (named.has(task)) return whole;
    const title = threadTitle(program, task);
    if (!title) return whole;
    named.add(task);
    return `${word} ${task} ("${title}")`;
  });
}

/** Where they were all written, when that is one place: a line of several says it once, and the file
 *  of each. */
function sentFromAll(events: EnvelopeAttributes[]) {
  const places = new Set(events.map((event) => event.sentFrom));
  return places.size === 1 && events[0].sentFrom ? { sentFrom: events[0].sentFrom } : {};
}

export function deliveryLine(program: string, entries: QueuedMessage[], reminder?: string) {
  // What the CLI and agents say, never the user's own words, names a thread with its title too.
  entries = entries.map((entry) => entry.event?.from === "user" || messageEvent(entry.event).words === "verbatim"
    ? entry
    : { ...entry, text: withThreadTitles(program, entry.text), summary: withThreadTitles(program, entry.summary) });
  const dir = path.join(program, "messages");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  // The app knows the line by this name (TerminalAgentsMessageScanner): <stamp>-<4 hex>.md.
  const file = path.join(dir, `${stamp}-${crypto.randomBytes(2).toString("hex")}.md`);
  const events = entries.map(entry => ({ ...messageEvent(entry.event), ...(entry.id ? { id: entry.id } : {}) }));
  const body = [
    ...entries.flatMap((entry, index) => [
      // The user's words it passes on, apart from the agent's and named by where they said them.
      ...(entry.said ?? []).map(({ text, ...where }) => envelopeBlock({ kind: "message", from: "user", words: "verbatim", ...where }, text)),
      envelopeBlock(events[index], entry.text),
    ]),
    ...(reminder ? [envelopeBlock({ kind: "note", from: "agents" }, reminder)] : []),
  ].join("\n\n");
  writeFileAtomic(file, `${body}\n`);
  // What the line carries, for its turn's cause (turn-usage.ts turnCause): each message's kind and
  // sender, a wake's or note's summary ("Worker x is done"), and whether the screener woke the coordinator
  // for a thread's note. No one's words.
  writeFileAtomic(`${file}.json`, `${JSON.stringify({ entries: entries.map((entry, index) => ({
    kind: events[index].kind,
    ...(events[index].from ? { from: events[index].from } : {}),
    ...(events[index].words ? { words: events[index].words } : {}),
    ...(events[index].kind === "wake" || events[index].kind === "note" ? { summary: oneLine(entry.summary || "", 120) } : {}),
    ...(typeof entry.screened === "string" ? { screened: entry.screened } : {}),
  })) })}\n`);
  pruneMessages(dir);
  // A coordinator's start goes in with the user's first words (New Project's goal), and the notes
  // that waited ride after them (ridingEntries): the turn is theirs, and the rest is what the agent
  // reads on the way. The line is the user's, so a page shows their words alone in their bubble.
  const theirs = entries.filter((_, index) => events[index].words === "verbatim");
  if (theirs.length > 0 && events.every((event, index) => event.words === "verbatim" || event.kind === "start" || entries[index].riding)
    && theirs.length < entries.length) {
    const said = theirs.map(entry => entry.summary).join("; ");
    const words = theirs.length === 1 || said.length <= SUMMARY_LIMIT ? said : firstOf(theirs);
    // A start that rides with them leads the line with its ROLE sentence: an agent that has all
    // the user's words in the line may never open the file (agent-envelope.ts `role`).
    const start = entries.find((_, index) => events[index].kind === "start");
    const role = start ? (/^ROLE:\s*worker\b/i.test(start.text) ? "worker" : /^ROLE:\s*coordinator\b/i.test(start.text) ? "coordinator" : undefined) : undefined;
    const lead = role ? `${oneLine(start!.text.split(/\n\s*\n/)[0], 600)} The rest of your start is in the file this line names: read it before you act.` : undefined;
    return envelopeLine(
      { kind: "message", from: "user", words: "verbatim", count: entries.length, ...(role ? { role } : {}), ...sentFromAll(events.filter((event) => event.words === "verbatim")) },
      lead ? `${lead}${USER_WROTE}${words}` : words,
      file,
    );
  }
  const joined = entries.map(entry => entry.summary).join("; ");
  const summary = entries.length === 1 || joined.length <= SUMMARY_LIMIT ? joined : firstOf(entries);
  // One message says what it is; several say how many, and verbatim only when all are the user's.
  const line: EnvelopeAttributes = entries.length === 1
    ? events[0]
    : {
      kind: "messages",
      count: entries.length,
      from: [...new Set(events.map(event => event.from))].length === 1 ? events[0].from : "agents",
      words: events.every(event => event.words === "verbatim") ? "verbatim" : "data",
      ...([...new Set(events.map(event => event.thread))].length === 1 && events[0].thread ? { thread: events[0].thread } : {}),
      ...sentFromAll(events),
    };
  return envelopeLine(line, summary, file);
}

/** How much of what rides with a line (the threads' notes, the threads' digest) goes in whole: past
 *  it, older notes go as their gist, and past RIDING_GIST_LIMIT of those, as a count. */
export const RIDING_TEXT_LIMIT = 6000;
export const RIDING_GIST_LIMIT = 12;

/**
 * What rides with a line (riders and notes, oldest first), kept short however long they waited:
 * the threads' digest and the newest notes whole while they fit RIDING_TEXT_LIMIT, older ones by
 * their summary, the oldest only counted. With the user's own words (`users`) they go after them,
 * under a line saying they are for knowing and the user comes first (Peter, 2026-12-21: the
 * coordinator should know what its threads said; it once got their notes only on a turn of
 * agents', which could be hours off once it no longer had reminders). Each comes back `riding`, so
 * the line stays the user's (deliveryLine).
 */
export function ridingEntries(entries: QueuedMessage[], { users = false } = {}): QueuedMessage[] {
  const kept = entries.filter((entry) => entry && typeof entry.text === "string" && entry.text.trim());
  if (kept.length === 0) return [];
  let room = RIDING_TEXT_LIMIT;
  let gists = 0;
  let counted = 0;
  const shaped = new Array<QueuedMessage | undefined>(kept.length);
  // The digest first (it says where each thread stands now), then the newest notes.
  const order = kept.map((_, index) => index).sort((a, b) => Number(kept[b].summary === THREADS_NOW) - Number(kept[a].summary === THREADS_NOW) || b - a);
  for (const index of order) {
    const entry = kept[index];
    if (entry.text.length <= room) {
      room -= entry.text.length;
      shaped[index] = entry;
    } else if (gists < RIDING_GIST_LIMIT) {
      gists += 1;
      shaped[index] = { ...entry, text: `${oneLine(entry.summary || entry.text, THREAD_SUMMARY_LIMIT)} (cut to its gist: the thread's page has it whole)` };
    } else {
      counted += 1;
    }
  }
  const riding = shaped.filter(Boolean).map((entry) => ({ ...entry!, riding: true }));
  const lead = [
    users ? "Notes from your threads that waited since your last turn, for knowing only. Answer the user's message above first; act on a note only where it bears on what they asked or cannot wait." : "",
    counted > 0 ? `${counted} older note${counted === 1 ? " is" : "s are"} left out; \`agents status --overview\` says where each thread stands.` : "",
  ].filter(Boolean).join(" ");
  if (!lead) return riding;
  return [{ summary: users ? "Notes from your threads" : "Older notes left out", text: lead, event: messageEvent({ kind: "note", from: "agents" }), riding: true }, ...riding];
}

/** A line in an agent's queue by its file's name, as it was read. */
export interface WaitingLine { name: string; entry?: QueuedMessage }

// The lines that go in now: when the user's own words wait among lines from agents (a coordinator
// started on their message, with the threads' notes of its rest), theirs alone, with a start that
// goes with them, so the turn is the user's and answers them; the rest go in when it ends.
export function usersTurn(items: WaitingLine[]) {
  const theirs = (item: WaitingLine) => item.entry?.event?.from === "user";
  if (!items.some(theirs)) return items.map(item => item.name);
  return items.filter(item => theirs(item) || item.entry?.event?.kind === "start").map(item => item.name);
}

export function pruneMessages(dir: string) {
  const cutoff = Date.now() - MESSAGE_KEEP_MS;
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
    }
  } catch {
    // Nothing to prune.
  }
}

// What every delivery to a coordinator ends with, so the role outlasts a long or compacted
// conversation; while the program's MEMORY.md is over its cap, the reminder to shorten it.
export function coordinatorReminder(program: string) {
  const protocol = protocolFile();
  const memory = memoryReminder(program);
  return `(Reminder: you coordinate. Delegate new work to workers, write to the user in plain sentences that lead with the outcome, short but never clipped, a short paragraph per thing with blank lines between and your question last, name each thread by its whole title (the page links it) instead of retelling its details, give a status of several threads as lists (done, in progress, waiting on you) from \`agents status --overview\`, and leave solutions to the workers. The user sees only what you post, never your turn's text: a turn that tells them something posts it with \`agents post\`; a turn that tells them nothing (a wake that needs nothing from them) ends with only "·" as its text (a quiet end: nothing of it shows, nobody is notified), never both, and never a line saying that you stay quiet. A turn that acts (starts a thread, takes over a handover, holds something back) is never quiet: it posts one line at once. ${languageReminder(program)}${protocol ? ` Protocol: ${protocol}` : ""})${memory ? ` ${memory}` : ""}`;
}

// The project's language as every reminder says it; while the project has none, how to set it.
export function languageReminder(program: string) {
  const language = programLanguage(program);
  return language
    ? `Write to the user in ${language}.`
    : `Write to the user in the language they write to you in, and set it once with \`${shellQuote(sharedCLIPath())} language <name>\`.`;
}

// A coordinator's MEMORY.md is read whole by every coordinator that takes over: it stays short.
export const MEMORY_CAP_BYTES = 8192;

export function memoryBytes(program: string | undefined) {
  if (!program) return undefined;
  try {
    return fs.statSync(path.join(program, "MEMORY.md")).size;
  } catch {
    return undefined;
  }
}

export function memoryReminder(program: string) {
  const bytes = memoryBytes(program);
  if (!(bytes! > MEMORY_CAP_BYTES)) return undefined;
  return `MEMORY.md is ${Math.ceil(bytes! / 1024)} KB; bring it under 8 KB: keep current state here, move each lasting subject into a file of its own (agents memory add) or the repository's document where it belongs, and drop what is done. Never move a fact into a task's report.md: a report is a snapshot that goes stale.`;
}

// What every delivery to a worker ends with: a message from its coordinator is work to report
// on, also after an earlier done, since the coordinator does not read the worker's pane.
export function workerReminder(record: PaneRecord) {
  const language = programLanguage(record.program);
  return `(Reminder: you are worker ${record.task}.${language ? ` Write to the user in ${language}.` : ""} Your coordinator does not read your pane: when you have finished what this asks, report with ${shellQuote(sharedCLIPath())} report "<one-line status>" --done (or --blocked; a question for the user is agents ask --user), or the agents MCP report tool, also after an earlier done.)`;
}

export function deliveryReminder(record: PaneRecord) {
  if (record.role === "coordinator") return coordinatorReminder(record.program);
  if (record.role === "worker" && record.task) return workerReminder(record);
  return undefined;
}

export function whenText(ms: number) {
  const date = new Date(ms);
  return date.toDateString() === new Date().toDateString() ? clockText(ms) : `${date.toISOString().slice(0, 10)} ${clockText(ms)}`;
}

// A line that wakes a coordinator stands on its own: what happened, to which task, and where the
// details are, so it needs no lookup to act on.
export function wakeLine(program: string, task: string, event: string, detail: string | undefined, parentUUID: string | undefined, context: { cut?: boolean; questionId?: string } = {}) {
  const files = taskPaths(program, task);
  switch (event) {
  // Its report line whole (one short line); one the worker wrote longer goes on in its report,
  // and the wake says so: nothing a coordinator must act on is cut away unseen.
  case "done":
    return `Worker ${task} is done: ${oneLine(detail)}${context.cut ? " (it goes on in its report: read it all)" : ""} Report: ${files.report}`;
  case "blocked":
    return `Worker ${task} is blocked: ${oneLine(detail)}${context.cut ? " (it goes on in its report: read it all)" : ""} Report: ${files.report}`;
  // The question whole, as the worker wrote it.
  case "ask-coordinator":
    return `Worker ${task} asks you: ${String(detail || "").trim()}\n\nAnswer with: ${parentUUID ? shellQuote(sharedCLIPath()) : appControlCommandText()} send "<answer>" --to ${task}${context.questionId ? ` --reply-to ${context.questionId}` : ""}`;
  default:
    return `Worker ${task}: ${detail}`;
  }
}

/** What a done wake says when the user's or the coordinator's words still wait for the thread: its
 *  done came before them. A coordinator told the user "both now treat prices as whole öre" while
 *  that very decision lay in the thread's queue (3 of 5 runs of usage case 7, 2026-12-27). */
export function stillWaitsLine(program: string, uuid: string | undefined) {
  if (!uuid) return undefined;
  const words = queueNames(program, uuid, ".txt").flatMap((name) => {
    const entry = readQueued(path.join(program, ".queue", uuid, name));
    if (entry?.event?.from === "user") return [`the user's "${oneLine(entry.summary, 200)}"`];
    return entry?.event?.from === "coordinator" ? [`your "${oneLine(entry.text.replace(/^From your coordinator:\s*/, ""), 200)}"`] : [];
  });
  if (!words.length) return undefined;
  return `Not finished yet: ${words.join(" and ")} came after it began this work and goes in only now, so this done does not cover it. Do not tell the user it is done, and do not resolve it, until you have heard from it again.`;
}

// The few words a wake line shows in the coordinator's prompt.
export function wakeSummary(task: string, event: string) {
  switch (event) {
  case "done": return `Worker ${task} is done`;
  case "blocked": return `Worker ${task} is blocked`;
  case "ask-coordinator": return `Worker ${task} asks you`;
  case "not-taken": return `Worker ${task} has not taken a message`;
  case "stalled": return `Worker ${task} has gone quiet`;
  default: return `Worker ${task}`;
  }
}

// A thread asks on its page: a card the user answers there (Needs you lists it).
export function waitsLine(task: string, choice: string | undefined) {
  return `Worker ${task} waits for a permission or a choice${choice ? `: "${choice}"` : ""}. It is a card on the thread's page, where the user answers it; Needs you lists it. Tell the user only if they may not know; do not answer it yourself unless the user told you to.`;
}

// The worker's own last report that handed its task back: done, blocked or a question.
export function lastSettledReport(report: ThreadReport | undefined) {
  const own = (report?.history || []).filter(entry => !entry.by && SETTLED_REPORTS.has(entry.state as string));
  return own[own.length - 1];
}

// Who set a worker's latest work going. "user" when, since the worker last handed its task back
// (done, blocked or a question), only the user did, typing into its pane in the app. "coordinator"
// otherwise: a line was typed in for it (from its coordinator, or its own watch or reminder),
// nobody did, or it still works on its first brief. The app sees only what is typed into it, so
// typing on iOS or in a tmux client of one's own wakes the coordinator as before.
export async function turnDriver(program: string, record: PaneRecord, report: ThreadReport | undefined) {
  const since = Date.parse(lastSettledReport(report)?.at || "") || 0;
  // The user's words from a thread's reply field, the last thing that went in: theirs.
  const delivered = deliveredAt(program, record.uuid);
  if (delivered > since && userDeliveredAt(program, record.uuid) === delivered) return "user";
  if (!since || delivered > since) return "coordinator";
  const input = await appInputState(record.paneID);
  const typed = typeof input?.secondsSinceInput === "number" ? Date.now() - input.secondsSinceInput * 1000 : 0;
  return typed > since ? "user" : "coordinator";
}
