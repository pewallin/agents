// Threads: session lists, titles and the listing, on fake programs.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { writeTaskMeta } from "./briefs.js";
import { effectiveStatus, screenState } from "./delivery.js";
import { programMeta, recordCoordinatorFolders, taskPaths } from "./program.js";
import {
  appendSessionLine, coordinatorEntry, derivedTitle, folderPrograms, markResolved, markUnresolved, programDeleteRefusal, programThreads,
  readSessionLines, recordCoordinatorSession, recordTaskSession, removeProgram, removeThread, resolvesOnClose, sessionsFile, threadOutcome, titleWarning,
} from "./threads.js";
import { doneAt, isFinished, reopenedAfterDone, threadRounds } from "./thread-state.js";
import { appendEntry, appendRun, recordDir, writeSteps } from "./record.js";

function newProgram() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "threads-test-"));
}

function newTask(program: string, task: string, meta: Record<string, unknown> = {}) {
  const files = taskPaths(program, task);
  fs.mkdirSync(files.dir, { recursive: true });
  fs.writeFileSync(files.brief, `# Task: ${task}\n\n## Brief\n\nDo ${task}.\n`);
  fs.writeFileSync(files.meta, JSON.stringify({ task, createdAt: "2026-11-01T10:00:00.000Z", spawns: 1, ...meta }));
  return files;
}

test("a respawn keeps the thread's title and other fields, and opens a resolved thread again", () => {
  const program = newProgram();
  writeTaskMeta(program, "fix-export", { launchCommand: "claude", cwd: "/repo", title: "Fix Safari export button" });
  markResolved(program, "fix-export", "2026-11-02T10:00:00.000Z");
  const files = taskPaths(program, "fix-export");
  const before = JSON.parse(fs.readFileSync(files.meta, "utf8"));
  assert.equal(before.resolved, "2026-11-02T10:00:00.000Z");
  fs.writeFileSync(files.meta, JSON.stringify({ ...before, addedLater: 1 }));
  writeTaskMeta(program, "fix-export", { launchCommand: "codex", cwd: "/repo" });
  const after = JSON.parse(fs.readFileSync(files.meta, "utf8"));
  assert.equal(after.title, "Fix Safari export button");
  assert.equal(after.addedLater, 1);
  assert.equal(after.launchCommand, "codex");
  assert.equal(after.spawns, 2);
  assert.equal(after.createdAt, before.createdAt);
  assert.equal(after.resolved, undefined);
});

test("resolving keeps when it first happened; reopening clears it", () => {
  const program = newProgram();
  newTask(program, "a");
  markResolved(program, "a", "2026-11-02T10:00:00.000Z");
  markResolved(program, "a", "2026-11-03T10:00:00.000Z");
  assert.equal(JSON.parse(fs.readFileSync(taskPaths(program, "a").meta, "utf8")).resolved, "2026-11-02T10:00:00.000Z");
  markUnresolved(program, "a");
  assert.equal(JSON.parse(fs.readFileSync(taskPaths(program, "a").meta, "utf8")).resolved, undefined);
});

test("a thread's sessions: spawn, a new session in the same pane, a respawn in another, each once in a row", () => {
  const program = newProgram();
  newTask(program, "t", { cwd: "/repo" });
  assert.equal(recordTaskSession(program, "t", { agent: "codex", session: "019a-one", uuid: "pane-1" }), true);
  assert.equal(recordTaskSession(program, "t", { agent: "codex", session: "019a-one", uuid: "pane-1" }), false);
  assert.equal(recordTaskSession(program, "t", { agent: "claude", session: "c-two", uuid: "pane-1" }), true);
  assert.equal(recordTaskSession(program, "t", { agent: "kiro", session: "k-three", uuid: "pane-2" }), true);
  // A session can come back after another (a resume): a new line.
  assert.equal(recordTaskSession(program, "t", { agent: "codex", session: "019a-one", uuid: "pane-2" }), true);
  const lines = readSessionLines(sessionsFile(program, "t"));
  assert.deepEqual(lines.map(line => line.via), ["spawn", "changed", "respawn", "changed"]);
  assert.deepEqual(lines.map(line => line.session), ["019a-one", "c-two", "k-three", "019a-one"]);
  assert.equal(lines[0].cwd, "/repo");
  assert.equal(appendSessionLine(sessionsFile(program, "t"), { agent: "x", session: "bad id with spaces" }), false);
  assert.equal(recordTaskSession(program, "missing", { agent: "codex", session: "019a-one" }), false);
});

