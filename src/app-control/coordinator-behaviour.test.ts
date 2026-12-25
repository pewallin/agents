// Coordinator behaviour in a project (Projects and Threads, step 6): per-turn notify (R7), titles
// in the user's language with a hidden slug (C7), quiet-thread close proposals (P8) and project
// memory from every thread (M1).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workerGuideLines } from "./briefs.js";
import { appendThreadTurn, isTurnLine, markTurnNotify, markTurnQuiet, notifyOptionValue, pendingTurnNotify, takeTurnNotify, takeTurnQuiet, threadUpdates, type ThreadEntry } from "./conversation.js";
import { coordinatorReminder, memoryReminder, workerReminder } from "./messages.js";
import { programLanguage, setProgramLanguage } from "./program.js";
import { slug, taskPaths, uniqueTaskName } from "./program.js";
import { quietThreadLine, quietThreadMs, threadActivityAt, wakeForQuietThreads } from "./quiet-threads.js";
import { appendEntry, appendRun, recordDir } from "./record.js";
import { titleSeed } from "./threads.js";
import { resolveOutcome } from "./thread-commands.js";
import { recordReopen, statusRow } from "./report.js";

let program: string;
beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "coordinator-behaviour-")); });
afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

function newTask(task: string, meta: Record<string, unknown> = {}, report?: Record<string, unknown>) {
  const files = taskPaths(program, task);
  fs.mkdirSync(files.dir, { recursive: true });
  fs.writeFileSync(files.brief, `# Task: ${task}\n\n## Brief\n\nDo ${task}.\n`);
  fs.writeFileSync(files.meta, JSON.stringify({ task, createdAt: "2026-11-01T10:00:00.000Z", spawns: 1, ...meta }));
  if (report) fs.writeFileSync(files.reportJSON, JSON.stringify({ task, outputs: [], history: [], ...report }));
  return files;
}

function queued(uuid: string) {
  const dir = path.join(program, ".queue", uuid);
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith(".txt")).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
  } catch {
    return [];
  }
}

describe("a turn notifies only when the coordinator marks it (R7)", () => {
  it("is taken by the turn it was marked in, once", () => {
    const startedAt = new Date("2026-11-27T10:00:00.000Z");
    markTurnNotify(program, { text: "  auth-fix is done\nand its PR is up ", why: "done" }, new Date("2026-11-27T10:00:05.000Z"));
    expect(pendingTurnNotify(program)).toEqual({ at: "2026-11-27T10:00:05.000Z", why: "done", text: "auth-fix is done and its PR is up" });
    expect(takeTurnNotify(program, startedAt)).toEqual({ why: "done", text: "auth-fix is done and its PR is up" });
    expect(takeTurnNotify(program, startedAt)).toBeUndefined();
    expect(pendingTurnNotify(program)).toBeUndefined();
  });

  it("does not carry a mark from an earlier turn into a later one", () => {
    markTurnNotify(program, { text: "Waits on you" }, new Date("2026-11-27T09:00:00.000Z"));
    expect(takeTurnNotify(program, new Date("2026-11-27T10:00:00.000Z"))).toBeUndefined();
    expect(pendingTurnNotify(program)).toBeUndefined();
  });

  it("keeps the choice on the turn, and says it to the app with the turn's id", () => {
    const turn = appendThreadTurn(program, { startedAt: "2026-11-27T10:00:00.000Z", how: { start: "continue" }, reply: "auth-fix är klar.", notify: { why: "done", text: "auth-fix är klar" } });
    expect(turn.notify).toEqual({ why: "done", text: "auth-fix är klar" });
    expect(JSON.parse(notifyOptionValue(turn.id, turn.at, turn.notify!))).toEqual({ turn: turn.id, at: turn.at, why: "done", text: "auth-fix är klar" });
    expect(JSON.parse(notifyOptionValue(undefined, "2026-11-27T10:00:00.000Z", { text: "x" }))).toEqual({ at: "2026-11-27T10:00:00.000Z", text: "x" });
  });

  it("never shows a wake that ended with nothing to say (C1, C4)", () => {
    const entries: ThreadEntry[] = [
      { kind: "turn", id: "t-1", at: "2026-11-27T10:00:10.000Z", startedAt: "2026-11-27T10:00:00.000Z", how: { start: "continue" }, wokeBy: "Worker a stopped", steps: ["Read report"] },
      { kind: "turn", id: "t-2", at: "2026-11-27T10:01:10.000Z", startedAt: "2026-11-27T10:01:00.000Z", how: { start: "continue" }, wokeBy: "Worker a is done", reply: "a är klar." },
      { kind: "message", id: "m-1", at: "2026-11-27T10:02:00.000Z", from: "user", text: "Och b?" },
      { kind: "turn", id: "t-3", at: "2026-11-27T10:02:10.000Z", startedAt: "2026-11-27T10:02:00.000Z", how: { start: "continue" }, steps: ["agents status"] },
    ];
    const updates = threadUpdates(entries);
    expect(updates.some((update) => JSON.stringify(update).includes("Worker a stopped"))).toBe(false);
    expect(updates.some((update) => JSON.stringify(update).includes("Read report"))).toBe(false);
    expect(updates.some((update) => JSON.stringify(update).includes("Worker a is done"))).toBe(true);
    // A turn the user's message began stays, answer or not.
    expect(updates.some((update) => JSON.stringify(update).includes("agents status"))).toBe(true);
  });
});

