// An agent edits one of its own earlier posts (Projects and Threads, "Editing an answer"): the
// coordinator or a thread corrects what the user read, in place, as in Claude's project threads.
// The edit is an `edit` entry in the record that holds the post (record.ts, shownPosts): the page
// shows the new text where the post was, with "edited" after its time. The post itself stays as
// it was written.
//
// A thread's question to the user (agents ask --user) is edited the same way while the user has not
// answered it: the page and Needs you show the new question where the old one was (Peter's work
// Mac, 2026-12-19: a thread matched the start of its open question and was told none of its posts
// held it). An answered question is what the user answered, and stays as it was.
//
// An edit never notifies the user. A thread's edit wakes its coordinator with one short line, as
// any message in its threads does; the coordinator's own edit wakes nobody.

import fs from "node:fs";
import path from "node:path";
import { requestID } from "./app-socket.js";
import { enqueueMessage, THREAD_PREVIEW_LIMIT } from "./messages.js";
import { fail } from "./output.js";
import { ownCoordinationRecord } from "./program.js";
import { ownRecordDir } from "./own-record.js";
import { oneLine } from "./processes.js";
import { appendEntry, readRecord, shownCards, shownPosts, type RecordEntry } from "./record.js";
import { readQuestion, writeQuestion } from "./questions.js";
import { ensureSupervisor, writeOwnReport } from "./supervisor-control.js";
import { shellQuote } from "./launch.js";
import { getSharedCLIPath as sharedCLIPath } from "../paths.js";
import type { CommandOf, PaneRecord } from "./types.js";

export const EDIT_TEXT_LIMIT = 64 * 1024;

/** A text as edits compare it: as the user reads it, without Markdown's marks (`code`, **bold**,
 *  _emphasis_, ~~struck~~), and whitespace runs as one space. An agent quotes what it sees, not
 *  the backticks it wrote (Peter's work Mac, 2026-12-08: "None of your 11 posts holds" a line that
 *  was there with a path in backticks). */
