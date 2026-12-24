// Questions, answers and message control between a coordinator and its workers: `agent ask`,
// `agent ask --user`, `agent send --reply-to`, `--no-wake` (kept for older briefs), `--supersedes`
// and `agent delivery --cancel`, against a private tmux server.
//
//   npx tsc && node --test tests/intercom.test.mjs
//
// The tmux server lives under its own TMUX_TMPDIR with TMUX unset, and HOME points at a temporary
// directory, so nothing here reaches the user's tmux server, ~/.agents or any real agent. Agents
// are `cat` processes; a fake `agents runtime` reports their state from a JSON file.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { agentsCLIUnderTest, skillFolder } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aaci-"));
const home = path.join(root, "home");
const tmuxDir = path.join(root, "tmux");
const socket = path.join(tmuxDir, `tmux-${process.getuid()}`, "default");
const runtimeFile = path.join(root, "runtime.json");
const fakeAgents = path.join(root, "agents");
const program = path.join(root, "program");

const testTmuxPath = process.env.AGENTS_TEST_TMUX ? `${path.dirname(process.env.AGENTS_TEST_TMUX)}:` : "";
const cli = agentsCLIUnderTest();
const skillDir = skillFolder();

const env = { ...process.env, AGENTS_APP_TAKEN_MS: "3600000", AGENTS_APP_SKILL_DIR: skillDir, PATH: `${testTmuxPath}${process.env.PATH}`, HOME: home, TMUX_TMPDIR: tmuxDir, AGENTS_APP_AGENTS_BIN: fakeAgents, AGENTS_PRODUCT_DIRNAME: "agents-intercom-test" };
delete env.TMUX;
delete env.TMUX_PANE;
delete env.AGENTS_APP_TMUX_PANE_ID;
delete env.AGENTS_APP_AGENT_UUID;
delete env.AGENTS_HOME;
// Where the panes' ACP hosts would note the user's prompts (acp-host-paths.ts).
env.AGENTS_TMP_DIR = path.join(root, "runtime-tmp");

function tmux(...args) {
  const result = spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8", env });
  assert.equal(result.status, 0, `tmux ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function run(pane, ...args) {
  return new Promise(resolve => {
    execFile(cli, [...args, "--json"], { env: { ...env, AGENTS_APP_TMUX_PANE_ID: pane } }, (error, stdout) => {
      resolve({ status: error?.code ?? 0, ...JSON.parse(stdout.trim().split("\n").pop()) });
    });
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function eventually(check, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail("timed out");
    await sleep(250);
  }
}

// What reached a pane: its screen and the message files its <agents-event> lines name.
function received(pane) {
  const text = tmux("capture-pane", "-p", "-J", "-t", pane, "-S", "-200");
  const files = [...new Set([...text.matchAll(/<agents-event [^>]*>.*? · read (\S+\.md)/g)].map(match => match[1]))];
  return [text, ...files.map(file => fs.readFileSync(file, "utf8"))].join("\n");
}

function queueOf(uuid) {
  try {
    return fs.readdirSync(path.join(program, ".queue", uuid));
  } catch {
    return [];
  }
}

const states = new Map();
const contexts = new Map();
function setState(pane, status) {
  states.set(pane, status);
  fs.writeFileSync(runtimeFile, JSON.stringify([...states].map(([session, value]) => ({ session, status: value, stateSource: "primary", ...contexts.get(session) }))));
}

function paneOption(pane, name, value) {
  tmux("set-option", "-p", "-t", pane, name, value);
}

function option(pane, name) {
  return tmux("show-options", "-p", "-q", "-v", "-t", pane, name);
}

let coordinator;
let coordinatorUUID;

function newWorker(task) {
  const pane = tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "web:", "-n", task, "cat");
  const uuid = crypto.randomUUID();
  paneOption(pane, "@agents_uuid", uuid);
  paneOption(pane, "@agents_role", "worker");
  paneOption(pane, "@agents_program", program);
  paneOption(pane, "@agents_task", task);
  paneOption(pane, "@agents_parent", coordinatorUUID);
  fs.mkdirSync(path.join(program, "tasks", task), { recursive: true });
  setState(pane, "working");
  return { pane, uuid, task };
}

async function statusOf(task) {
  const status = await run(coordinator, "status");
  return status.result.tasks.find(row => row.task === task);
}

before(() => {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(program, { recursive: true });
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fakeAgents, `#!/bin/sh\n[ "$1" = runtime ] || exit 1\ncat ${JSON.stringify(runtimeFile)}\n`, { mode: 0o755 });
  tmux("new-session", "-d", "-s", "web", "-n", "main", "-x", "200", "-y", "50", "cat");
  coordinator = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  coordinatorUUID = crypto.randomUUID();
  paneOption(coordinator, "@agents_uuid", coordinatorUUID);
  paneOption(coordinator, "@agents_role", "coordinator");
  paneOption(coordinator, "@agents_program", program);
  setState(coordinator, "idle");
});

