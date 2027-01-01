import { appendEntry, liveEntries, readRecord, recordDir, shownCards } from "./record.js";
import { attachedFiles } from "./post.js";
import type { Asked } from "../asked.js";
// Questions a worker asks and their answers.

import fs from "node:fs";
import path from "node:path";
import { newMessageID, writeMessageRecord } from "./delivery.js";
import { enqueueMessage, enqueueThreadNote, wakeLine, wakeSummary } from "./messages.js";
import { ensurePaneUUID, readJSON, writeFileAtomic } from "./program.js";
import { setWorkerReportState } from "./report.js";
import { processAlive } from "./supervisor-control.js";
import { COORDINATOR_ADDRESS } from "./home.js";
import type { SentFrom } from "./sent-from.js";
import type { PaneRecord, Question, QuestionAnswer } from "./types.js";

// Questions. A worker's question for its coordinator (`agents ask`) keeps a record under the id of
// the line that asks it, so an answer is threaded to it: `agents send --reply-to <id>`, or by
// itself when the worker has one open question for the sender. A question for the user (`agent
// ask --user`) has `to: "user"`: it wakes nobody, and closes with the user's next prompt in the
// worker's pane or view (the supervisor sees it), or a coordinator's answer. States:
//   open      asked, not answered yet
//   answered  an answer went to the worker: to its waiting `agents ask`, queued or steered, or the
//             user prompted it (`answer.via` "user")
//   closed    the worker reported done or its thread was resolved before an answer came; a
//             question for the coordinator also closes with the worker's pane. One for the user
//             outlasts the pane: reopening the thread shows it again.
// A blocking `agents ask` leaves <id>.wait beside the record while it waits. The answering send
// claims it by renaming it, and the ask gives up by renaming it too, so only one of them wins: an
// answer either reaches the waiting ask or goes the usual way, never both and never neither.
export function questionsDirectory(program: string) {
  return path.join(program, ".run", "questions");
}

export function questionFile(program: string, id: string) {
  return path.join(questionsDirectory(program), `${id}.json`);
}

export function readQuestion(program: string, id: string) {
  return readJSON<Question | undefined>(questionFile(program, id), undefined);
}

export function writeQuestion(program: string, question: Question) {
  fs.mkdirSync(questionsDirectory(program), { recursive: true });
  writeFileAtomic(questionFile(program, question.id), `${JSON.stringify(question, null, 2)}\n`);
  return question;
}

