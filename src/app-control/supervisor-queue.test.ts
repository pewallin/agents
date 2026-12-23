import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliveryFile, type WatchedScreen } from "./delivery.js";
import { queueNames, readQueued, RIDER_SUFFIX } from "./messages.js";
import { readJSON } from "./program.js";
import { readRecord, readRuns, recordDir } from "./record.js";
import { emptyQueues, queuedAddresses } from "./supervisor-queue.js";
import type { SupervisorTick } from "./supervisor-tick.js";
import type { PaneRecord, QueuedMessage } from "./types.js";

const LEAD = "lead-uuid";
const PANE = "%999999";

describe("the queues the supervisor empties", () => {
  let program: string;
  let record: PaneRecord;
  let panes: Map<string, WatchedScreen>;

  beforeEach(() => {
    program = fs.mkdtempSync(path.join(os.tmpdir(), "queue-"));
    panes = new Map([[PANE, { text: "> ", hash: "h", stableTicks: 3 }]]);
    record = {
      paneID: PANE, sessionName: "", sessionID: "", windowID: "", windowName: "", uuid: "w-uuid", parent: LEAD, task: "till", role: "worker", program,
      reportState: "progress", reportAt: 0, tabOf: "", currentCommand: "cat", inMode: false, dead: false, panePid: 0, title: "The till",
    };
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    // A tmux that says yes and notes what it was asked: none of these panes is a real one.
    const bin = path.join(program, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\necho "$@" >> '${program}/tmux.log'\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(program, { recursive: true, force: true });
  });

  function queue(uuid: string, name: string, entry: Partial<QueuedMessage> = {}) {
    fs.mkdirSync(path.join(program, ".queue", uuid), { recursive: true });
    fs.mkdirSync(path.join(program, ".run", "messages"), { recursive: true });
    fs.writeFileSync(path.join(program, ".run", "messages", `${name}.json`), JSON.stringify({ id: name, state: "queued" }));
    fs.writeFileSync(path.join(program, ".queue", uuid, `1-${name}.txt`), JSON.stringify({ id: name, summary: "Message", text: "Go on", event: { kind: "message" }, ...entry }));
  }
  function threadRecord() {
    fs.mkdirSync(recordDir(program, "till"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "till"), "conversation.jsonl"), "");
    fs.writeFileSync(path.join(recordDir(program, "till"), "runs.jsonl"), `${JSON.stringify({ id: "r1", uuid: "w-uuid", startedAt: "2026-12-01T12:00:00Z", endedAt: "2026-12-01T12:10:00Z" })}\n`);
  }
  function tick(records: PaneRecord[], status?: string) {
    const targets = queuedAddresses(program).map(uuid => ({ uuid, record: records.find(candidate => candidate.uuid === uuid) }));
    return emptyQueues({
      program, now: Date.now(), records, programWorkers: records, statuses: new Map(), statusOf: () => status, panes, workers: new Map(), notified: {}, notifiedChanged: false,
    } satisfies SupervisorTick, targets, () => undefined);
  }
  const state = (id: string) => readJSON<{ state?: string }>(path.join(program, ".run", "messages", `${id}.json`), {}).state;
  const waiting = (uuid: string) => queueNames(program, uuid, ".txt");

  it("hold a line while the agent works, and say why it waits", async () => {
    queue("w-uuid", "m-1");
    expect(await tick([record], "working")).toBe(1);
    expect(waiting("w-uuid")).toHaveLength(1);
    expect(readJSON<{ waiting?: string }>(deliveryFile(program, "w-uuid"), {}).waiting).toMatch(/is working, not waiting at its prompt/);
  });

  it("leave what is for a coordinator on another computer to the runner that sends it there", async () => {
    queue("coordinator", "m-1", { event: { kind: "wake", thread: "till" } });
    fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", runsFor: "http://studio/p/shop" }));
    expect(await tick([record], "idle")).toBe(0);
    expect(waiting("coordinator")).toHaveLength(1);
    // Kept here, it is this computer's to deliver or to say that it could not.
    fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop" }));
    await tick([record], "idle");
    expect(waiting("coordinator")).toHaveLength(0);
  });

  it("hold a line while the screen still changes", async () => {
    queue("w-uuid", "m-1");
    panes.set(PANE, { text: "> ", hash: "h", stableTicks: 1 });
    expect(await tick([record], "idle")).toBe(1);
    expect(waiting("w-uuid")).toHaveLength(1);
  });

  it("type a line into an agent at its prompt, the user's words before what agents sent", async () => {
    queue("w-uuid", "m-1", { text: "From the coordinator" });
    queue("w-uuid", "m-2", { text: "From the user", event: { kind: "message", from: "user" } });
    expect(await tick([record], "idle")).toBe(1);
    expect(waiting("w-uuid").map(name => readQueued(path.join(program, ".queue", "w-uuid", name))?.text)).toEqual(["From the coordinator"]);
    expect(readJSON(deliveryFile(program, "w-uuid"), {})).toMatchObject({ byUser: true });
    expect(panes.get(PANE)?.deliveredAt).toBeGreaterThan(0);
    // The next goes in once the pane has taken this one.
    expect(await tick([record], "idle")).toBe(1);
    panes.get(PANE)!.deliveredAt = Date.now() - 11_000;
    expect(await tick([record], "idle")).toBe(0);
    expect(waiting("w-uuid")).toEqual([]);
  });

  it("type the user's next words once the agent began on the last line, and let what agents send gather", async () => {
    const begun = { text: "> ", hash: "h", stableTicks: 3, deliveredAt: Date.now() - 4_000, begunAt: Date.now() - 2_000 };
    panes.set(PANE, { ...begun });
    queue("w-uuid", "m-1", { text: "From the coordinator" });
    expect(await tick([record], "idle")).toBe(1);
    queue("w-uuid", "m-2", { text: "From the user", event: { kind: "message", from: "user" } });
    expect(await tick([record], "idle")).toBe(1);
    expect(waiting("w-uuid").map(name => readQueued(path.join(program, ".queue", "w-uuid", name))?.text)).toEqual(["From the coordinator"]);
  });

  it("set lines aside whose pane went and that no record has", async () => {
    queue("w-uuid", "m-1");
    expect(await tick([])).toBe(0);
    expect(state("m-1")).toBe("undelivered");
    expect(fs.readdirSync(path.join(program, ".queue", ".undelivered"))).toEqual(["w-uuid-1-m-1.txt"]);
  });

  it("set a thread's lines aside when nothing runs it and no agent is chosen, without its old start and reminders", async () => {
    threadRecord();
    queue("w-uuid", "m-1");
    queue("w-uuid", "m-2", { event: { kind: "start" } });
    queue("w-uuid", "m-3", { summary: "Reminder", event: { kind: "note" } });
    expect(await tick([])).toBe(0);
    expect(state("m-1")).toBe("undelivered");
    expect(fs.readdirSync(path.join(program, ".queue", ".undelivered"))).toEqual(["w-uuid-1-m-1.txt"]);
    expect(fs.readdirSync(path.join(program, ".queue", "w-uuid"))).toEqual([]);
  });

  it("keep a note for a coordinator that rests until it is due, and the supervisor with it", async () => {
    fs.mkdirSync(recordDir(program), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program), "conversation.jsonl"), "");
    fs.writeFileSync(path.join(recordDir(program), "runs.jsonl"), `${JSON.stringify({ id: "r1", uuid: LEAD, startedAt: "2026-12-01T12:00:00Z", endedAt: "2026-12-01T12:10:00Z" })}\n`);
    fs.mkdirSync(path.join(program, ".queue", LEAD), { recursive: true });
    const note = path.join(program, ".queue", LEAD, `1-m-1${RIDER_SUFFIX}`);
    fs.writeFileSync(note, JSON.stringify({ id: "m-1", summary: "Note", text: "Halfway", due: Date.now() + 60_000, event: { kind: "note" } }));
    expect(await tick([])).toBeGreaterThan(0);
    expect(fs.existsSync(note)).toBe(true);
  });

  it("start the thread's agent again for what it asked to be told, and not for a note", async () => {
    threadRecord();
    fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ workers: { agent: "sh -c true" } }));
    queue("w-uuid", "m-1", { event: { kind: "note" } });
    await tick([]);
    expect(state("m-1")).toBe("undelivered");
    expect(readRuns(recordDir(program, "till"))).toHaveLength(1);
    queue("w-uuid", "m-2", { starts: true, event: { kind: "note" } });
    await tick([]);
    // The tmux here starts nothing: that it was tried is what counts.
    expect(readRecord(recordDir(program, "till")).length + readRuns(recordDir(program, "till")).length).toBeGreaterThan(1);
  });

  it("start the thread's agent for what a killed send left for it, and keep it while none can start", async () => {
    threadRecord();
    fs.writeFileSync(path.join(recordDir(program, "till"), "task.json"), "{}");
    queue("thread.till", "m-1", { event: { kind: "message", from: "user" } });
    await tick([]);
    expect(waiting("thread.till")).toHaveLength(1);
    expect(state("m-1")).toBe("queued");
    fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ workers: { agent: "sh -c true" } }));
    await tick([]);
    expect(readRecord(recordDir(program, "till")).length + readRuns(recordDir(program, "till")).length).toBeGreaterThan(1);
  });

  it("start no agent once more for a message three agents went with, and keep it for the next one", async () => {
    threadRecord();
    fs.writeFileSync(path.join(recordDir(program, "till"), "task.json"), "{}");
    fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ workers: { agent: "sh -c true" } }));
    queue("w-uuid", "m-1", { tries: 3, event: { kind: "message", from: "user" } });
    expect(await tick([])).toBe(0);
    expect(readRuns(recordDir(program, "till"))).toHaveLength(1);
    expect(waiting("thread.till")).toHaveLength(1);
    expect(await tick([])).toBe(0);
    expect(state("m-1")).toBe("queued");
    expect(readRuns(recordDir(program, "till"))).toHaveLength(1);
  });

  it("start no agent for a watch left behind by a thread that was resolved", async () => {
    threadRecord();
    fs.writeFileSync(path.join(recordDir(program, "till"), "conversation.jsonl"), `${JSON.stringify({ kind: "resolved", id: "e1", at: "2026-12-01T12:20:00Z", by: "user" })}\n`);
    fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ workers: { agent: "sh -c true" } }));
    queue("w-uuid", "m-1", { starts: true, event: { kind: "note" } });
    expect(await tick([])).toBe(0);
    expect(state("m-1")).toBe("undelivered");
    expect(readRuns(recordDir(program, "till"))).toHaveLength(1);
  });

  it("are gone once empty", async () => {
    fs.mkdirSync(path.join(program, ".queue", "w-uuid"), { recursive: true });
    expect(await tick([record], "idle")).toBe(0);
    expect(queuedAddresses(program)).toEqual([]);
  });
});