after(() => {
  spawnSync("pkill", ["-f", `supervise --program ${program}`]);
  if (process.env.KEEP) return;
  spawnSync("tmux", ["-S", socket, "kill-server"], { env });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("a blocking ask returns the coordinator's answer in the same turn; nothing is typed into the worker's prompt", async () => {
  const worker = newWorker("pick-branch");
  const asking = run(worker.pane, "ask", "Which branch do I target?", "--to", "parent", "--timeout", "30");
  // The coordinator is woken with the question and the command that answers it.
  const woken = await eventually(() => {
    const text = received(coordinator);
    return text.includes("Worker pick-branch asks you: Which branch do I target?") && text;
  });
  const questionId = /--reply-to (\S+)/.exec(woken.slice(woken.indexOf("Worker pick-branch asks you")))[1];
  assert.match(woken, /agents'? send "<answer>" --to pick-branch --reply-to m-/);
  assert.equal(option(worker.pane, "@agents_report_state"), "ask-coordinator");
  const open = await statusOf("pick-branch");
  assert.equal(open.question.state, "open");
  assert.equal(open.question.id, questionId);

  // Answered without --reply-to: its one open question is inferred.
  const answer = await run(coordinator, "send", "Target main", "--to", "pick-branch");
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.result.state, "answered");
  assert.equal(answer.result.answers, questionId);
  assert.equal(answer.result.replyTo, questionId);

  const asked = await asking;
  assert.equal(asked.status, 0, JSON.stringify(asked));
  assert.equal(asked.result.answered, true);
  assert.equal(asked.result.answer, "Target main");
  assert.equal(asked.result.questionId, questionId);
  assert.equal(option(worker.pane, "@agents_report_state"), "progress");

  const row = await statusOf("pick-branch");
  assert.equal(row.question.state, "answered");
  assert.equal(row.question.answer.via, "ask");
  assert.equal(row.question.answer.messageId, answer.result.messageId);
  assert.equal(row.openQuestions, undefined);

  setState(worker.pane, "idle");
  await sleep(6000);
  assert.ok(!received(worker.pane).includes("Target main"), "the answer was typed into the prompt as well");
});

test("an ask that times out exits 4, keeps its question open, and the answer comes in the prompt threaded to it", async () => {
  const worker = newWorker("migrate");
  const asked = await run(worker.pane, "ask", "May I drop the old table?", "--timeout", "2");
  assert.equal(asked.status, 4, JSON.stringify(asked));
  assert.equal(asked.ok, false);
  assert.equal(asked.error.code, "askTimedOut");
  assert.match(asked.error.message, /comes in your prompt/);
  const questionId = asked.result.questionId;
  assert.equal((await statusOf("migrate")).question.state, "open");

  setState(worker.pane, "idle");
  const answer = await run(coordinator, "send", "Yes, after the backup", "--to", "migrate", "--reply-to", questionId);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.result.state, "queued");
  assert.equal(answer.result.answers, questionId);
  await eventually(() => received(worker.pane).includes('From coordinator, answering your question "May I drop the old table?": Yes, after the backup'));
  const row = await statusOf("migrate");
  assert.equal(row.question.state, "answered");
  assert.equal(row.question.answer.via, "prompt");
  assert.equal(option(worker.pane, "@agents_report_state"), "progress");

  // A second answer to the same question is a late reply.
  const again = await run(coordinator, "send", "Keep the backup a week", "--to", "migrate", "--reply-to", questionId);
  assert.equal(again.result.lateReplyTo, questionId);
  assert.equal(again.result.late, true);
  assert.equal(again.result.answers, undefined);
  await eventually(() => received(worker.pane).includes('From coordinator, a late reply to your question "May I drop the old table?" (already answered): Keep the backup a week'));
});

test("a question for the user wakes nobody and closes with the user's next prompt, not with a message on something else", async () => {
  const worker = newWorker("bucket");
  const asked = await run(worker.pane, "ask", "--user", "Which bucket should the export use?");
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.equal(asked.result.to, "user");
  assert.match(asked.result.next, /End your turn/);
  assert.equal(option(worker.pane, "@agents_report_state"), "ask-user");
  setState(worker.pane, "idle");
  const open = await statusOf("bucket");
  assert.equal(open.status, "needs you");
  assert.equal(open.question.id, asked.result.questionId);
  assert.equal(open.question.to, "user");
  assert.equal(open.question.state, "open");

  // A coordinator's message on something else is no answer to it.
  const fyi = await run(coordinator, "send", "FYI the CI is green again", "--to", "bucket");
  assert.equal(fyi.result.answers, undefined);
  await eventually(() => received(worker.pane).includes("FYI the CI is green again"));
  await sleep(3000);
  assert.equal((await statusOf("bucket")).question.state, "open");
  assert.ok(!received(coordinator).includes("Which bucket"), "a question for the user woke the coordinator");

  // The user answers from the pane's ACP view; its agent takes the prompt.
  const prompted = path.join(env.AGENTS_TMP_DIR, "acp-session", `${worker.pane.replace("%", "pane-")}.prompt.json`);
  fs.mkdirSync(path.dirname(prompted), { recursive: true });
  fs.writeFileSync(prompted, JSON.stringify({ at: new Date().toISOString() }));
  setState(worker.pane, "working");
  await eventually(() => option(worker.pane, "@agents_report_state") === "progress");
  const answered = await statusOf("bucket");
  assert.equal(answered.question.state, "answered");
  assert.equal(answered.question.answer.via, "user");
  const report = JSON.parse(fs.readFileSync(path.join(program, "tasks", "bucket", "report.json"), "utf8"));
  assert.deepEqual(report.history.at(-1).by, "user");

  // `report --ask user`, from older briefs, asks the same way.
  const older = await run(worker.pane, "report", "Keep the old export too?", "--ask", "user");
  assert.equal(older.ok, true, JSON.stringify(older));
  assert.equal((await statusOf("bucket")).question.to, "user");
  setState(worker.pane, "idle");
});

test("a question closed by done gets a late reply; several open questions are never guessed at", async () => {
  const worker = newWorker("docs");
  const first = await run(worker.pane, "report", "Should the guide cover iOS?", "--ask", "coordinator");
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.match(first.result.questionId, /^m-/);
  const second = await run(worker.pane, "report", "And Android?", "--ask", "coordinator");

  const unthreaded = await run(coordinator, "send", "Both, briefly", "--to", "docs");
  assert.equal(unthreaded.ok, true);
  assert.equal(unthreaded.result.answers, undefined);
  assert.equal(unthreaded.result.openQuestions.length, 2);
  assert.match(unthreaded.result.hint, /2 open questions for you.*--reply-to/);
  assert.equal((await statusOf("docs")).openQuestions, 2);

  // An information-only line never answers a question by itself.
  const note = await run(coordinator, "send", "FYI: style guide moved", "--to", "docs", "--no-wake");
  assert.equal(note.result.answers, undefined);
  const refused = await run(coordinator, "send", "Yes", "--to", "docs", "--no-wake", "--reply-to", first.result.questionId);
  assert.equal(refused.status, 64);
  assert.match(refused.error.message, /always wakes/);

  await run(worker.pane, "report", "Guide written", "--done");
  const closed = await statusOf("docs");
  assert.equal(closed.question.state, "closed");
  assert.equal(closed.question.closedReason, "the worker reported done");
  setState(worker.pane, "idle");
  const late = await run(coordinator, "send", "Yes, iOS too", "--to", "docs", "--reply-to", second.result.questionId);
  assert.equal(late.result.lateReplyTo, second.result.questionId);
  await eventually(() => received(worker.pane).includes('a late reply to your question "And Android?" (the worker reported done): Yes, iOS too'));

  // A reply to a question of another worker is refused.
  const other = newWorker("other");
  const mismatch = await run(coordinator, "send", "Yes", "--to", "other", "--reply-to", first.result.questionId);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, "replyMismatch");
  setState(other.pane, "idle");
});

