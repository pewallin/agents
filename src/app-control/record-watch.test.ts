import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { alwaysAllow, forget, ruleHash } from "../approvals/always.js";
import { appendEntry, appendRun, recordDir, updateRun, writeSteps } from "./record.js";
import { NO_AGENT_MS } from "../record-work.js";
import { recordThreads, runWatch, watchSessionStep, watchStep } from "./record-watch.js";

let program: string;
// The machine's own Kiro settings (its engine, its default model) are not read: HOME is the test's.
const realHome = process.env.HOME;
beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "record-watch-")); process.env.HOME = program; });
afterEach(() => { process.env.HOME = realHome; fs.rmSync(program, { recursive: true, force: true }); });

describe("agents watch", () => {
  it("starts with each record's state, then streams new entries, states and step lists", () => {
    appendEntry(recordDir(program), { kind: "message", from: "user", text: "Bygg det" });
    fs.mkdirSync(recordDir(program, "a"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "a"), "task.json"), JSON.stringify({ title: "Bygg parsern", createdAt: "2026-12-13T10:00:00.000Z" }));
    appendEntry(recordDir(program, "a"), { kind: "post", text: "Jag börjar. Det tar en stund." });
    const seen = new Map();
    const lines = (step: ReturnType<typeof watchStep>) => step.filter((line) => line.type !== "settings" && line.type !== "seen");
    expect(lines(watchStep(program, seen))).toEqual([
      { type: "state", record: "coordinator", state: "working" },
      { type: "meta", record: "a", title: "Bygg parsern", createdAt: "2026-12-13T10:00:00.000Z" },
      { type: "state", record: "a", state: "idle", line: "Jag börjar.", title: "Bygg parsern" },
    ]);
    expect(lines(watchStep(program, seen))).toEqual([]);
    const card = appendEntry(recordDir(program, "a"), { kind: "card", card: "q1", ask: "question", text: "Postgres eller SQLite?" });
    writeSteps(recordDir(program, "a"), ["Läs", "Bygg"], 1);
    const next = lines(watchStep(program, seen));
    expect(next).toEqual([
      // The project's chat shows it too (asked-in-project.ts).
      { type: "entry", record: "coordinator", entry: expect.objectContaining({ kind: "asked", task: "a", card: "q1", text: "Postgres eller SQLite?" }) },
      { type: "entry", record: "a", entry: card },
      { type: "state", record: "a", state: "needs-you", line: "Postgres eller SQLite?", title: "Bygg parsern" },
      { type: "steps", record: "a", steps: expect.objectContaining({ steps: ["Läs", "Bygg"], done: 1 }) },
    ]);
  });

  it("says a thread stopped working when its subagent ended, and when a message taken mid-turn waited long enough", () => {
    const dir = recordDir(program, "a");
    fs.mkdirSync(dir, { recursive: true });
    appendRun(dir, { id: "r1", agent: "claude", start: "fresh", startedAt: new Date().toISOString() });
    appendEntry(dir, { kind: "message", from: "user", text: "Bygg" });
    appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
    const seen = new Map();
    const states = () => watchStep(program, seen).filter((line) => line.type === "state" && line.record === "a").map((line) => (line as { state: string }).state);
    expect(states()).toEqual(["working"]);
    // Its subagent went without its turn's end: only runs.jsonl changes.
    updateRun(dir, "r1", { endedAt: new Date().toISOString() });
    expect(states()).toEqual(["idle"]);
    // A message written in a turn, which that turn took: working only for a while after it ended.
    appendRun(dir, { id: "r2", agent: "claude", start: "continued", startedAt: new Date().toISOString() });
    appendEntry(dir, { kind: "turn", run: "r2", phase: "start" });
    appendEntry(dir, { kind: "message", from: "user", text: "och testa" });
    appendEntry(dir, { kind: "turn", run: "r2", phase: "end", outcome: "ok" });
    expect(states()).toEqual(["working"]);
    expect(states()).toEqual([]);
    vi.useFakeTimers({ now: Date.now() + NO_AGENT_MS + 1_000, toFake: ["Date"] });
    onTestFinished(() => vi.useRealTimers());
    expect(states()).toEqual(["idle"]);
  });

  it("streams a thread's new title when it is renamed, and nothing while it is not", () => {
    fs.mkdirSync(recordDir(program, "a"), { recursive: true });
    const task = path.join(recordDir(program, "a"), "task.json");
    fs.writeFileSync(task, JSON.stringify({ title: "Bygg parsern", createdAt: "2026-12-13T10:00:00.000Z" }));
    appendEntry(recordDir(program, "a"), { kind: "post", text: "Jag börjar." });
    const seen = new Map();
    const metas = (step: ReturnType<typeof watchStep>) => step.filter((line) => line.type === "meta");
    expect(metas(watchStep(program, seen))).toEqual([{ type: "meta", record: "a", title: "Bygg parsern", createdAt: "2026-12-13T10:00:00.000Z" }]);
    expect(watchStep(program, seen).filter((line) => line.type !== "settings")).toEqual([]);
    // agents title writes task.json and nothing else: no entry, no new state.
    fs.writeFileSync(task, JSON.stringify({ title: "Bygg parsern för CSV", createdAt: "2026-12-13T10:00:00.000Z" }));
    fs.utimesSync(task, new Date(), new Date(Date.now() + 5000));
    expect(watchStep(program, seen).filter((line) => line.type !== "settings")).toEqual([{ type: "meta", record: "a", title: "Bygg parsern för CSV" }]);
    expect(watchStep(program, seen).filter((line) => line.type !== "settings")).toEqual([]);
    // Written again with the same title (resolved, say): no meta.
    fs.writeFileSync(task, JSON.stringify({ title: "Bygg parsern för CSV", resolved: "2026-12-13T11:00:00.000Z" }));
    fs.utimesSync(task, new Date(), new Date(Date.now() + 10000));
    expect(metas(watchStep(program, seen))).toEqual([]);
  });

  it("says each record's agent, model and effort, and again when the user changes them", () => {
    fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Butik", folder: "/w", agent: "kiro-cli chat", model: "claude-opus-4.5" }));
    fs.mkdirSync(recordDir(program, "a"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "a"), "task.json"), JSON.stringify({ title: "Bygg parsern" }));
    const seen = new Map();
    const settings = (step: ReturnType<typeof watchStep>) => Object.fromEntries(step.filter((line) => line.type === "settings").map((line) => [line.record, line.settings]));
    const first = settings(watchStep(program, seen));
    expect(first.coordinator).toMatchObject({ agent: "kiro-cli chat", name: "Kiro", model: "claude-opus-4.5", from: "coordinator", takes: { model: true, effort: true }, workers: { name: "Kiro", follows: true } });
    expect(first.coordinator.choices.kiro.effort.map((choice: { value: string }) => choice.value)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(first.a).toMatchObject({ agent: "kiro-cli chat", from: "coordinator", follows: true });
    expect(settings(watchStep(program, seen))).toEqual({});
    fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Butik", folder: "/w", agent: "kiro-cli chat", workers: { agent: "codex", effort: "high" } }));
    fs.utimesSync(path.join(program, "program.json"), new Date(), new Date(Date.now() + 5000));
    const next = settings(watchStep(program, seen));
    expect(next.a).toMatchObject({ agent: "codex", name: "Codex", effort: "high", from: "workers", follows: true, takes: { model: true, effort: true } });
    expect(next.coordinator).toMatchObject({ name: "Kiro", workers: { name: "Codex", follows: false } });
    // Kiro on its Auto model takes no effort, and says why.
    expect(next.coordinator.takes).toEqual({ model: true, effort: false });
    expect(next.coordinator.effortWhy).toMatch(/Auto model takes no effort/);
    // Every record says its approval level, even one nobody chose.
    expect(next.coordinator.approvals).toEqual({ value: "ask", levels: [{ value: "ask", name: "Ask" }, { value: "all", name: "Allow all" }] });
    expect(next.a.approvals.value).toBe("agent");
  });

  it("says what the project's agents may always do, and again when that changes", () => {
    const home = process.env.AGENTS_HOME;
    process.env.AGENTS_HOME = path.join(program, "home");
    try {
      fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder: "/w", agent: "claude" }));
      const seen = new Map();
      const allowed = () => watchStep(program, seen).flatMap((line) => (line.type === "settings" && line.record === "coordinator" ? [(line.settings as { allowed: Array<{ title: string }> }).allowed.map(({ title }) => title)] : []));
      expect(allowed()).toEqual([[]]);
      const rule = { kind: "command", value: "npm test" } as const;
      alwaysAllow(program, rule);
      expect(allowed()).toEqual([["npm test"]]);
      expect(allowed()).toEqual([]);
      forget(ruleHash(program, rule));
      expect(allowed()).toEqual([[]]);
    } finally { if (home === undefined) delete process.env.AGENTS_HOME; else process.env.AGENTS_HOME = home; }
  });

  it("lists the levels its agent's sessions offer, and says the one its running session has unless chosen since", () => {
    fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Butik", folder: "/w", agent: "copilot" }));
    const dir = recordDir(program, "a");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ title: "Bygg parsern" }));
    fs.writeFileSync(path.join(dir, "runs.jsonl"), `${JSON.stringify({ id: "r1", agent: "copilot", session: "s1", start: "fresh", startedAt: "2026-12-16T10:00:00Z" })}\n`);
    const sessions = path.join(program, "sessions", "copilot");
    process.env.AGENTS_SESSIONS_DIR = path.join(program, "sessions");
    onTestFinished(() => { delete process.env.AGENTS_SESSIONS_DIR; });
    fs.mkdirSync(sessions, { recursive: true });
    const meta = (current: string) => fs.writeFileSync(path.join(sessions, "s1.meta.json"), JSON.stringify({ opened: { configOptions: [
      { id: "allow_all", name: "Permissions", currentValue: current, options: [{ value: "off", name: "Manual" }, { value: "auto", name: "Assisted" }, { value: "on", name: "Allow All" }] },
    ] } }));
    meta("auto");
    const seen = new Map();
    const settings = (step: ReturnType<typeof watchStep>) => Object.fromEntries(step.filter((line) => line.type === "settings").map((line) => [line.record, line.settings]));
    const first = settings(watchStep(program, seen));
    // Copilot's own names, as its chat view shows them; it runs Assisted though its command says nothing.
    expect(first.a.approvals).toEqual({ value: "auto", levels: [{ value: "off", name: "Manual" }, { value: "auto", name: "Assisted" }, { value: "on", name: "Allow All" }] });
    // Chosen since: its host sets it from the next turn.
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ title: "Bygg parsern", agent: "copilot", approvals: "on" }));
    fs.utimesSync(path.join(dir, "task.json"), new Date(), new Date(Date.now() + 5000));
    expect(settings(watchStep(program, seen)).a.approvals.value).toBe("on");
    // Its session took another since (its chat view): that one.
    meta("off");
    fs.utimesSync(path.join(sessions, "s1.meta.json"), new Date(), new Date(Date.now() + 10_000));
    expect(settings(watchStep(program, seen)).a.approvals.value).toBe("off");
  });

  it("says a record's context and spend, as its host last wrote them", () => {
    fs.mkdirSync(recordDir(program), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program), "usage.json"), JSON.stringify({ run: "r1", tokens: 52000, size: 200000, cost: { amount: 3.2, currency: "credits" }, at: "2026-12-04T10:00:00Z" }));
    const usage = watchStep(program, new Map()).find((line) => line.type === "usage");
    expect(usage).toEqual({ type: "usage", record: "coordinator", usage: { tokens: 52000, size: 200000, cost: { amount: 3.2, currency: "credits" }, run: "r1", at: "2026-12-04T10:00:00Z" } });
  });

  it("lists a project's threads from their records", () => {
    fs.mkdirSync(recordDir(program, "a"), { recursive: true });
    appendEntry(recordDir(program, "a"), { kind: "turn", run: "r1", phase: "start" });
    appendEntry(recordDir(program, "a"), { kind: "turn", run: "r1", phase: "end", outcome: "interrupted", why: "Claude avslutades" });
    appendEntry(recordDir(program, "b"), { kind: "resolved", who: "user" });
    expect(recordThreads(program).map(({ task, state }) => [task, state])).toEqual([["a", "failed"], ["b", "resolved"]]);
    // When each started, which orders Working on the Threads page.
    fs.writeFileSync(path.join(recordDir(program, "a"), "task.json"), JSON.stringify({ createdAt: "2026-12-13T09:00:00.000Z" }));
    expect(recordThreads(program).map(({ task, createdAt }) => [task, createdAt])).toEqual([["a", "2026-12-13T09:00:00.000Z"], ["b", undefined]]);
  });

  it("lists no folder an agent made under tasks/ that is not a thread", () => {
    appendEntry(recordDir(program, "a"), { kind: "post", text: "Klart." });
    fs.mkdirSync(recordDir(program, "_coordinator"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "_coordinator"), "memory-archive.md"), "# Memory\n");
    expect(recordThreads(program).map(({ task }) => task)).toEqual(["a"]);
    expect(watchStep(program, new Map()).some((line) => line.record === "_coordinator")).toBe(false);
  });

  it("says a thread deleted, once, and nothing for a folder it could not read", () => {
    appendEntry(recordDir(program, "a"), { kind: "post", text: "Klart." });
    appendEntry(recordDir(program, "b"), { kind: "post", text: "Klart." });
    const seen = new Map();
    watchStep(program, seen);
    fs.rmSync(recordDir(program, "a"), { recursive: true, force: true });
    expect(watchStep(program, seen).filter((line) => line.type === "removed")).toEqual([{ type: "removed", record: "a" }]);
    expect(watchStep(program, seen).filter((line) => line.type === "removed")).toEqual([]);
    expect(seen.has("b")).toBe(true);
  });

  it("begins with every entry when asked", () => {
    const first = appendEntry(recordDir(program), { kind: "message", from: "user", text: "Hej" });
    expect(watchStep(program, new Map(), { entries: true }).find((line) => line.type === "entry")).toEqual({ type: "entry", record: "coordinator", entry: first });
  });
});