test("a session that leads the program is never recorded as a worker's", () => {
  const program = newProgram();
  newTask(program, "t", { cwd: "/repo" });
  recordCoordinatorSession(program, { via: "promote", agent: "kiro", session: "sess_lead", uuid: "lead" });
  assert.equal(recordTaskSession(program, "t", { agent: "kiro", session: "sess_lead", uuid: "pane-1" }), false);
  assert.equal(recordTaskSession(program, "t", { agent: "kiro", session: "sess_worker", uuid: "pane-1" }), true);
  assert.deepEqual(readSessionLines(sessionsFile(program, "t")).map(line => line.session), ["sess_worker"]);
});

test("closing resolves a thread only while its worker's own last report is done", () => {
  assert.equal(resolvesOnClose({ state: "done", history: [{ state: "done", line: "Fixed" }] }), true);
  assert.equal(resolvesOnClose({ state: "progress", history: [{ state: "done", line: "Fixed" }, { state: "progress", line: "Working again.", by: "supervisor" }] }), false);
  assert.equal(resolvesOnClose({ state: "closed", history: [{ state: "progress", line: "Half way" }] }), false);
  assert.equal(resolvesOnClose(undefined), false);
});

// Peter's Conversations on 2026-11-11: rows titled "ROLE: worker", a "_rollout" row from 2027
// years ago, and a Kiro worker's session left out of its thread.
test("a thread is titled by its title, else its brief's subject, never a worker prompt, else its task in words", () => {
  const program = newProgram();
  newTask(program, "titled", { title: "Fix Safari export button" });
  const role = newTask(program, "medium-tier-b-backend");
  fs.writeFileSync(role.brief, `# Task: medium-tier-b-backend\n\n## Brief\n\nROLE: worker. You were started by a coordinator for task "medium-tier-b-backend". Read your brief at ${role.brief}\n\nMove the medium tier's backend to the new queue.\n`);
  const onlyRole = newTask(program, "only-role");
  fs.writeFileSync(onlyRole.brief, `# Task: only-role\n\n## Brief\n\n[agents] ROLE: worker. Read your brief.\n`);
  newTask(program, "role-title", { title: "ROLE: worker" });
  const listed = programThreads(program, [], new Map(), () => null).threads;
  const title = (task: string) => listed.find(thread => thread.task === task)?.title;
  assert.equal(title("titled"), "Fix Safari export button");
  assert.equal(title("medium-tier-b-backend"), "Move the medium tier's backend to the new");
  assert.equal(title("only-role"), "Only role");
  assert.equal(title("role-title"), "Do role-title");
});

test("only task directories are threads, and a thread without times takes its folder's", () => {
  const program = newProgram();
  fs.mkdirSync(path.join(program, "tasks", "_rollout", "chunks"), { recursive: true });
  const bare = taskPaths(program, "no-times");
  fs.mkdirSync(bare.dir, { recursive: true });
  fs.writeFileSync(bare.brief, "# Task: no-times\n\n## Brief\n\nCheck the times.\n");
  const listed = programThreads(program, [], new Map(), () => null).threads;
  assert.deepEqual(listed.map(thread => thread.task), ["no-times"]);
  assert.ok(Date.parse(listed[0].updatedAt) > Date.parse("2026-01-01"), listed[0].updatedAt);
});

