import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecordSession } from "../record-host/session.js";
import { RecordStore } from "../record-host/store.js";
import { appendEntry, appendRun, liveEntries, readRecord, readRecordEnd, recordDir, rowLine } from "./record.js";
import { writeFileAtomic } from "./program.js";
import { recordThreadStates, wantRecord, watchStep, type Watched } from "./record-watch.js";

let program: string;
beforeEach(() => {
  program = fs.mkdtempSync(path.join(os.tmpdir(), "record-short-"));
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Lamps", folder: program }));
});
afterEach(() => fs.rmSync(program, { recursive: true, force: true }));

const RESOLVED = "2026-12-20T12:00:00.000Z";

function thread(task: string, resolved?: string): string {
  const dir = recordDir(program, task);
  fs.mkdirSync(dir, { recursive: true });
  meta(dir, task, resolved);
  appendRun(dir, { id: `r-${task}`, agent: "claude", start: "fresh", startedAt: "2026-12-20T10:00:01.000Z", endedAt: "2026-12-20T11:00:00.000Z" });
  appendEntry(dir, { kind: "turn", run: `r-${task}`, phase: "start" });
  appendEntry(dir, { kind: "post", run: `r-${task}`, text: `The ${task} is in. It turns on at dusk.` });
  appendEntry(dir, { kind: "turn", run: `r-${task}`, phase: "end", outcome: "ok" });
  if (resolved) appendEntry(dir, { kind: "resolved", who: "coordinator", at: resolved });
  return dir;
}

function meta(dir: string, task: string, resolved?: string): void {
  fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ title: `Fix the ${task}`, createdAt: "2026-12-20T10:00:00.000Z", ...(resolved ? { resolved } : {}) }));
}

/** A host over the project: its store, its answers, and the lines each step told. */
function host() {
  const store = new RecordStore(program);
  const seen = new Map<string, Watched>();
  const asked = new Set<string>();
  const told: Array<Record<string, unknown>> = [];
  const step = () => { for (const line of watchStep(program, seen, { entries: true, tail: 120, asked })) { told.push(line); store.take(JSON.parse(JSON.stringify(line))); } };
  const session = new RecordSession(program, store, { want: wantRecord(seen, asked, step) });
  const types = (record: string) => told.filter((line) => line.record === record).map((line) => line.type);
  return { store, session, step, told, types };
}

describe("a resolved thread told in short", () => {
  it("gives its row whole, and none of its entries", () => {
    thread("lamp", RESOLVED);
    thread("clock");
    const { step, types, store, told } = host();
    step();
    expect(types("lamp")).toEqual(["meta", "runs", "state"]);
    expect(types("clock")).toContain("entry");
    const row = (store.threads("Lamps").threads as Array<Record<string, unknown>>).find((each) => each.task === "lamp");
    expect(row).toEqual({ task: "lamp", title: "Fix the lamp", mark: "resolved", line: "The lamp is in.", at: RESOLVED, startedAt: "2026-12-20T10:00:00.000Z", agent: "claude", run: "r-lamp" });
    told.length = 0;
    step();
    expect(told).toEqual([]);
  });

  it("is read whole when its page is asked for, before the answer", async () => {
    thread("lamp", RESOLVED);
    const { step, session, types } = host();
    step();
    const reply = await session.handle({ op: "page", record: "lamp" });
    expect(reply.page).toMatchObject({ state: "resolved", title: "Fix the lamp" });
    expect((reply.page as { entries: Array<{ kind: string }> }).entries.map((entry) => entry.kind)).toEqual(["turn", "post", "turn", "resolved"]);
    // It stays whole: what comes next reaches the page.
    appendEntry(recordDir(program, "lamp"), { kind: "message", from: "user", text: "One more thing" });
    step();
    expect(types("lamp").at(-1)).toBe("entry");
  });

  it("is whole again when it is reopened, and short when an open one is resolved", () => {
    const dir = thread("lamp", RESOLVED);
    const clock = thread("clock");
    const { step, store, types, told } = host();
    step();
    meta(dir, "lamp");
    appendEntry(dir, { kind: "reopened", who: "user" });
    fs.utimesSync(path.join(dir, "task.json"), new Date(), new Date(Date.now() + 5000));
    step();
    expect(types("lamp")).toContain("entry");
    expect(store.records.get("lamp")?.state).not.toBe("resolved");
    expect(store.records.get("lamp")?.resolvedAt).toBeUndefined();
    told.length = 0;
    meta(clock, "clock", RESOLVED);
    fs.utimesSync(path.join(clock, "task.json"), new Date(), new Date(Date.now() + 5000));
    step();
    expect(types("clock")).toEqual(["meta", "runs", "state"]);
    expect(store.records.get("clock")).toMatchObject({ state: "resolved", resolvedAt: RESOLVED });
    fs.rmSync(clock, { recursive: true });
    step();
    expect(told.at(-1)).toEqual({ type: "removed", record: "clock" });
  });
});