describe("a quiet turn leaves no trace (threads rework, step 1)", () => {
  it("is taken by the turn it was marked in, once, and drops a notify mark of the same turn", () => {
    const startedAt = new Date("2026-12-02T10:00:00.000Z");
    markTurnNotify(program, { text: "a är klar", why: "done" }, new Date("2026-12-02T10:00:03.000Z"));
    markTurnQuiet(program, new Date("2026-12-02T10:00:05.000Z"));
    expect(pendingTurnNotify(program)).toBeUndefined();
    expect(takeTurnQuiet(program, startedAt)).toBe(true);
    expect(takeTurnQuiet(program, startedAt)).toBe(false);
  });

  it("does not carry a mark from an earlier turn into a later one", () => {
    markTurnQuiet(program, new Date("2026-12-02T09:00:00.000Z"));
    expect(takeTurnQuiet(program, new Date("2026-12-02T10:00:00.000Z"))).toBe(false);
  });

  it("hides a quiet turn and the wake that began it, whatever its answer says", () => {
    const entries: ThreadEntry[] = [
      { kind: "turn", id: "t-1", at: "2026-12-02T10:00:10.000Z", startedAt: "2026-12-02T10:00:00.000Z", how: { start: "continue" }, wokeBy: "Worker a got a message from the user", steps: ["Edit MEMORY.md"], reply: "This wake needs nothing from Peter.", quiet: true },
      { kind: "message", id: "m-1", at: "2026-12-02T10:02:00.000Z", from: "user", text: "Hur går det?" },
      { kind: "turn", id: "t-2", at: "2026-12-02T10:02:10.000Z", startedAt: "2026-12-02T10:02:00.000Z", how: { start: "continue" }, reply: "a jobbar.", quiet: true },
      { kind: "turn", id: "t-3", at: "2026-12-02T10:03:10.000Z", startedAt: "2026-12-02T10:03:00.000Z", how: { start: "continue" }, wokeBy: "Worker b stopped without a report", reply: "b behöver dig." },
    ];
    const said = threadUpdates(entries).map((update) => JSON.stringify(update));
    expect(said.some((line) => line.includes("needs nothing") || line.includes("got a message") || line.includes("MEMORY.md"))).toBe(false);
    // The user's message stays; a quiet turn after it shows nothing.
    expect(said.some((line) => line.includes("Hur går det?"))).toBe(true);
    expect(said.some((line) => line.includes("a jobbar."))).toBe(false);
    // A "stopped without a report" line is never drawn, the answer after it is.
    expect(said.some((line) => line.includes("stopped without"))).toBe(false);
    expect(said.some((line) => line.includes("b behöver dig."))).toBe(true);
  });

  it("knows the lines about a thread's turn", () => {
    expect(isTurnLine("Worker a stopped without a report")).toBe(true);
    expect(isTurnLine("Worker a worked on new input after its done report and stopped without reporting on it")).toBe(true);
    expect(isTurnLine("Worker a is done")).toBe(false);
  });
});