// Titles that were the brief's first line, "Goal: …".
test("a title made from a brief drops its label and stops at the first clause, eight words at most", () => {
  assert.equal(derivedTitle("Goal: follow-up after Robin merged all 11 MRs from the export work (2026-01-10 ~16:14 CET). Verify, …"), "Follow-up after Robin merged all 11 MRs from");
  assert.equal(derivedTitle("Goal (phase 1 of a larger cleanup): build one complete, deduplicated inventory of all BLUE and GREEN butt…"), "Build one complete, deduplicated inventory of all BLUE");
  assert.equal(derivedTitle("Task: fix the Safari export button; keep the old path for Chrome"), "Fix the Safari export button");
  assert.equal(derivedTitle("Mål: gör om README — kortare och tydligare"), "Gör om README");
  assert.equal(derivedTitle("objective: add a restore test for Kiro. Then pin it."), "Add a restore test for Kiro");
  assert.equal(derivedTitle("Uppgift (fas 2): mät kallstarten"), "Mät kallstarten");
  assert.deepEqual(titleWarning("Fix Safari export button"), {});
  assert.equal(titleWarning("Follow up after Robin merged all eleven MRs from the export work").titleLong, true);
});

test("a removed thread or program is deleted and leaves the list", () => {
  const program = newProgram();
  newTask(program, "a");
  newTask(program, "b");
  removeThread(program, "a");
  assert.equal(fs.existsSync(taskPaths(program, "a").dir), false);
  assert.deepEqual(programThreads(program, [], new Map(), () => null).threads.map(entry => entry.task), ["b"]);
  removeProgram(program);
  assert.equal(fs.existsSync(program), false);
});

test("Delete Project takes only an archived project's own folder under the projects folder", () => {
  // A scratch projects folder and a scratch working folder: nothing real is ever looked at.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "delete-guard-"));
  const root = path.join(scratch, "projects");
  const work = path.join(scratch, "repo");
  fs.mkdirSync(root);
  fs.mkdirSync(work);
  const project = (name: string, meta: Record<string, unknown>) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "program.json"), JSON.stringify(meta));
    return dir;
  };
  const archived = project("shop", { folder: work, repo: work, archived: true });
  assert.equal(programDeleteRefusal(archived, root), undefined);

  // Not archived: it stays.
  assert.equal(programDeleteRefusal(project("live", { folder: work }), root)?.code, "notArchived");
  // The projects folder itself, a folder outside it, or a way out of it by ".." or a link.
  assert.equal(programDeleteRefusal(root, root)?.code, "notInProjects");
  fs.writeFileSync(path.join(work, "program.json"), JSON.stringify({ folder: work, archived: true }));
  assert.equal(programDeleteRefusal(work, root)?.code, "notInProjects");
  assert.equal(programDeleteRefusal(path.join(root, "..", "repo"), root)?.code, "notInProjects");
  fs.symlinkSync(work, path.join(root, "linked"));
  assert.equal(programDeleteRefusal(path.join(root, "linked"), root)?.code, "notInProjects");
  assert.equal(programDeleteRefusal(path.join(root, "missing"), root)?.code, "notInProjects");
  // A project whose working folder lies inside its own folder keeps both.
  const holding = project("holding", { archived: true });
  fs.mkdirSync(path.join(holding, "checkout"));
  fs.writeFileSync(path.join(holding, "program.json"), JSON.stringify({ folder: path.join(holding, "checkout"), archived: true }));
  assert.equal(programDeleteRefusal(holding, root)?.code, "holdsWorkFolder");

  removeProgram(fs.realpathSync(archived));
  assert.equal(fs.existsSync(archived), false);
  assert.equal(fs.existsSync(work), true);
  fs.rmSync(scratch, { recursive: true, force: true });
});