test("--no-wake lines wake nobody and ride along with the next line, in both directions", async () => {
  const worker = newWorker("index");
  setState(worker.pane, "idle");
  const note = await run(coordinator, "send", "FYI the CI runner was upgraded", "--to", "index", "--no-wake");
  assert.equal(note.ok, true, JSON.stringify(note));
  assert.equal(note.result.state, "queued");
  assert.equal(note.result.wakes, false);
  assert.match(note.result.waiting, /wakes nobody/);
  assert.equal((await statusOf("index")).riding, 1);
  await sleep(6000);
  assert.ok(!received(worker.pane).includes("CI runner"), "a --no-wake line woke the worker");

  const go = await run(coordinator, "send", "Rebuild the index", "--to", "index");
  await eventually(() => {
    const text = received(worker.pane);
    return text.includes("From coordinator: Rebuild the index") && text.includes("From coordinator: FYI the CI runner was upgraded");
  });
  await eventually(async () => (await run(coordinator, "delivery", note.result.messageId)).result.state === "delivered");
  assert.equal((await run(coordinator, "delivery", go.result.messageId)).result.state, "delivered");
  assert.deepEqual(queueOf(worker.uuid).filter(name => !name.startsWith(".")), []);

  // The worker's information for its coordinator waits for the worker's next report.
  const up = await run(worker.pane, "send", "Index is 40% smaller now", "--to", "parent", "--no-wake");
  assert.equal(up.ok, true, JSON.stringify(up));
  await sleep(6000);
  assert.ok(!received(coordinator).includes("40% smaller"), "a --no-wake line woke the coordinator");
  await run(worker.pane, "report", "Index rebuilt", "--done");
  await eventually(() => {
    const text = received(coordinator);
    return text.includes("Worker index is done: Index rebuilt") && text.includes("From index: Index is 40% smaller now");
  });
});