describe("agents watch --session", () => {
  it("streams a subagent's session log as the view's updates, only what is new, a torn line later", () => {
    const root = path.join(program, "sessions");
    const file = path.join(root, "claude", "s-1.jsonl");
    const seen = { offset: 0, rest: "", times: [], started: false };
    expect(watchSessionStep("s-1", seen, root)).toEqual([{ type: "start", session: "s-1", missing: true }]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = (value: Record<string, unknown>) => `${JSON.stringify({ v: 1, ...value })}\n`;
    fs.writeFileSync(file, line({ n: 0, at: "2026-12-03T01:00:00.000Z", kind: "start", harness: "claude", cwd: "/w" })
      + line({ n: 1, at: "2026-12-03T01:00:01.000Z", kind: "user", text: "Hej" }) + '{"v":1,"n":2,"at":"2026-12-03T01:00:02.000Z","ki');
    const first = watchSessionStep("s-1", seen, root);
    expect(first[0]).toEqual({ type: "start", session: "s-1", harness: "claude", cwd: "/w" });
    expect(first[1]).toMatchObject({ type: "updates", updates: [{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hej" } }], ended: false });
    fs.appendFileSync(file, 'nd":"agent","text":"Hallå"}\n' + line({ n: 3, at: "2026-12-03T01:00:03.000Z", kind: "turnEnd" }));
    const next = watchSessionStep("s-1", seen, root);
    expect(next).toEqual([{
      type: "updates", updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hallå" } }],
      times: [{ startedAt: Date.parse("2026-12-03T01:00:01.000Z"), endedAt: Date.parse("2026-12-03T01:00:03.000Z") }], ended: true,
    }]);
    expect(watchSessionStep("s-1", seen, root)).toEqual([]);
  });
});

describe("a resolved thread", () => {
  it("is listed resolved while its task.json says so, also without the entry", () => {
    const dir = recordDir(program, "old");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ title: "Old", resolved: "2026-11-30T10:00:00.000Z" }));
    expect(recordThreads(program).find((thread) => thread.task === "old")?.state).toBe("resolved");
  });
});

describe("a thread its worker reported done", () => {
  it("is said done when only its report changes: the done stands after a turn that added nothing", () => {
    const dir = recordDir(program, "stands");
    fs.mkdirSync(dir, { recursive: true });
    const done = { at: "2026-12-20T10:00:00.000Z", state: "done" };
    const reopened = { at: "2026-12-20T10:01:00.000Z", state: "reopened", by: "supervisor" };
    const report = (state: string, history: unknown[]) => fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify({ state, history }));
    appendEntry(dir, { kind: "post", text: "Klart." });
    report("progress", [done, reopened]);
    fs.utimesSync(path.join(dir, "report.json"), 1, 1);
    const seen = new Map();
    const states = () => watchStep(program, seen).filter((line) => line.type === "state" && line.record === "stands").map((line) => line.state);
    expect(states()).toEqual(["idle"]);
    report("done", [done, reopened, { at: "2026-12-20T10:02:00.000Z", state: "stands", by: "supervisor" }]);
    expect(states()).toEqual(["done"]);
    expect(states()).toEqual([]);
  });
});

describe("a record line with half an emoji", () => {
  it("reaches the app whole: its runs are said with the half as a replacement character", async () => {
    const { wellFormed, wellFormedJSON } = await import("./record.js");
    const cut = "prompt ⛅ 🖥".slice(0, -1);
    expect(wellFormed(cut)).toBe("prompt ⛅ �");
    expect(wellFormed("ok 🖥")).toBe("ok 🖥");
    expect(wellFormedJSON({ why: cut })).not.toMatch(/\\ud[89ab]/);
    fs.writeFileSync(path.join(program, "runs.jsonl"), `${JSON.stringify({ id: "run-1", agent: "copilot", startedAt: "2026-12-07T17:34:54.165Z", why: `copilot ended: ${cut}` })}\n`);
    const lines: string[] = [];
    await runWatch(program, { once: true, write: (line) => lines.push(line) });
    const runs = lines.find((line) => line.includes('"type":"runs"'))!;
    expect(runs).not.toMatch(/\\ud[89ab]/);
    expect(JSON.parse(runs).runs[0].why).toBe("copilot ended: prompt ⛅ �");
    fs.rmSync(program, { recursive: true, force: true });
  });
});