test("a folder lists only the programs made for it, never one whose workers ran in it or below it", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "threads-home-"));
  const previous = process.env.AGENTS_SHARED_HOME;
  process.env.AGENTS_SHARED_HOME = home;
  try {
    const programs = path.join(home, "agents-next", "projects");
    const made = (name: string, folder?: string) => {
      const program = path.join(programs, name);
      fs.mkdirSync(program, { recursive: true });
      if (folder) fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ folder }));
      return program;
    };
    const agents = made("agents", "/code/agents");
    const product = made("product-hub", "/code/product");
    // A worker of the product's coordinator ran in the agents repository.
    newTask(product, "touch-agents", { cwd: "/code/agents" });
    // A program from before programs had folders, whose workers ran in the agents repository.
    const old = made("product-old");
    newTask(old, "touch-agents", { cwd: "/code/agents/sub" });
    assert.deepEqual(folderPrograms("/code/agents"), [agents]);
    assert.deepEqual(folderPrograms("/code"), []);
    assert.deepEqual(folderPrograms("/code/product"), [product]);

    // Its coordinator gives the old program the folder it works in; then it lists there.
    recordCoordinatorFolders(
      [{ paneID: "%1", role: "coordinator", program: old }, { paneID: "%2", role: "worker", program: agents }],
      record => (record.paneID === "%1" ? { folder: "/code/product" } : { folder: "/elsewhere" }),
    );
    assert.equal(programMeta(old).folder, "/code/product");
    assert.equal(programMeta(agents).folder, "/code/agents");
    assert.deepEqual(folderPrograms("/code/product"), [product, old]);
    assert.deepEqual(folderPrograms("/code/agents"), [agents]);

    // One the user archived is in no list but Archived.
    fs.writeFileSync(path.join(old, "program.json"), JSON.stringify({ folder: "/code/product", archived: true }));
    assert.deepEqual(folderPrograms("/code/product"), [product]);
  } finally {
    if (previous === undefined) delete process.env.AGENTS_SHARED_HOME;
    else process.env.AGENTS_SHARED_HOME = previous;
  }
});

test("a resolved thread keeps how it ended; reopening takes the outcome away", () => {
  const program = newProgram();
  newTask(program, "a");
  const meta = () => JSON.parse(fs.readFileSync(taskPaths(program, "a").meta, "utf8"));
  markResolved(program, "a", "2026-11-22T10:00:00.000Z", { kind: "dropped", why: "  Not needed\n any more ", who: "user" });
  assert.deepEqual(meta().outcome, { kind: "dropped", at: "2026-11-22T10:00:00.000Z", why: "Not needed any more", who: "user" });
  // Resolving again keeps the first outcome.
  markResolved(program, "a", "2026-11-23T10:00:00.000Z", { kind: "done", who: "coordinator" });
  assert.equal(meta().outcome.kind, "dropped");
  markUnresolved(program, "a");
  assert.equal(meta().outcome, undefined);
  assert.equal(meta().resolved, undefined);
  assert.deepEqual(threadOutcome({ kind: "replaced", by: "b", who: "user" }, "t"), { kind: "replaced", at: "t", by: "b", who: "user" });
  assert.throws(() => threadOutcome({ kind: "maybe" }));
});

test("work after done is a visible reopen, and the done before it an earlier round", () => {
  const done = { at: "1", state: "done", line: "PR is up" };
  const report = { state: "done", history: [{ at: "0", state: "progress", line: "Working" }, done] };
  assert.equal(isFinished(report), true);
  assert.equal(threadRounds(report), 1);
  assert.equal(resolvesOnClose(report), true);
  const reopened = { ...report, history: [...report.history, { at: "2", state: "reopened", line: "Reopened by coordinator: also iOS", by: "coordinator" }] };
  assert.equal(reopenedAfterDone(reopened).by, "coordinator");
  assert.equal(isFinished(reopened), false);
  assert.equal(resolvesOnClose(reopened), false);
  const again = { ...reopened, history: [...reopened.history, { at: "3", state: "done", line: "iOS too" }] };
  assert.equal(reopenedAfterDone(again), undefined);
  assert.equal(isFinished(again), true);
  assert.equal(threadRounds(again), 2);
});