test("a message held for a busy worker is delivered now when asked, and never twice", async () => {
  const worker = newWorker("held");
  // Working: the line waits.
  const sent = await run(coordinator, "send", "Use the 8 KB cap, not 16 KB", "--to", "held");
  assert.equal(sent.result.state, "queued");
  await sleep(3000);
  assert.ok(!received(worker.pane).includes("8 KB cap"), "a busy worker got the line");
  const now = await run(coordinator, "delivery", sent.result.messageId, "--deliver-now");
  assert.equal(now.ok, true, JSON.stringify(now));
  assert.equal(now.result.deliveredNow, true);
  assert.equal(now.result.state, "delivered");
  await eventually(() => received(worker.pane).includes("From coordinator: Use the 8 KB cap, not 16 KB"));
  assert.deepEqual(queueOf(worker.uuid).filter(name => name.endsWith(".txt")), []);
  const again = await run(coordinator, "delivery", sent.result.messageId, "--deliver-now");
  assert.equal(again.error?.code, "notQueued");
  setState(worker.pane, "idle");
});

test("a queued line can be cancelled or superseded; one that reached the agent only records the request", async () => {
  const worker = newWorker("deploy");
  // Working: queued lines wait for its prompt.
  const first = await run(coordinator, "send", "Deploy to staging", "--to", "deploy");
  assert.equal(first.result.state, "queued");
  const cancelled = await run(coordinator, "delivery", first.result.messageId, "--cancel");
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.equal(cancelled.result.state, "cancelled");
  assert.equal(cancelled.result.cancelled, true);
  assert.deepEqual(queueOf(worker.uuid).filter(name => name.endsWith(".txt")), []);
  // A retry of a cancelled message by its id sends nothing.
  const retry = await run(coordinator, "send", "Deploy to staging", "--to", "deploy", "--id", first.result.messageId);
  assert.equal(retry.result.repeated, true);
  assert.equal(retry.result.state, "cancelled");

  const v1 = await run(coordinator, "send", "Use plan v1", "--to", "deploy");
  const v2 = await run(coordinator, "send", "Use plan v2", "--to", "deploy", "--supersedes", v1.result.messageId);
  assert.equal(v2.ok, true, JSON.stringify(v2));
  assert.deepEqual(v2.result.superseded, { messageId: v1.result.messageId, cancelled: true, state: "cancelled" });
  assert.equal(v2.result.supersedes, v1.result.messageId);
  const old = await run(coordinator, "delivery", v1.result.messageId);
  assert.equal(old.result.state, "cancelled");
  assert.equal(old.result.supersededBy, v2.result.messageId);

  setState(worker.pane, "idle");
  await eventually(() => received(worker.pane).includes("From coordinator: Use plan v2"));
  await eventually(async () => (await run(coordinator, "delivery", v2.result.messageId)).result.state === "delivered");
  assert.ok(!received(worker.pane).includes("Deploy to staging"));
  assert.ok(!received(worker.pane).includes("Use plan v1"));

  // Delivered: nothing is removed, and the request is on the record.
  const late = await run(coordinator, "delivery", v2.result.messageId, "--cancel");
  assert.equal(late.result.state, "delivered");
  assert.equal(late.result.cancelled, false);
  assert.ok(late.result.cancellationRequested);
  // Superseding it sends the new line, which says what it replaces.
  const v3 = await run(coordinator, "send", "Use plan v3", "--to", "deploy", "--supersedes", v2.result.messageId);
  assert.equal(v3.result.superseded.cancelled, false);
  assert.ok(v3.result.superseded.cancellationRequested);
  await eventually(() => received(worker.pane).includes(`From coordinator, replacing its earlier message ${v2.result.messageId}: Use plan v3`));

  // Only the sender's own message to the same agent can be superseded.
  const mine = await run(worker.pane, "send", "On it", "--to", "parent");
  const mismatch = await run(coordinator, "send", "Plan v4", "--to", "deploy", "--supersedes", mine.result.messageId);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, "supersedeMismatch");
});