export function answerKey(text: unknown) {
  return String(text || "").replace(/[`*_~]+/g, "").replace(/\s+/g, " ").trim();
}

/** A post as an edit finds it. */
export interface AgentAnswer { post: string; at: string; text: string }
/** A question to the user as an edit finds it: `post` is its card's entry, `card` its question's id. */
export interface AgentQuestion extends AgentAnswer { card: string; open: boolean; question: boolean }
/** The post or question an edit names (pickAnswer), or why it names none. */
type PickedAnswer =
  | { error: string; answer?: undefined; number?: undefined; question?: undefined }
  | { answer: AgentAnswer; number: number; question?: undefined; error?: undefined }
  | { answer: AgentQuestion; question: true; number?: undefined; error?: undefined };

/** The posts an agent wrote to the user in its record, oldest first, as the user reads them now
 *  (an edited one with its new text). */
export function agentAnswers(dir: string): AgentAnswer[] {
  return shownPosts(readRecord(dir)).map((post) => ({ post: post.id, at: post.at, text: post.text }));
}

/** The agent's questions to the user in its record, oldest first, as the user reads them now:
 *  `open` while the user has not answered it (nor a newer question taken its place). */
export function agentQuestions(dir: string): AgentQuestion[] {
  return shownCards(readRecord(dir))
    .filter((card) => card.ask === "question" && !card.terminal)
    .map((card) => ({ post: card.id, card: card.card, at: card.at, text: card.text, open: card.open, question: true }));
}

/** How the agent's posts and open question start, for an edit that named none of them. */
function startsOf(answers: AgentAnswer[], questions: AgentQuestion[]) {
  const posts = answers.slice(-5).map((answer) => `${answers.indexOf(answer) + 1} "${oneLine(answerKey(answer.text), 60)}"`);
  const open = questions.find((question) => question.open);
  return [
    posts.length ? `Your ${answers.length > posts.length ? "latest posts" : "posts"} start: ${posts.join(", ")}.` : "",
    open ? `Your open question starts: "${oneLine(answerKey(open.text), 60)}".` : "",
  ].filter(Boolean).join(" ");
}

/** Which post an edit is for: the latest that holds `match` (any case, any spacing), else the
 *  `turn`th (1 the first, -1 the latest), else the latest. `match` also finds the agent's open
 *  question to the user (`questions`, agentQuestions), the newer of the two when both hold it. */
export function pickAnswer(answers: AgentAnswer[], { match, turn }: { match?: unknown; turn?: unknown } = {}, questions: AgentQuestion[] = []): PickedAnswer {
  if (match !== undefined && match !== true) {
    const wanted = answerKey(match).toLowerCase();
    if (!wanted) return { error: "--match needs words from the post or question." };
    const holds = (item: AgentAnswer) => answerKey(item.text).toLowerCase().includes(wanted);
    const post = answers.findLastIndex(holds);
    const question = questions.findLast((item) => item.open && holds(item));
    if (question && (post < 0 || String(question.at) >= String(answers[post].at))) return { answer: question, question: true };
    if (post >= 0) return { answer: answers[post], number: post + 1 };
    if (questions.some(holds)) {
      return { error: `"${oneLine(String(match), 80)}" is in a question of yours the user has answered, or that a newer question replaced: it stays as it was asked. Say what changed in a new post (agents post), or ask again (agents ask --user).` };
    }
    const starts = startsOf(answers, questions);
    const what = questions.some((item) => item.open) ? `None of your ${answers.length} posts, nor your open question,` : `None of your ${answers.length} posts`;
    return { error: `${what} holds "${oneLine(String(match), 80)}".${starts ? ` ${starts} Match words from one of them, as the user reads it.` : ""}` };
  }
  if (answers.length === 0) {
    return { error: questions.some((item) => item.open) ? "You have posted nothing to the user yet; to edit your open question, give --match with words from it." : "You have posted nothing to the user to edit yet." };
  }
  if (turn !== undefined && turn !== true) {
    const value = String(turn).trim().toLowerCase();
    const number = value === "last" ? -1 : Number(value);
    if (!Number.isInteger(number) || number === 0) return { error: "--turn is a number: 1 for your first post, -1 (or last) for your latest, -2 the one before." };
    const index = number > 0 ? number - 1 : answers.length + number;
    if (index < 0 || index >= answers.length) return { error: `You have ${answers.length} posts; --turn ${turn} names none of them.` };
    return { answer: answers[index], number: index + 1 };
  }
  return { answer: answers[answers.length - 1], number: answers.length };
}

/** The line that wakes a coordinator when one of its threads edits an answer (`number` its post's;
 *  none for its open question). */
export function threadEditEvent(program: string, task: string, number: number | undefined, text: string) {
  const preview = oneLine(text || "", THREAD_PREVIEW_LIMIT);
  const summary = `Worker ${task} edited ${number === undefined ? "its open question" : `its post ${number}`} to the user: "${preview}"`;
  return {
    summary,
    text: `${summary}. The user sees the new text where the old one was, marked edited; nobody was notified. The whole thread: ${shellQuote(sharedCLIPath())} session-log --task ${shellQuote(task)} --program ${shellQuote(program)} --json. If it changes nothing for you, end your turn with ${shellQuote(sharedCLIPath())} quiet.`,
    event: { kind: "thread", thread: task, from: `worker:${task}` },
  };
}

interface AnswerEdit {
  program: string;
  dir: string;
  record: PaneRecord;
  answers: AgentAnswer[];
  questions?: AgentQuestion[];
  text: string;
  match?: unknown;
  turn?: unknown;
  at?: Date;
}

/**
 * Records an edit of one of the agent's posts, or of its open question. `dir` is the record that
 * holds them, `record` the pane's coordination record, `answers` its posts (agentAnswers),
 * `questions` its questions (agentQuestions). A thread's edit wakes its coordinator.
 */
export function editAnswer({ program, dir, record, answers, questions = [], text, match, turn, at = new Date() }: AnswerEdit) {
  const picked = pickAnswer(answers, { match, turn }, questions);
  if (picked.error !== undefined) return { error: picked.error };
  const { answer, number, question } = picked;
  // The edit names the entry it changes: a post's, or the question's card.
  const edit = appendEntry(dir, { kind: "edit", post: answer.post, text }, at);
  // The question's own file says it too: Needs you, agents status and the thread's row read it.
  const asked = question && record.program ? readQuestion(record.program, answer.card) : undefined;
  if (asked?.state === "open") writeQuestion(record.program, { ...asked, text: oneLine(text), editedAt: edit.at });
  const done = { edit, original: answer.text, number, ...(question ? { question: answer.card } : {}) };
  if (record.role === "coordinator" || !record.parent) return { ...done, woke: false };
  const event = threadEditEvent(program, record.task, number, text);
  enqueueMessage(program, record.parent, event.text, event.summary, undefined, { event: event.event });
  return { ...done, woke: true };
}

function editText(command: CommandOf<"agent-edit">) {
  const params = command.params;
  if (params.file !== undefined) {
    try { return fs.readFileSync(path.resolve(String(params.file)), "utf8"); } catch { fail(2, "fileUnavailable", `Could not read ${params.file}.`); }
  }
  return command.text;
}

export async function runAgentEdit(command: CommandOf<"agent-edit">) {
  const params = command.params;
  const record = ownCoordinationRecord(params, "agents edit");
  const dir = ownRecordDir(record);
  if (!dir) fail(2, "notThread", "Only a project's coordinator or one of its threads edits its posts.");
  const program = record.role === "coordinator" ? dir : record.program;
  const text = String(editText(command) || "").replace(/\r\n?/g, "\n").trim();
  if (!text) fail(64, "usage", "agents edit needs the post's new text: agents edit \"<new text>\" [--match \"<words from the post or open question>\" | --turn <n>], or --file <file>.");
  if (Buffer.byteLength(text) > EDIT_TEXT_LIMIT) fail(64, "usage", `The new text is over ${EDIT_TEXT_LIMIT / 1024} KB.`);
  const answers = agentAnswers(dir);
  const done = editAnswer({ program, dir, record, answers, questions: agentQuestions(dir), text, match: params.match, turn: params.turn });
  if (done.error !== undefined) fail(2, "noAnswer", done.error);
  // The thread's row says its open question in its report's line.
  if (done.question && record.reportState === "ask-user") writeOwnReport(record, "ask-user", oneLine(text));
  if (done.woke) ensureSupervisor(program);
  return {
    id: requestID("cli"),
    ok: true,
    result: {
      program,
      ...(record.task ? { task: record.task } : {}),
      edited: done.question
        ? { question: done.question, was: oneLine(done.original, 120), at: done.edit.at }
        : { post: (done.edit as Extract<RecordEntry, { kind: "edit" }>).post, number: done.number, of: answers.length, was: oneLine(done.original, 120), at: done.edit.at },
      next: done.question
        ? "The user sees the new question where the old one was, marked edited; nobody is notified. It still waits on their answer."
        : "The user sees the new text where that post was, marked edited; nobody is notified. A new result or question still goes in a new post, so the user sees it at the bottom.",
    },
  };
}