test("a done said again is the same round, and a round that ends without a report leaves the done standing", () => {
  const done = { at: "2026-12-14T10:00:00.000Z", state: "done", line: "PR is up" };
  const said = { state: "done", history: [done, { at: "2026-12-14T10:02:00.000Z", state: "done", line: "PR is up, CI green" }] };
  assert.equal(isFinished(said), true);
  assert.equal(threadRounds(said), 1);
  const reopened = { ...said, history: [...said.history, { at: "2026-12-14T10:20:00.000Z", state: "reopened", line: "Reopened by coordinator: a question", by: "coordinator" }] };
  assert.equal(isFinished(reopened), false);
  assert.equal(doneAt(reopened), Date.parse("2026-12-14T10:02:00.000Z"));
  const stands = { ...reopened, history: [...reopened.history, { at: "2026-12-14T10:25:00.000Z", state: "stands", line: "Its done stands", by: "supervisor" }] };
  assert.equal(reopenedAfterDone(stands), undefined);
  assert.equal(isFinished(stands), true);
  assert.equal(threadRounds(stands), 1);
  assert.equal(doneAt(stands), Date.parse("2026-12-14T10:25:00.000Z"));
  // A later reopen opens another round.
  const later = { ...stands, history: [...stands.history, { at: "2026-12-14T11:00:00.000Z", state: "reopened", line: "Reopened: the user wrote in its pane.", by: "user" }] };
  assert.equal(reopenedAfterDone(later).by, "user");
  assert.equal(isFinished(later), false);
});

test("a thread lists its outcome, its rounds and its reopen", () => {
  const program = newProgram();
  const files = newTask(program, "a");
  fs.writeFileSync(files.reportJSON, JSON.stringify({ task: "a", state: "done", line: "Done", history: [{ at: "2026-11-22T10:00:00.000Z", state: "done", line: "Done" }] }));
  let entry = programThreads(program, [], new Map(), () => null).threads[0];
  assert.equal(entry.state, "done");
  assert.equal(entry.rounds, 1);
  assert.equal(entry.outcome, undefined);
  fs.writeFileSync(files.reportJSON, JSON.stringify({ task: "a", state: "done", line: "Done", history: [
    { at: "2026-11-22T10:00:00.000Z", state: "done", line: "Done" },
    { at: "2026-11-22T11:00:00.000Z", state: "reopened", line: "Reopened by coordinator: one more", by: "coordinator" },
  ] }));
  entry = programThreads(program, [], new Map(), () => null).threads[0];
  // Reopened, not yet at work again: no longer done.
  assert.equal(entry.state, "stopped");
  assert.deepEqual(entry.reopened, { at: "2026-11-22T11:00:00.000Z", by: "coordinator", line: "Reopened by coordinator: one more" });
  markResolved(program, "a", undefined, { kind: "done", who: "user" });
  entry = programThreads(program, [], new Map(), () => null).threads[0];
  assert.equal(entry.state, "resolved");
  assert.equal(entry.outcome.kind, "done");
});

test("a question a TUI asks before its session is a choice, never a prompt to type a line into", () => {
  const trust = [
    " Claude Code'll be able to read, edit, and execute files here.", " Security guide", "", " \u276f No, exit", "   Yes, I trust this folder", "",
    " Enter to confirm \u00b7 Esc to cancel", "",
  ].join("\n");
  assert.equal(screenState(trust), "choice");
  // However still it stands: nothing is delivered into it.
  assert.equal(effectiveStatus(undefined, { text: trust, stableTicks: 9 }), "attention");
  assert.equal(screenState("Overwrite the file? [y/N] "), "choice");
  // Kiro's permission, whose marked option looks like a prompt: Enter there allows it.
  const permission = [
    "Load skill: agents-coordinator requires approval", " \u276f Allow once", "   Deny once", "   Create deny rule to block future similar actions", "\u2500\u2500\u2500\u2500",
    "   Allow once and enable Approve for me", "\u2500\u2500\u2500\u2500", " esc to close \u00b7 \u2191\u2193 to navigate \u00b7 \u21b5 to select \u00b7 Tab to edit",
  ].join("\n");
  assert.equal(screenState(permission), "choice");
  assert.equal(screenState("\u203a  ask a question or describe a task \u21b5"), "prompt");
  // Kiro draws its prompt before it listens to it.
  assert.equal(screenState("  Welcome to Kiro CLI V3\n\u2022 Initializing...\n\u203a  Initializing \u00b7 type to queue a message"), "working");
  // Claude's own prompt is one, with its hints under it.
  assert.equal(screenState("\u276f \n\u2500\u2500\u2500\u2500\n  ? for shortcuts"), "prompt");
});