test("--to takes a unique prefix of a task and says which, and suggests the closest name for one it does not know", async () => {
  const deployA = newWorker("ship-api");
  const deployW = newWorker("ship-web");
  const lint = newWorker("lint-everything");
  const prefixed = await run(coordinator, "send", "Run the linter", "--to", "lint");
  assert.equal(prefixed.ok, true, JSON.stringify(prefixed));
  assert.equal(prefixed.result.task, "lint-everything");
  assert.deepEqual(prefixed.result.resolvedTo, { given: "lint", task: "lint-everything" });

  const ambiguous = await run(coordinator, "send", "Go", "--to", "ship");
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, "taskAmbiguous");
  assert.deepEqual(ambiguous.error.matches.sort(), ["ship-api", "ship-web"]);
  assert.match(ambiguous.error.message, /Give more of the name/);

  const typo = await run(coordinator, "send", "Go", "--to", "shpi-web");
  assert.equal(typo.error.code, "taskUnavailable");
  assert.equal(typo.error.suggestion, "ship-web");
  assert.match(typo.error.message, /Did you mean 'ship-web'\?.*Live workers: .*ship-api/);
  assert.equal(queueOf(deployW.uuid).filter(name => name.endsWith(".txt")).length, 0, "a guess was sent");
  for (const worker of [deployA, deployW, lint]) setState(worker.pane, "idle");
});

test("status shows how full each worker's context is, where its harness reports it", async () => {
  const full = newWorker("long-session");
  const unknown = newWorker("no-context");
  contexts.set(full.pane, { contextTokens: 162000, contextMax: 200000 });
  setState(full.pane, "idle");
  setState(unknown.pane, "idle");
  assert.equal((await statusOf("long-session")).contextUsed, 81);
  assert.equal((await statusOf("no-context")).contextUsed, undefined);
});

test("a long question reaches the coordinator whole, and agents status shows it whole", async () => {
  const worker = newWorker("long-ask");
  const question = `Before I wire it up:\n\n1. ${"Does the page ask for the prices before the list has loaded? ".repeat(12).trim()}\n2. Which header carries the currency?`;
  const asked = await run(worker.pane, "ask", question, "--to", "parent", "--timeout", "1");
  assert.equal(asked.result.answered, false, JSON.stringify(asked));
  await eventually(() => received(coordinator).includes("Which header carries the currency?"));
  assert.ok(received(coordinator).includes(question), "the coordinator got the question whole");
  assert.equal((await statusOf("long-ask")).question.text, question);
  // Answered, so it is no open question in the tests after it.
  const answer = await run(coordinator, "send", "Yes; X-Currency", "--to", "long-ask");
  assert.equal(answer.ok, true, JSON.stringify(answer));
});

