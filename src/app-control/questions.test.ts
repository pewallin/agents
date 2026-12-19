// @ts-nocheck
// Questions for the user: recorded beside the coordinator's, answered by the user's prompt, kept
// when the pane closes.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { recordQuestion } from "./questions.js";
import { wakeLine } from "./messages.js";
import { readRecord, recordDir } from "./record.js";
import { answerUserQuestions, closeOpenQuestions, closeUserQuestions, openQuestionsFor, openUserQuestion, questionsByTask, readQuestion, recordUserQuestion, writeQuestion } from "./questions.js";

function newProgram() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "questions-test-"));
}

const worker = { task: "export", uuid: "11111111-1111-4111-8111-111111111111", parent: "22222222-2222-4222-8222-222222222222", paneID: "%1", reportState: "progress" };

test("a question for the user is answered by their prompt after it, not by one before", () => {
  const program = newProgram();
  const id = recordUserQuestion(program, { ...worker }, "Which bucket?");
  const asked = readQuestion(program, id);
  assert.equal(asked.to, "user");
  assert.equal(asked.state, "open");
  assert.equal(openUserQuestion(questionsByTask(program).get("export"))?.id, id);
  const askedAt = Date.parse(asked.askedAt);
  assert.deepEqual(answerUserQuestions(program, { ...worker }, askedAt - 1000), []);
  assert.deepEqual(answerUserQuestions(program, { ...worker }, 0), []);
  assert.equal(answerUserQuestions(program, { ...worker }, askedAt + 1000).length, 1);
  const answered = readQuestion(program, id);
  assert.equal(answered.state, "answered");
  assert.equal(answered.answer.via, "user");
  assert.equal(openUserQuestion(questionsByTask(program).get("export")), undefined);
});

test("a question for the user carries the files it attaches into its card, and one that cannot go asks nothing", () => {
  const program = newProgram();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "questions-attach-"));
  fs.writeFileSync(path.join(work, "proposal.md"), "# Proposal\n");
  recordUserQuestion(program, { ...worker }, "Here is the whole proposal; does it hold?", undefined, [path.join(work, "proposal.md")]);
  const card = readRecord(recordDir(program, "export")).find((entry) => entry.kind === "card");
  assert.equal(card.files.length, 1);
  assert.equal(path.basename(card.files[0]), "proposal.md");
  assert.equal(fs.readFileSync(card.files[0], "utf8"), "# Proposal\n");
  const before = readRecord(recordDir(program, "export")).length;
  assert.throws(() => recordUserQuestion(program, { ...worker }, "And this?", undefined, [path.join(work, "missing.md")]));
  assert.equal(readRecord(recordDir(program, "export")).length, before);
});

test("a thread's new question takes the place of its open one", () => {
  const program = newProgram();
  const first = recordUserQuestion(program, { ...worker }, "Push the Worked change?");
  const second = recordUserQuestion(program, { ...worker }, "Push the coordinator rows and the field?");
  assert.equal(readQuestion(program, first).state, "closed");
  assert.equal(readQuestion(program, second).state, "open");
  assert.equal(openUserQuestion(questionsByTask(program).get("export"))?.id, second);
});

test("a reopened thread's new pane answers the question its old pane asked", () => {
  const program = newProgram();
  const id = recordUserQuestion(program, { ...worker }, "Ship now?");
  const reopened = { ...worker, uuid: "33333333-3333-4333-8333-333333333333", paneID: "%9" };
  assert.equal(answerUserQuestions(program, reopened, Date.now() + 1000).length, 1);
  assert.equal(readQuestion(program, id).state, "answered");
});

test("a closing pane keeps the user's questions; resolving the thread closes them, a report never does", () => {
  const program = newProgram();
  const forUser = recordUserQuestion(program, { ...worker }, "Which bucket?");
  writeQuestion(program, { id: "c1", task: "export", from: worker.uuid, to: worker.parent, text: "Keep v1?", askedAt: new Date().toISOString(), state: "open" });
  closeOpenQuestions(program, worker.uuid, "its pane closed", { keepUser: true });
  assert.equal(readQuestion(program, forUser).state, "open");
  assert.equal(readQuestion(program, "c1").state, "closed");
  // Done keeps them too: done may wait on the user's choice (Peter's real use, 2026-12-05).
  closeOpenQuestions(program, worker.uuid, "the worker reported done", { keepUser: true });
  assert.equal(readQuestion(program, forUser).state, "open");
  closeUserQuestions(program, "export", "its thread was resolved");
  assert.equal(readQuestion(program, forUser).state, "closed");
});

test("a coordinator's message on something else does not answer a question for the user", () => {
  const program = newProgram();
  recordUserQuestion(program, { ...worker }, "Which bucket?");
  const own = { uuid: worker.parent };
  assert.deepEqual(openQuestionsFor(program, worker, own), []);
  writeQuestion(program, { id: "c2", task: "export", from: worker.uuid, to: worker.parent, text: "Keep v1?", askedAt: new Date().toISOString(), state: "open" });
  assert.deepEqual(openQuestionsFor(program, worker, own).map(question => question.id), ["c2"]);
});

test("a worker's question reaches its coordinator whole, however long (feedback 2026-12-10)", () => {
  const program = newProgram();
  const text = `Three things before I wire it up:\n\n1. ${"Does the app call the focus endpoint before the list loads? ".repeat(10).trim()}\n2. Which header carries the tenant?\n3. Keep the old route?`;
  const id = recordQuestion(program, { ...worker }, text, true);
  const kept = readQuestion(program, id);
  assert.equal(kept.text, text);
  const queue = path.join(program, ".queue", worker.parent);
  const [name] = fs.readdirSync(queue);
  const entry = JSON.parse(fs.readFileSync(path.join(queue, name), "utf8"));
  assert.ok(entry.text.includes(text), "the delivered line holds the whole question, line breaks and all");
  assert.match(entry.text, /--reply-to m-/);
});

test("a report line cut for its row says so in the wake, and the report holds the rest", () => {
  const line = wakeLine(newProgram(), "export", "blocked", "No access to the bucket", worker.parent, { cut: true });
  assert.match(line, /No access to the bucket \(it goes on in its report: read it all\) Report: /);
  assert.doesNotMatch(wakeLine(newProgram(), "export", "done", "Shipped", worker.parent), /goes on in its report/);
});