/** The one thread of `program`, as the listing has it. */
const listedOne = (program: string) => programThreads(program, [], new Map(), () => null).threads[0];

const reported = (program: string, task: string, state: string, at: string, history: unknown[] = [{ at, state, line: "Said." }]) =>
  fs.writeFileSync(taskPaths(program, task).reportJSON, JSON.stringify({ task, state, line: "Said.", updatedAt: at, history }));

test("a thread is listed as its record says: state, row line, steps, open question, a failure; never a pane", () => {
  const program = newProgram();
  newTask(program, "parser");
  const dir = recordDir(program, "parser");
  assert.equal(listedOne(program).state, "stopped");
  appendEntry(dir, { kind: "post", text: "Jag läser koden. Sedan bygger jag." });
  let listed = listedOne(program);
  assert.equal(listed.state, "stopped");
  assert.equal(listed.line, "Jag läser koden.");
  assert.equal(listed.pane, undefined);
  assert.equal(listed.record, true);
  writeSteps(dir, ["Läs", "Bygg", "Testa"], 1);
  assert.deepEqual(listedOne(program).plan, {
    done: 1, total: 3, current: 1,
    steps: [{ text: "Läs", status: "completed" }, { text: "Bygg", status: "in_progress" }, { text: "Testa", status: "pending" }],
  });
  // One question's answers go along, for the phone's notification.
  const asked = { text: "Vilken?", choices: [{ label: "A" }, { label: "B" }] };
  appendEntry(dir, { kind: "card", card: "q0", ask: "question", text: "Vilken?", questions: [asked] });
  assert.deepEqual(listedOne(program).waitingOn.choices, ["A", "B"]);
  appendEntry(dir, { kind: "answer", card: "q0", text: "A" });
  appendEntry(dir, { kind: "card", card: "q1", ask: "question", text: "Postgres eller SQLite?", questions: [asked, asked] });
  listed = listedOne(program);
  assert.equal(listed.waitingOn.choices, undefined);
  assert.equal(listed.state, "needs-you");
  assert.deepEqual([listed.waitingOn.kind, listed.waitingOn.id, listed.waitingOn.text], ["question", "q1", "Postgres eller SQLite?"]);
  appendEntry(dir, { kind: "answer", card: "q1", text: "SQLite" });
  appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome: "failed", why: "Copilot is not signed in" });
  listed = listedOne(program);
  assert.equal(listed.state, "failed");
  assert.equal(listed.failure.why, "Copilot is not signed in");
  assert.equal(listed.waitingOn, undefined);
});

// Its worker reports before its turn ends, so a done thread was listed as idle from the moment its
// turn ended (2026-12-22): Resolve in the app then closed it as dropped.
test("a thread its worker reported done is done after the turn ends, and after the turn that reminds it to post", () => {
  const program = newProgram();
  newTask(program, "a");
  const dir = recordDir(program, "a");
  const turn = (phase: "start" | "end", at: string, woke = false) => appendEntry(dir, { kind: "turn", run: "r1", phase, ...(phase === "end" ? { outcome: "ok" } : {}), ...(woke ? { woke } : {}) }, new Date(at));
  turn("start", "2026-12-20T10:00:00.000Z");
  reported(program, "a", "done", "2026-12-20T10:05:00.000Z");
  turn("end", "2026-12-20T10:05:10.000Z");
  assert.equal(listedOne(program).state, "done");
  turn("start", "2026-12-20T10:05:20.000Z", true);
  assert.equal(listedOne(program).state, "working");
  turn("end", "2026-12-20T10:05:30.000Z");
  assert.equal(listedOne(program).state, "done");
  // More was asked for since: at rest, and not done.
  reported(program, "a", "progress", "2026-12-20T11:00:00.000Z", [
    { at: "2026-12-20T10:05:00.000Z", state: "done", line: "Said." }, { at: "2026-12-20T11:00:00.000Z", state: "reopened", by: "user", line: "One more" },
  ]);
  assert.equal(listedOne(program).state, "stopped");
});

