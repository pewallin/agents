import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliveryFile } from "./delivery.js";
import { queueNames, readQueued } from "./messages.js";
import { COORDINATOR_ANSWER_PATIENCE_MS } from "./processes.js";
import { readJSON, taskPaths } from "./program.js";
import { appendEntry, recordDir } from "./record.js";
import { stalledMs } from "./stalled.js";
import type { SupervisorTick } from "./supervisor-tick.js";
import { followWorkers, TURN_END_TICKS } from "./supervisor-workers.js";
import type { PaneRecord, TaskReport, TrackedWorker } from "./types.js";

const LEAD = "lead-uuid";
const START = Date.parse("2026-12-01T12:00:00Z");
const ago = (ms: number) => new Date(START - ms).toISOString();

describe("what the supervisor does with a worker, a tick at a time", () => {
  let program: string;
  let workers: Map<string, TrackedWorker>;
  let notified: Record<string, any>;
  let record: PaneRecord;

  beforeEach(() => {
    program = fs.mkdtempSync(path.join(os.tmpdir(), "workers-"));
    workers = new Map();
    notified = {};
    // A tmux that says yes and notes what it was asked: none of these panes is a real one.
    const bin = path.join(program, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\necho "$@" >> '${program}/tmux.log'\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    record = {
      paneID: "%999999", sessionName: "", sessionID: "", windowID: "", windowName: "", uuid: "w-uuid", parent: LEAD, task: "till", role: "worker", program,
      reportState: "progress", reportAt: 0, tabOf: "", currentCommand: "cat", inMode: false, dead: false, panePid: 0, title: "The till",
    };
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(program, { recursive: true, force: true });
  });

  async function tick(status: string | undefined, { now = START, text = "", records = [record] }: { now?: number; text?: string; records?: PaneRecord[] } = {}) {
    const look: SupervisorTick = {
      program, now, records, programWorkers: records, statuses: new Map(), statusOf: () => status, panes: new Map([[record.paneID, { text }]]), workers, notified, notifiedChanged: false,
    };
    await followWorkers(look);
    return look;
  }
  function writeReport(history: TaskReport["history"], state: string) {
    const files = taskPaths(program, "till");
    fs.mkdirSync(files.dir, { recursive: true });
    fs.writeFileSync(files.reportJSON, JSON.stringify({ task: "till", state, history }));
    record.reportState = state;
  }
  const report = () => readJSON<TaskReport>(taskPaths(program, "till").reportJSON, {});
  const told = () => queueNames(program, LEAD, ".txt").map(name => readQueued(path.join(program, ".queue", LEAD, name))?.text || "");

  it("takes a turn for ended only once the agent has stood at its prompt a few ticks", async () => {
    await tick("working");
    await tick("idle");
    expect(workers.get("w-uuid")?.status).toBe("working");
    await tick("working");
    expect(workers.get("w-uuid")?.promptTicks).toBe(0);
    for (let n = 0; n < TURN_END_TICKS; n += 1) await tick("idle");
    expect(workers.get("w-uuid")?.status).toBe("idle");
    // A state nobody can tell changes nothing.
    await tick(undefined);
    expect(workers.get("w-uuid")?.status).toBe("idle");
  });

  it("reopens a done thread for work that came after it, and lets its done stand when the round brings no report", async () => {
    writeReport([{ at: ago(60_000), state: "done", line: "The till works" }], "done");
    fs.mkdirSync(path.dirname(deliveryFile(program, "w-uuid")), { recursive: true });
    fs.writeFileSync(deliveryFile(program, "w-uuid"), JSON.stringify({ deliveredAt: ago(1000) }));
    await tick("working");
    expect(report().state).toBe("progress");
    expect(report().history?.map(entry => entry.state)).toEqual(["done", "reopened"]);
    for (let n = 0; n < TURN_END_TICKS; n += 1) await tick("idle", { now: START + 60_000 });
    expect(report().state).toBe("done");
    expect(report().history?.map(entry => entry.state)).toEqual(["done", "reopened", "stands"]);
    const set = fs.readFileSync(path.join(program, "tmux.log"), "utf8").match(/@agents_report_state \S+/g);
    expect(set).toEqual(["@agents_report_state progress", "@agents_report_state done"]);
    expect(told()).toEqual([]);
  });

  it("tells the coordinator that holds a done, once, when it stands without another report", async () => {
    writeReport([{ at: ago(60_000), state: "done", line: "The till works" }], "done");
    const file = taskPaths(program, "till").reportJSON;
    fs.writeFileSync(file, JSON.stringify({ ...report(), held: true }));
    const dir = recordDir(program, "till");
    // The turn that reported, over before the words that waited begin theirs.
    appendEntry(dir, { kind: "turn", run: "r", phase: "start" }, new Date(START - 90_000));
    appendEntry(dir, { kind: "turn", run: "r", phase: "end", outcome: "ok" }, new Date(START - 50_000));
    await tick("working");
    for (let n = 0; n < TURN_END_TICKS; n += 1) await tick("idle");
    expect(told()).toEqual([]);
    appendEntry(dir, { kind: "turn", run: "r", phase: "start" }, new Date(START - 40_000));
    await tick("working");
    appendEntry(dir, { kind: "turn", run: "r", phase: "end", outcome: "ok" }, new Date(START - 10_000));
    for (let n = 0; n < TURN_END_TICKS + 2; n += 1) await tick("idle");
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain("Worker till is done: it took the words that still waited for it");
    expect(report().held).toBeUndefined();
  });

  it("leaves a done alone when the agent only works on after it", async () => {
    writeReport([{ at: ago(1000), state: "done", line: "The till works" }], "done");
    await tick("working");
    expect(report().history?.map(entry => entry.state)).toEqual(["done"]);
  });

  it("tells the coordinator once of a silence, and takes that back when the agent moves again", async () => {
    await tick("working", { text: "Reading" });
    const late = START + stalledMs() + 1000;
    expect((await tick("working", { text: "Reading", now: late })).notifiedChanged).toBe(true);
    expect((await tick("working", { text: "Reading", now: late + 2000 })).notifiedChanged).toBe(false);
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain("till");
    await tick("working", { text: "Writing", now: late + 4000 });
    expect(told()).toEqual([]);
  });

  it("tells the coordinator once of a choice in the pane, and takes that back when it is answered", async () => {
    await tick("working");
    await tick("attention");
    await tick("attention");
    expect(told()).toHaveLength(1);
    await tick("working");
    expect(told()).toEqual([]);
  });

  it("does not wake the coordinator for what the worker asks the user with its own question tool", async () => {
    await tick("working");
    appendEntry(recordDir(program, "till"), { kind: "card", card: "q-1", ask: "question", run: "run-1", native: true, text: "Which font?" });
    await tick("attention");
    expect(told()).toEqual([]);
  });

  it("calls a worker blocked when its coordinator leaves its question unanswered", async () => {
    writeReport([{ at: ago(0), state: "ask-coordinator", line: "Which branch?" }], "ask-coordinator");
    await tick("idle", { now: START + COORDINATOR_ANSWER_PATIENCE_MS });
    expect(report().state).toBe("ask-coordinator");
    await tick("idle", { now: START + COORDINATOR_ANSWER_PATIENCE_MS + 1000 });
    expect(report().state).toBe("blocked");
  });

  it("goes on with the others when a pane closes in the middle of its look", async () => {
    // Listed as the tick began, and gone when something is set on it.
    fs.writeFileSync(path.join(program, "bin", "tmux"), "#!/bin/sh\necho \"can't find pane\" >&2\nexit 1\n", { mode: 0o755 });
    fs.mkdirSync(taskPaths(program, "till").dir, { recursive: true });
    fs.writeFileSync(taskPaths(program, "till").meta, JSON.stringify({ title: "The till" }));
    writeReport([{ at: ago(60_000), state: "blocked", line: "No key" }], "blocked");
    fs.mkdirSync(path.dirname(deliveryFile(program, "w-uuid")), { recursive: true });
    fs.writeFileSync(deliveryFile(program, "w-uuid"), JSON.stringify({ deliveredAt: ago(1000) }));
    const other = { ...record, paneID: "%999998", uuid: "other-uuid", task: "stock", reportState: "progress" };
    await tick("working", { records: [{ ...record, title: "" }, other] });
    expect(report().state).toBe("progress");
    expect([...workers].map(([uuid, worker]) => [uuid, worker.status])).toEqual([["w-uuid", "working"], ["other-uuid", "working"]]);
  });

  it("forgets a worker whose pane went, with what its coordinator was still to hear of it", async () => {
    await tick("attention");
    expect(told()).toHaveLength(1);
    await tick(undefined, { records: [] });
    expect(workers.size).toBe(0);
    expect(told()).toEqual([]);
  });
});