test("a done said again is taken, and a round after done that ends without a report leaves the done standing", async () => {
  const worker = newWorker("handbook");
  fs.writeFileSync(path.join(program, "tasks", "handbook", "task.json"), JSON.stringify({ title: "Write the handbook page" }));
  const done = await run(worker.pane, "report", "Handbook page written", "--done", "--output", "shop/pull/7");
  assert.equal(done.ok, true, JSON.stringify(done));
  // What it adds to the same result, with nothing come in since: the same done, said again.
  const again = await run(worker.pane, "report", "Handbook page written; its body updated, CI green", "--done");
  assert.equal(again.ok, true, JSON.stringify(again));
  // Other work after done, with nothing come in since, says why first.
  const refused = await run(worker.pane, "report", "Polishing the wording");
  assert.equal(refused.error?.code, "doneAlready", JSON.stringify(refused));
  assert.match(refused.error.message, /report done again/);
  assert.equal((await statusOf("handbook")).state, "done");

  // A message reopens it; the worker answers in its turn and ends it without a report.
  setState(worker.pane, "idle");
  const asked = await run(coordinator, "send", "Does the page cover the CSV import?", "--to", "handbook");
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.equal((await statusOf("handbook")).state, "progress");
  const early = await run(coordinator, "resolve", "handbook");
  assert.equal(early.error?.code, "outcomeRequired", JSON.stringify(early));
  await eventually(() => received(worker.pane).includes("CSV import"));
  setState(worker.pane, "working");
  await sleep(5000);
  setState(worker.pane, "idle");

  // Its done stands, and the thread resolves as done.
  await eventually(async () => (await statusOf("handbook")).state === "done");
  const report = JSON.parse(fs.readFileSync(path.join(program, "tasks", "handbook", "report.json"), "utf8"));
  assert.deepEqual(report.history.map(entry => entry.state), ["done", "done", "reopened", "stands"]);
  const resolved = await run(coordinator, "resolve", "handbook");
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
});

test("a coordinator resolves a thread whose goal is met though its worker never reported done, but none that asks the user", async () => {
  const worker = newWorker("glossary");
  fs.writeFileSync(path.join(program, "tasks", "glossary", "task.json"), JSON.stringify({ title: "Write the glossary" }));
  await run(worker.pane, "report", "Glossary written");
  const asked = await run(worker.pane, "ask", "--user", "Alphabetical or by theme?");
  assert.equal(asked.ok, true, JSON.stringify(asked));
  const refused = await run(coordinator, "resolve", "glossary", "--done", "The glossary is written");
  assert.equal(refused.error?.code, "waitsOnUser", JSON.stringify(refused));

  const other = newWorker("index-page");
  fs.writeFileSync(path.join(program, "tasks", "index-page", "task.json"), JSON.stringify({ title: "Write the index page" }));
  await run(other.pane, "report", "Index page written");
  assert.equal((await run(coordinator, "resolve", "index-page")).error?.code, "outcomeRequired");
  const resolved = await run(coordinator, "resolve", "index-page", "--done", "The index page is written");
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  const { outcome } = JSON.parse(fs.readFileSync(path.join(program, "tasks", "index-page", "task.json"), "utf8"));
  assert.equal(outcome.kind, "done");
  assert.equal(outcome.why, "The index page is written");
});

test("a question and a brief can come from a file, or a brief by its name", async () => {
  const worker = newWorker("survey");
  const file = path.join(root, "question.md");
  fs.writeFileSync(file, "Which of these should go first?\n\n- the import\n- the export\n");
  const asked = await run(worker.pane, "ask", "--user", "--file", file);
  assert.equal(asked.ok, true, JSON.stringify(asked));
  const both = await run(worker.pane, "ask", "--user", "Which first?", "--file", file);
  assert.equal(both.error?.code, "usage", JSON.stringify(both));
  const missing = await run(worker.pane, "ask", "--user", "--file", path.join(root, "nothing.md"));
  assert.equal(missing.error?.code, "fileUnavailable", JSON.stringify(missing));

  const brief = "ROLE: worker\n\n## Goal\nList the open questions for the workshop.";
  const named = await run(coordinator, "spawn", "--title", "List open questions", "--brief", brief, "--launch-command", "pi", "--dry-run");
  assert.equal(named.ok, true, JSON.stringify(named));
  const briefFile = path.join(root, "brief.md");
  fs.writeFileSync(briefFile, brief);
  const fromFile = await run(coordinator, "spawn", "--title", "List open questions", "--file", briefFile, "--launch-command", "pi", "--dry-run");
  assert.equal(fromFile.ok, true, JSON.stringify(fromFile));
  const none = await run(coordinator, "spawn", "--title", "List open questions", "--launch-command", "pi", "--dry-run");
  assert.equal(none.error?.code, "usage", JSON.stringify(none));
  assert.match(none.error.message, /--brief/);
  setState(worker.pane, "idle");
});
