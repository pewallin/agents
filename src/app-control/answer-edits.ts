// @ts-nocheck
// An agent edits one of its own earlier posts (Projects and Threads, "Editing an answer"): the
// coordinator or a thread corrects what the user read, in place, as in Claude's project threads.
// The edit is an `edit` entry in the record that holds the post (record.ts, shownPosts): the page
// shows the new text where the post was, with "edited" after its time. The post itself stays as
// it was written.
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
import { appendEntry, readRecord, shownPosts } from "./record.js";
import { ensureSupervisor } from "./supervisor-control.js";
import { shellQuote } from "./launch.js";
import { getSharedCLIPath as sharedCLIPath } from "../paths.js";

export const EDIT_TEXT_LIMIT = 64 * 1024;

/** A text as edits compare it: as the user reads it, without Markdown's marks (`code`, **bold**,
 *  _emphasis_, ~~struck~~), and whitespace runs as one space. An agent quotes what it sees, not
 *  the backticks it wrote (Peter's work Mac, 2026-12-08: "None of your 11 posts holds" a line that
 *  was there with a path in backticks). */
export function answerKey(text) {
  return String(text || "").replace(/[`*_~]+/g, "").replace(/\s+/g, " ").trim();
}

/** The posts an agent wrote to the user in its record, oldest first, as the user reads them now
 *  (an edited one with its new text). */
export function agentAnswers(dir) {
  return shownPosts(readRecord(dir)).map((post) => ({ post: post.id, at: post.at, text: post.text }));
}

/** Which post an edit is for: the latest that holds `match` (any case, any spacing), else the
 *  `turn`th (1 the first, -1 the latest), else the latest. */
export function pickAnswer(answers, { match, turn } = {}) {
  if (answers.length === 0) return { error: "You have posted nothing to the user to edit yet." };
  if (match !== undefined && match !== true) {
    const wanted = answerKey(match).toLowerCase();
    if (!wanted) return { error: "--match needs words from the answer." };
    for (let index = answers.length - 1; index >= 0; index -= 1) {
      if (answerKey(answers[index].text).toLowerCase().includes(wanted)) return { answer: answers[index], number: index + 1 };
    }
    return { error: `None of your ${answers.length} posts holds "${oneLine(String(match), 80)}".` };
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

/** The line that wakes a coordinator when one of its threads edits an answer. */
export function threadEditEvent(program, task, number, text) {
  const preview = oneLine(text || "", THREAD_PREVIEW_LIMIT);
  const summary = `Worker ${task} edited its post ${number} to the user: "${preview}"`;
  return {
    summary,
    text: `${summary}. The user sees the new text where the old one was, marked edited; nobody was notified. The whole thread: ${shellQuote(sharedCLIPath())} session-log --task ${shellQuote(task)} --program ${shellQuote(program)} --json. If it changes nothing for you, end your turn with ${shellQuote(sharedCLIPath())} quiet.`,
    event: { kind: "thread", thread: task, from: `worker:${task}` },
  };
}

/**
 * Records an edit of one of the agent's posts. `dir` is the record that holds them, `record` the
 * pane's coordination record, `answers` its posts (agentAnswers). A thread's edit wakes its
 * coordinator.
 */
export function editAnswer({ program, dir, record, answers, text, match, turn, at = new Date() }) {
  const picked = pickAnswer(answers, { match, turn });
  if (picked.error) return { error: picked.error };
  const { answer, number } = picked;
  const edit = appendEntry(dir, { kind: "edit", post: answer.post, text }, at);
  if (record.role === "coordinator" || !record.parent) return { edit, original: answer.text, number, woke: false };
  const event = threadEditEvent(program, record.task, number, text);
  enqueueMessage(program, record.parent, event.text, event.summary, undefined, { event: event.event });
  return { edit, original: answer.text, number, woke: true };
}

function editText(command) {
  const params = command.params;
  if (params.file !== undefined) {
    try { return fs.readFileSync(path.resolve(String(params.file)), "utf8"); } catch { fail(2, "fileUnavailable", `Could not read ${params.file}.`); }
  }
  return command.text;
}

export async function runAgentEdit(command) {
  const params = command.params;
  const record = ownCoordinationRecord(params, "agents edit");
  const dir = ownRecordDir(record);
  if (!dir) fail(2, "notThread", "Only a project's coordinator or one of its threads edits its posts.");
  const program = record.role === "coordinator" ? dir : record.program;
  const text = String(editText(command) || "").replace(/\r\n?/g, "\n").trim();
  if (!text) fail(64, "usage", "agents edit needs the post's new text: agent edit \"<new text>\" [--match \"<words from the post>\" | --turn <n>], or --file <file>.");
  if (Buffer.byteLength(text) > EDIT_TEXT_LIMIT) fail(64, "usage", `The new text is over ${EDIT_TEXT_LIMIT / 1024} KB.`);
  const answers = agentAnswers(dir);
  const done = editAnswer({ program, dir, record, answers, text, match: params.match, turn: params.turn });
  if (done.error) fail(2, "noAnswer", done.error);
  if (done.woke) ensureSupervisor(program);
  return {
    id: requestID("cli"),
    ok: true,
    result: {
      program,
      ...(record.task ? { task: record.task } : {}),
      edited: { post: done.edit.post, number: done.number, of: answers.length, was: oneLine(done.original, 120), at: done.edit.at },
      next: "The user sees the new text where that post was, marked edited; nobody is notified. A new result or question still goes in a new post, so the user sees it at the bottom.",
    },
  };
}