// A worker's questions, oldest first.
export function questionsOf(program: string, workerUUID: string) {
  let names: string[] = [];
  try {
    names = fs.readdirSync(questionsDirectory(program)).filter(name => name.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .map(name => readJSON<Question | undefined>(path.join(questionsDirectory(program), name), undefined))
    .filter((question): question is Question => Boolean(question && question.from === workerUUID))
    .sort((a, b) => String(a.askedAt).localeCompare(String(b.askedAt)));
}

// The worker's open questions that a sender answers without naming one: asked of it, or of the
// coordinator it took over from. A question for the user is answered by a coordinator only with
// --reply-to: a message on something else must not take it off the user's list.
export function openQuestionsFor(program: string, target: Pick<PaneRecord, "uuid" | "parent">, own: Pick<PaneRecord, "uuid">) {
  return questionsOf(program, target.uuid)
    .filter(question => question.state === "open" && !isUserQuestion(question) && (question.to === own.uuid || target.parent === own.uuid));
}

// Asks the worker's coordinator: the report says so, the question gets its record, and the
// coordinator gets the wake line, whose id is the question's.
// A worker's question to its coordinator, kept and delivered whole: line breaks and all, however
// long (it reached the coordinator, its status and its question file cut at 300 characters, Peter's
// work Mac, 2026-12-10).
export function recordQuestion(program: string, record: PaneRecord, text: string, blocking: boolean) {
  const id = newMessageID();
  const askedAt = new Date().toISOString();
  const question = String(text || "").trim();
  record.uuid = ensurePaneUUID(record);
  writeQuestion(program, { id, task: record.task, from: record.uuid, to: record.parent, text: question, askedAt, blocking, state: "open" });
  enqueueMessage(program, record.parent, wakeLine(program, record.task, "ask-coordinator", question, record.parent, { questionId: id }), wakeSummary(record.task, "ask-coordinator"), id, { lines: true, event: { kind: "question", from: `worker:${record.task}`, thread: record.task } });
  writeMessageRecord(program, { id, program, target: record.parent, task: undefined, from: record.uuid, mode: "queue", question: true, createdAt: askedAt }, "queued", "the question, for the coordinator's prompt");
  return id;
}

// A question for the user: the worker's report says `ask-user` (writeOwnReport), and the record
// keeps the question until they answer. Nobody is woken: the app shows it to the user.
export interface AskedOfUser {
  questions?: Asked[]; background?: string; final?: boolean;
  /** Asked with the agent's own question tool, which waits for the answer in this run (acp-host.ts). */
  native?: { run: string };
}

const askedFields = ({ questions, background, final, native }: AskedOfUser) => ({ ...(native ? { native: true as const, run: native.run } : {}), ...(questions ? { questions } : {}), ...(background ? { background } : {}), ...(final ? { final: true as const } : {}) });

/** A coordinator's question to the user. It lives in the project's record alone: no row of a
 *  worker waits on it, and the page's answer closes its card (record-send.ts). */
export function recordCoordinatorQuestion(program: string, text: string, attach: unknown = undefined, asked: AskedOfUser = {}) {
  const dir = recordDir(program);
  const attached = attach !== undefined ? attachedFiles(dir, attach) : {};
  closeCoordinatorQuestion(program, REPLACED);
  const id = newMessageID();
  appendEntry(dir, { kind: "card", card: id, ask: "question", text: text.trim(), ...askedFields(asked), ...attached });
  return id;
}

/** Closes what the coordinator asks the user; whether anything was open. */
export function closeCoordinatorQuestion(program: string, closed: string) {
  const dir = recordDir(program);
  const open = shownCards(liveEntries(readRecord(dir))).filter((card) => card.open && card.ask === "question" && !card.terminal);
  for (const card of open) appendEntry(dir, { kind: "answer", card: card.card, choice: "closed", closed });
  return open.length > 0;
}

/** Why a question closed, as its page says it. */
export const REPLACED = "Replaced by a newer question";

export function recordUserQuestion(program: string, record: PaneRecord, line: string, text = line, attach: unknown = undefined, asked: AskedOfUser = {}) {
  // Files it carries, shown under it as a post's are; a file that cannot go fails the question
  // before anything of it is written, so the agent never says "attached" over nothing.
  const attached = record.task && attach !== undefined ? attachedFiles(recordDir(program, record.task), attach) : {};
  const id = newMessageID();
  record.uuid = ensurePaneUUID(record);
  // A thread's new question takes the place of its open one: an agent asks again (the same or a
  // newer question, the answer having reached it meanwhile), and Needs you kept the old one open
  // long after it was answered (Peter's real use, 2026-12-05). The old one stays on the page where
  // it was asked.
  if (record.task) closeUserQuestions(program, record.task, REPLACED);
  writeQuestion(program, { id, task: record.task, from: record.uuid, to: "user", text: line, askedAt: new Date().toISOString(), blocking: false, state: "open" });
  // The thread's record: the one orange card (threads rework, step 2).
  if (record.task) appendEntry(recordDir(program, record.task), { kind: "card", card: id, ask: "question", text: String(text || line).trim(), ...askedFields(asked), ...attached });
  // Its coordinator knows of it (Peter, 2026-12-08), without a turn for it unless it waits: it
  // may have the answer, or another thread may.
  if (record.task) enqueueThreadNote(program, record.parent || COORDINATOR_ADDRESS, record.task, "question", String(text || line).trim());
  return id;
}

export function isUserQuestion(question: Question | undefined) {
  return question?.to === "user";
}

// A thread's open questions for the user, from whichever pane asked them: closed when its worker
// reports on past them, or the thread is resolved.
export function closeUserQuestions(program: string, task: string, reason: string) {
  if (!task) return false;
  let closed = false;
  for (const question of (questionsByTask(program).get(task) || []).filter(item => item.state === "open" && isUserQuestion(item))) {
    writeQuestion(program, { ...question, state: "closed", closedAt: new Date().toISOString(), closedReason: reason });
    appendEntry(recordDir(program, task), { kind: "answer", card: question.id, choice: "closed", closed: reason });
    closed = true;
  }
  return closed;
}

// `keepUser`: a pane that closes leaves the user's questions open; the thread still waits on them.
export function closeOpenQuestions(program: string, workerUUID: string, reason: string, { keepUser = false } = {}) {
  if (!workerUUID) return;
  const closes = (item: Question) => item.state === "open" && !(keepUser && isUserQuestion(item));
  for (const question of questionsOf(program, workerUUID).filter(closes)) {
    writeQuestion(program, { ...question, state: "closed", closedAt: new Date().toISOString(), closedReason: reason });
  }
}

// Every question of a program, read once for a listing: by task, oldest first.
export function questionsByTask(program: string): Map<string, Question[]> {
  let names: string[] = [];
  try {
    names = fs.readdirSync(questionsDirectory(program)).filter(name => name.endsWith(".json"));
  } catch {
    return new Map();
  }
  const byTask = new Map<string, Question[]>();
  for (const question of names.map(name => readJSON<Question | undefined>(path.join(questionsDirectory(program), name), undefined))) {
    if (!question?.task) continue;
    byTask.set(question.task, [...(byTask.get(question.task) || []), question]);
  }
  for (const list of byTask.values()) list.sort((a, b) => String(a.askedAt).localeCompare(String(b.askedAt)));
  return byTask;
}

// The report states a worker leaves when its last question is answered: the question it asked, or
// (a pane that closed while it waited) `closed`.
const ANSWERABLE_REPORTS = new Set(["ask-coordinator", "ask-user", "closed"]);

// An answer went to the worker: its row stops showing the question once none is open.
export function answerQuestion(program: string, question: Question, target: PaneRecord, answer: QuestionAnswer) {
  writeQuestion(program, { ...question, state: "answered", answer: { ...answer, at: new Date().toISOString() } });
  const open = questionsOf(program, target.uuid).some(item => item.state === "open");
  if (ANSWERABLE_REPORTS.has(target.reportState) && !open) {
    setWorkerReportState(program, target, "progress", "The coordinator answered.", "coordinator");
  }
}

// The user prompted the worker (in its pane or its view) at `userAt`: each question for them asked
// before that is answered, and once none is open the worker's report says progress again. The
// questions answered; none when there was nothing to answer.
// By task, not pane: a thread reopened in a new pane answers what was asked in its old one.
// `sent`: what else a page's answer carried (its own id, by which one sent again is known, and the
// files with it). `recorded`: the answer came as an entry of its own, from the computer that keeps
// the project (docs/runner.md).
export function answerUserQuestions(program: string, record: Pick<PaneRecord, "task"> & Partial<PaneRecord>, userAt: number, text?: string, { recorded = false, ...sent }: { recorded?: boolean; cid?: string; pressed?: true; steer?: boolean; files?: string[]; sentFrom?: SentFrom } = {}) {
  if (!record?.task || !userAt) return [];
  const at = new Date().toISOString();
  const answered = (questionsByTask(program).get(record.task) || [])
    .filter(question => question.state === "open" && isUserQuestion(question) && (Date.parse(question.askedAt) || 0) < userAt);
  for (const question of answered) {
    writeQuestion(program, { ...question, state: "answered", answer: { via: "user", from: "user", at } });
    if (!recorded) appendEntry(recordDir(program, record.task), { kind: "answer", card: question.id, ...(text ? { text } : {}), ...sent });
  }
  if (answered.length === 0) return [];
  const open = (questionsByTask(program).get(record.task) || []).some(item => item.state === "open");
  if (ANSWERABLE_REPORTS.has(record.reportState as string) && !open) {
    setWorkerReportState(program, record as PaneRecord, "progress", "The user answered.", "user");
    record.reportState = "progress";
  }
  return answered;
}

export function questionView(question: Question | undefined) {
  if (!question) return undefined;
  return {
    id: question.id,
    text: question.text,
    state: question.state,
    askedAt: question.askedAt,
    answeredAt: question.answer?.at,
    to: isUserQuestion(question) ? "user" : undefined,
    answer: question.answer ? { messageId: question.answer.messageId, via: question.answer.via } : undefined,
    closedReason: question.closedReason,
  };
}

export function waitFile(program: string, id: string) {
  return path.join(questionsDirectory(program), `${id}.wait`);
}

// For an answering send: true when it took the claim of a blocking ask that still waits.
export function claimWaitingAsk(program: string, id: string) {
  const file = waitFile(program, id);
  const taken = `${file}.taken`;
  try {
    fs.renameSync(file, taken);
  } catch {
    return false;
  }
  const wait = readJSON<{ pid?: number; until?: number }>(taken, {});
  fs.rmSync(taken, { force: true });
  return processAlive(wait.pid as number) && Number(wait.until) > Date.now();
}
