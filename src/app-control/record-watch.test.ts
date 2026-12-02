import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendEntry, recordDir, writeSteps } from "./record.js";
import { recordThreads, watchStep } from "./record-watch.js";

let program: string;
beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "record-watch-")); });
afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

describe("agents watch", () => {
  it("starts with each record's state, then streams new entries, states and step lists", () => {
    appendEntry(recordDir(program), { kind: "message", from: "user", text: "Bygg det" });
    fs.mkdirSync(recordDir(program, "a"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "a"), "task.json"), JSON.stringify({ title: "Bygg parsern" }));
    appendEntry(recordDir(program, "a"), { kind: "post", text: "Jag börjar. Det tar en stund." });
    const seen = new Map();
    expect(watchStep(program, seen)).toEqual([
      { type: "state", record: "coordinator", state: "working" },
      { type: "meta", record: "a", title: "Bygg parsern" },
      { type: "state", record: "a", state: "idle", line: "Jag börjar.", title: "Bygg parsern" },
    ]);
    expect(watchStep(program, seen)).toEqual([]);
    const card = appendEntry(recordDir(program, "a"), { kind: "card", card: "q1", ask: "question", text: "Postgres eller SQLite?" });
    writeSteps(recordDir(program, "a"), ["Läs", "Bygg"], 1);
    const next = watchStep(program, seen);
    expect(next).toEqual([
      { type: "entry", record: "a", entry: card },
      { type: "state", record: "a", state: "needs-you", line: "Postgres eller SQLite?", title: "Bygg parsern" },
      { type: "steps", record: "a", steps: expect.objectContaining({ steps: ["Läs", "Bygg"], done: 1 }) },
    ]);
  });

  it("lists a project's threads from their records", () => {
    fs.mkdirSync(recordDir(program, "a"), { recursive: true });
    appendEntry(recordDir(program, "a"), { kind: "turn", run: "r1", phase: "start" });
    appendEntry(recordDir(program, "a"), { kind: "turn", run: "r1", phase: "end", outcome: "interrupted", why: "Claude avslutades" });
    appendEntry(recordDir(program, "b"), { kind: "resolved", who: "user" });
    expect(recordThreads(program).map(({ task, state }) => [task, state])).toEqual([["a", "failed"], ["b", "resolved"]]);
  });

  it("begins with every entry when asked", () => {
    const first = appendEntry(recordDir(program), { kind: "message", from: "user", text: "Hej" });
    expect(watchStep(program, new Map(), { entries: true })[0]).toEqual({ type: "entry", record: "coordinator", entry: first });
  });
});