test("a thread its worker reported blocked is blocked, not the user's, until something begins a turn in it", () => {
  const program = newProgram();
  newTask(program, "a");
  const dir = recordDir(program, "a");
  appendEntry(dir, { kind: "turn", run: "r1", phase: "start" }, new Date("2026-12-20T10:00:00.000Z"));
  reported(program, "a", "blocked", "2026-12-20T10:05:00.000Z");
  appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome: "ok" }, new Date("2026-12-20T10:05:10.000Z"));
  const listed = listedOne(program);
  // It may wait on another thread or its coordinator: its coordinator unblocks it, or asks the user.
  assert.equal(listed.state, "blocked");
  assert.equal(listed.waitingOn, undefined);
  appendEntry(dir, { kind: "turn", run: "r1", phase: "start" }, new Date("2026-12-20T10:10:00.000Z"));
  appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome: "ok" }, new Date("2026-12-20T10:11:00.000Z"));
  assert.equal(listedOne(program).state, "stopped");
});

test("a thread is listed with the agent that ran its latest turn, and that turn's run", () => {
  const program = newProgram();
  newTask(program, "parser", { launchCommand: "copilot" });
  const dir = recordDir(program, "parser");
  appendEntry(dir, { kind: "message", from: "user", text: "Bygg." });
  // No run yet: the agent it is to run.
  assert.equal(listedOne(program).turnAgent, "copilot");
  appendRun(dir, { id: "r1", agent: "claude", start: "fresh", startedAt: "2026-12-17T10:00:00.000Z" });
  const ran = () => { const { turnAgent, turnRun } = listedOne(program); return [turnAgent, turnRun]; };
  assert.deepEqual(ran(), ["claude", "r1"]);
  appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
  appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome: "done" });
  // A later run takes the next turn.
  appendRun(dir, { id: "r2", agent: "codex", start: "replaced", startedAt: "2026-12-17T11:00:00.000Z" });
  appendEntry(dir, { kind: "turn", run: "r2", phase: "start" });
  assert.deepEqual(ran(), ["codex", "r2"]);
  // An older run takes a turn again: it is the latest.
  appendEntry(dir, { kind: "turn", run: "r2", phase: "end", outcome: "done" });
  appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
  assert.deepEqual(ran(), ["claude", "r1"]);
});

test("a coordinator with a record is listed as its record says: its open card, its state, also with no pane", () => {
  const program = newProgram();
  const dir = recordDir(program);
  const none = () => undefined;
  assert.equal(coordinatorEntry(program, [], new Map(), none, 0), undefined);
  fs.writeFileSync(path.join(dir, "runs.jsonl"), "");
  appendEntry(dir, { kind: "message", from: "user", text: "Räkna summan." });
  appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
  let entry = coordinatorEntry(program, [], new Map(), none, 0);
  assert.equal(entry.state, "working");
  assert.equal(entry.pane, null);
  appendEntry(dir, { kind: "card", card: "p1", ask: "permission", run: "r1", text: "May it: ls?", options: ["Yes", "No"] });
  entry = coordinatorEntry(program, [], new Map(), none, 0);
  assert.equal(entry.state, "needs-you");
  assert.deepEqual({ kind: entry.waitingOn.kind, text: entry.waitingOn.text, id: entry.waitingOn.id }, { kind: "permission", text: "May it: ls?", id: "p1" });
  appendEntry(dir, { kind: "answer", card: "p1", choice: "Yes" });
  entry = coordinatorEntry(program, [], new Map(), none, 0);
  assert.equal(entry.state, "working");
  assert.equal(entry.waitingOn, undefined);
  appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome: "ok" });
  assert.equal(coordinatorEntry(program, [], new Map(), none, 0).state, "stopped");
});