describe("the project keeps the user's language", () => {
  it("is named in every envelope's reminder, the coordinator's and a worker's", () => {
    expect(programLanguage(program)).toBeUndefined();
    expect(coordinatorReminder(program)).toMatch(/agents'? language <name>/);
    setProgramLanguage(program, "Swedish");
    expect(programLanguage(program)).toBe("Swedish");
    expect(coordinatorReminder(program)).toContain("Write to the user in Swedish.");
    expect(coordinatorReminder(program)).toContain('ends with only "·" as its text');
    expect(coordinatorReminder(program)).toContain("posts it with `agents post`");
    expect(workerReminder({ task: "a", program })).toContain("Write to the user in Swedish.");
  });
});

describe("a thread's task name is a hidden slug of its title (C7)", () => {
  it("makes ASCII of a title in any language", () => {
    expect(slug("Bygg tjänsteskelett för PH-03")).toBe("bygg-tjansteskelett-for-ph-03");
    expect(slug("Ærø færge-økonomi")).toBe("aero-faerge-okonomi");
    expect(slug("Straße prüfen")).toBe("strasse-prufen");
  });

  it("takes the title over the brief, and a free name when the slug is taken", () => {
    expect(titleSeed({ title: "Fixa Safaris exportknapp" }, "Goal: the export button does nothing")).toBe("Fixa Safaris exportknapp");
    expect(titleSeed({}, "Goal: the export button")).toBe("Goal: the export button");
    expect(titleSeed({ title: true }, "brief")).toBe("brief");
    expect(uniqueTaskName("Fixa Safaris exportknapp", [], program, undefined)).toBe("fixa-safaris-exportknapp");
    newTask("fixa-safaris-exportknapp");
    expect(uniqueTaskName("Fixa Safaris exportknapp", [], program, undefined)).toBe("fixa-safaris-exportknapp-2");
  });
});

describe("quiet threads wake their coordinator (P8)", () => {
  const coordinator = { paneID: "%1", uuid: "c-1", program: "", role: "coordinator", task: "", reportAt: 0 };
  const day = 24 * 60 * 60 * 1000;
  const now = Date.parse("2026-11-27T12:00:00.000Z");

  it("are two days without activity", () => {
    expect(quietThreadMs()).toBe(2 * day);
    const files = newTask("a", {}, { state: "progress", updatedAt: "2026-11-24T10:00:00.000Z", history: [{ at: "2026-11-25T10:00:00.000Z", state: "progress", line: "x" }] });
    const row = { task: "a", files, meta: JSON.parse(fs.readFileSync(files.meta, "utf8")), report: JSON.parse(fs.readFileSync(files.reportJSON, "utf8")) };
    expect(threadActivityAt(program, row)).toBe(Date.parse("2026-11-25T10:00:00.000Z"));
    const live = { uuid: "w-1", reportAt: Date.parse("2026-11-26T10:00:00.000Z") / 1000 };
    expect(threadActivityAt(program, row, { live, deliveredAt: () => Date.parse("2026-11-27T08:00:00.000Z") })).toBe(Date.parse("2026-11-27T08:00:00.000Z"));
  });

  it("wake the coordinator once per quiet spell, never for a resolved or working thread", () => {
    const records = [{ ...coordinator, program }, { paneID: "%5", uuid: "w-busy", program, role: "worker", task: "busy", reportAt: 0 }];
    newTask("quiet", { title: "Bygg tjänsteskelett" }, { state: "progress", line: "Halfway", updatedAt: "2026-11-24T10:00:00.000Z" });
    newTask("recent", {}, { state: "progress", updatedAt: "2026-11-26T10:00:00.000Z" });
    newTask("resolved", { resolved: "2026-11-25T10:00:00.000Z" }, { state: "done", updatedAt: "2026-11-20T10:00:00.000Z" });
    newTask("busy", {}, { state: "progress", updatedAt: "2026-11-20T10:00:00.000Z" });
    const notified: Record<string, unknown> = {};
    const options = { now, notified, leads: (record: { role: string }) => record.role === "coordinator", isWorker: (record: { role: string }) => record.role === "worker", statusOf: (pane: string) => (pane === "%5" ? "working" : undefined) };
    expect(wakeForQuietThreads(program, records, options)).toEqual(["quiet"]);
    const lines = queued("c-1");
    expect(lines).toHaveLength(1);
    expect(lines[0].event).toMatchObject({ kind: "wake", thread: "quiet" });
    // Not reported done: the line gives the way that works, not a resolve that is refused.
    expect(lines[0].text).toContain("resolve quiet --done");
    expect(lines[0].text).toContain("Leave it open");
    expect(lines[0].text).toContain("Bygg tjänsteskelett");
    // Told once for this quiet spell, whatever the supervisor does next.
    expect(wakeForQuietThreads(program, records, options)).toEqual([]);
    // Without a coordinator that leads the program nobody is told, and it is told later.
    expect(wakeForQuietThreads(program, [], { ...options, notified: {} })).toEqual([]);
  });

  it("offer the resolve that works: plain for a done thread, --done for a reopened one", () => {
    const done = { state: "done", history: [{ at: "2026-11-20T10:00:00.000Z", state: "done", line: "Shipped" }] };
    expect(quietThreadLine(program, "shipped", "Skeppa", 3, "Shipped", done)).toContain("agents resolve shipped.");
    const reopened = { state: "done", history: [...done.history, { at: "2026-11-21T10:00:00.000Z", state: "reopened", line: "Reopened by coordinator: also iOS", by: "coordinator" }] };
    const line = quietThreadLine(program, "shipped", "Skeppa", 3, "Shipped", reopened);
    expect(line).not.toContain("resolve shipped.");
    expect(line).toContain("reopened after its done by coordinator");
    expect(line).toContain('resolve shipped --done "<what it delivered>"');
  });

  it("say how to resolve it, or to leave it open", () => {
    const line = quietThreadLine(program, "quiet", "Bygg tjänsteskelett", 3, "Halfway there");
    expect(line).toMatch(/^Thread quiet \("Bygg tjänsteskelett"\) has had no activity for 3 days\. Its last report: "Halfway there"\./);
    expect(line).toContain('end your turn with only "·".');
  });
});

describe("a reopened done is not done, for status and resolve alike (feedback 2026-12-02/03)", () => {
  const done = { at: "2026-11-27T10:00:00.000Z", state: "done", line: "Shipped" };
  const reopen = { at: "2026-11-28T10:00:00.000Z", state: "reopened", line: "Reopened by coordinator: also iOS", by: "coordinator" };

  function refusal(run: () => unknown) {
    const written: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { written.push(String(chunk)); return true; });
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    try {
      expect(run).toThrow("exit 2");
    } finally {
      write.mockRestore();
      exit.mockRestore();
    }
    return JSON.parse(written.join("")).error;
  }

  it("agents status says what agents resolve acts on", () => {
    const report = { task: "shipped", state: "done", line: "Shipped", history: [done, reopen] };
    expect(statusRow("shipped", program, report, {}).state).toBe("progress");
    expect(statusRow("shipped", program, { ...report, history: [done] }, {}).state).toBe("done");
  });

  it("a reopen leaves the report at work again, as the supervisor's does", () => {
    newTask("shipped", {}, { state: "done", line: "Shipped", history: [done] });
    recordReopen(program, "shipped", "coordinator", "Reopened by coordinator: also iOS");
    const report = JSON.parse(fs.readFileSync(taskPaths(program, "shipped").reportJSON, "utf8"));
    expect(report.state).toBe("progress");
    expect(report.history.at(-1)).toMatchObject({ state: "reopened", by: "coordinator" });
  });

  it("resolve takes a done as done, and refuses a reopened one with why and the way that works", () => {
    newTask("shipped", {}, { state: "done", line: "Shipped", history: [done] });
    expect(resolveOutcome(program, "shipped", {}, "coordinator")).toEqual({ kind: "done", who: "coordinator" });
    newTask("again", {}, { state: "done", line: "Shipped", history: [done, reopen] });
    const error = refusal(() => resolveOutcome(program, "again", {}, "coordinator"));
    expect(error.code).toBe("outcomeRequired");
    expect(error.message).toContain("reopened after its done by coordinator");
    expect(error.message).toContain("resolve again --done");
    expect(error.message).toContain("--dropped");
    expect(error.message).not.toContain("--propose");
    newTask("never", {}, { state: "progress", line: "Halfway", history: [{ at: "2026-11-27T10:00:00.000Z", state: "progress", line: "Halfway" }] });
    expect(refusal(() => resolveOutcome(program, "never", {}, "coordinator")).message).toContain("last reported progress, not done");
    expect(resolveOutcome(program, "never", { dropped: "not wanted" }, "coordinator")).toEqual({ kind: "dropped", why: "not wanted", who: "coordinator" });
    expect(resolveOutcome(program, "never", { done: "The table is in" }, "coordinator")).toEqual({ kind: "done", why: "The table is in", who: "coordinator" });
  });

  it("an agent never resolves a thread that waits on the user, nor calls one at work done", () => {
    newTask("asks", {}, { state: "done", line: "Shipped", history: [done] });
    appendEntry(recordDir(program, "asks"), { kind: "card", card: "q-1", ask: "question", text: "Light or dark?" });
    for (const params of [{}, { done: "Shipped" }, { "replaced-by": "asks-too" }]) {
      expect(refusal(() => resolveOutcome(program, "asks", params, "coordinator")).code).toBe("waitsOnUser");
    }
    expect(resolveOutcome(program, "asks", { dropped: "They chose neither" }, "coordinator").kind).toBe("dropped");
    expect(resolveOutcome(program, "asks", {}, "user").kind).toBe("done");
    newTask("busy", {}, { state: "progress", line: "Halfway" });
    appendRun(recordDir(program, "busy"), { id: "r-1", agent: "claude", start: "fresh", startedAt: new Date().toISOString() });
    appendEntry(recordDir(program, "busy"), { kind: "turn", run: "r-1", phase: "start" });
    expect(refusal(() => resolveOutcome(program, "busy", { done: "Half of it" }, "coordinator")).code).toBe("threadWorks");
  });
});