describe("a resolved thread nothing is written in", () => {
  it("is not read again, and what is written in it is seen at the next look", () => {
    const dir = thread("lamp", RESOLVED);
    const { step, store, types, told } = host();
    step();
    told.length = 0;
    const read = vi.spyOn(fs, "readFileSync");
    const looked = vi.spyOn(fs, "existsSync");
    step();
    const inThread = [...read.mock.calls, ...looked.mock.calls].filter(([file]) => String(file).startsWith(dir));
    vi.restoreAllMocks();
    expect(inThread).toEqual([]);
    expect(told).toEqual([]);
    appendEntry(dir, { kind: "post", text: "The bulb was changed too." });
    step();
    expect(types("lamp")).toContain("state");
    writeFileAtomic(path.join(dir, "task.json"), JSON.stringify({ title: "Fix the lamp", createdAt: "2026-12-20T10:00:00.000Z" }));
    appendEntry(dir, { kind: "reopened", who: "user" });
    step();
    expect(types("lamp")).toContain("entry");
    expect(store.records.get("lamp")?.state).not.toBe("resolved");
  });

  it("is seen within ten seconds when a file was changed in place, by hand", () => {
    const dir = thread("lamp", RESOLVED);
    const { step, told } = host();
    step();
    told.length = 0;
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ title: "Lamp in the hall", resolved: RESOLVED }));
    vi.useFakeTimers({ now: Date.now() + 11_000 });
    try { step(); } finally { vi.useRealTimers(); }
    expect(told.length).toBeGreaterThan(0);
  });

  it("keeps its place in the thread list until something is written", () => {
    const dir = thread("lamp", RESOLVED);
    expect(recordThreadStates(program)[0].state).toBe("resolved");
    expect(recordThreadStates(program)[0].state).toBe("resolved");
    writeFileAtomic(path.join(dir, "task.json"), JSON.stringify({ title: "Fix the lamp" }));
    appendEntry(dir, { kind: "reopened", who: "user" });
    expect(recordThreadStates(program)[0].state).not.toBe("resolved");
  });
});

describe("the end of a record", () => {
  it("gives the row line the whole record gives", () => {
    const dir = thread("lamp");
    for (let index = 0; index < 60; index += 1) appendEntry(dir, { kind: "post", text: `Lamp ${index} är tänd. ${"å".repeat(200)}` });
    expect(readRecordEnd(dir, 2000).length).toBeLessThan(10);
    expect(rowLine(readRecordEnd(dir, 2000))).toBe(rowLine(readRecord(dir)));
  });

  it("is the whole record when its last entries hold no post, or a cut", () => {
    const dir = thread("lamp");
    const from = appendEntry(dir, { kind: "post", text: "Wrong lamp." });
    for (let index = 0; index < 30; index += 1) appendEntry(dir, { kind: "message", from: "coordinator", text: "x".repeat(200) });
    expect(readRecordEnd(dir, 1000)).toEqual(readRecord(dir));
    appendEntry(dir, { kind: "deleted", from: from.id, who: "user" } as never);
    expect(rowLine(liveEntries(readRecordEnd(dir, 1000)))).toBe("The lamp is in.");
  });
});