describe("every thread keeps the project's memory (M1)", () => {
  it("is told so in WORKER.md, and never to change the screen", () => {
    const text = workerGuideLines(program, "agents-app-control").join("\n");
    expect(text).toContain("## Project memory");
    expect(text).toContain(path.join(program, "MEMORY.md"));
    expect(text).toContain("memory add");
    expect(text).toMatch(/in the user's language:/);
    expect(text).not.toMatch(/open a file or preview for the user, split a pane/);
  });

  it("keeps lasting facts out of task reports: the fact itself, pointers only to kept documents", () => {
    const text = workerGuideLines(program, "agents-app-control").join("\n");
    expect(text).toMatch(/Write the fact itself, not where to find it/);
    expect(text).toMatch(/never to a task's folder or report\.md/);
    expect(text).toMatch(/never the only place a\s+lasting\s+fact\s+is\s+written/);
    fs.writeFileSync(path.join(program, "MEMORY.md"), "x".repeat(9000));
    const reminder = memoryReminder(program) ?? "";
    expect(reminder).toMatch(/repository's document/);
    expect(reminder).toMatch(/Never move a fact into a task's report\.md/);
  });
});

describe("a design task follows the design steps (2026-12-19)", () => {
  it("points WORKER.md at the agents-coordinator skill's design.md when the app's skills are there", () => {
    const skills = fs.mkdtempSync(path.join(os.tmpdir(), "design-skills-"));
    const saved = process.env.AGENTS_APP_SKILL_DIR;
    try {
      fs.mkdirSync(path.join(skills, "agents-next"));
      fs.writeFileSync(path.join(skills, "agents-next", "SKILL.md"), "# Agents Next\n");
      process.env.AGENTS_APP_SKILL_DIR = path.join(skills, "agents-next");
      expect(workerGuideLines(program, "agents-app-control").join("\n")).not.toContain("## Design tasks");
      fs.mkdirSync(path.join(skills, "agents-coordinator"));
      fs.writeFileSync(path.join(skills, "agents-coordinator", "design.md"), "# Design first\n");
      const text = workerGuideLines(program, "agents-app-control").join("\n");
      expect(text).toContain("## Design tasks");
      expect(text).toContain(path.join(skills, "agents-coordinator", "design.md"));
      expect(text).toMatch(/Build nothing until they pick/);
      expect(text).not.toContain("design-page.html");
    } finally {
      if (saved === undefined) delete process.env.AGENTS_APP_SKILL_DIR;
      else process.env.AGENTS_APP_SKILL_DIR = saved;
      fs.rmSync(skills, { recursive: true, force: true });
    }
  });
});

describe("a design ask that comes as a message follows the design steps too (Peter, 2026-12-21)", () => {
  it("covers asks later in a task, names the starter page, and says options in Markdown are no proposal", () => {
    const skills = fs.mkdtempSync(path.join(os.tmpdir(), "design-skills-"));
    const saved = process.env.AGENTS_APP_SKILL_DIR;
    try {
      fs.mkdirSync(path.join(skills, "agents-next"));
      fs.writeFileSync(path.join(skills, "agents-next", "SKILL.md"), "# Agents Next\n");
      fs.mkdirSync(path.join(skills, "agents-coordinator"));
      fs.writeFileSync(path.join(skills, "agents-coordinator", "design.md"), "# Design first\n");
      fs.writeFileSync(path.join(skills, "agents-coordinator", "design-page.html"), "<!doctype html>\n");
      process.env.AGENTS_APP_SKILL_DIR = path.join(skills, "agents-next");
      const text = workerGuideLines(program, "agents-app-control").join("\n");
      expect(text).toMatch(/a message later in your task/);
      expect(text).toMatch(/read them again each time/);
      expect(text).toContain(`start from ${path.join(skills, "agents-coordinator", "design-page.html")}`);
      expect(text).toMatch(/Options in a post or a\nMarkdown file are not a proposal/);
    } finally {
      if (saved === undefined) delete process.env.AGENTS_APP_SKILL_DIR;
      else process.env.AGENTS_APP_SKILL_DIR = saved;
      fs.rmSync(skills, { recursive: true, force: true });
    }
  });
});

describe("a thread posts only what is for the user (Peter, 2026-12-16)", () => {
  it("is told to end a turn that only moves the work along quietly, and never to post its report again", () => {
    const text = workerGuideLines(program, "agents-app-control").join("\n");
    expect(text).not.toMatch(/Every turn of yours ends with a post/);
    expect(text).not.toMatch(/never instead of it/);
    expect(text).toMatch(/posts nothing: it ends with only "·" as its text/);
    expect(text).toMatch(/Never post your report again in other words/);
    expect(text).toMatch(/report\s+done or blocked, the user needs it too/);
  });
});
