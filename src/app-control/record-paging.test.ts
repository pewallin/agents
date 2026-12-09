import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendEntry, readRecord, recordDir, recordEarlier, recordPageStart, type RecordEntry } from "./record.js";
import { watchRequest, watchStep } from "./record-watch.js";

let program: string;
beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "record-paging-")); });
afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

/** A thread of `turns` exchanges: the user's message, a turn, a post, the turn's end. */
function longThread(task: string, turns: number): RecordEntry[] {
  const dir = recordDir(program, task);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ title: "Lång tråd" }));
  for (let turn = 0; turn < turns; turn++) {
    appendEntry(dir, { kind: "message", from: "user", text: `Fråga ${turn}` });
    appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
    appendEntry(dir, { kind: "post", text: `Svar ${turn}` });
    appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome: "ok" });
  }
  return readRecord(dir);
}

describe("a long record in pages (cursor paging)", () => {
  it("begins a page at the user's message while no turn runs, never inside a turn or between a message and its turn", () => {
    const entries = longThread("a", 10);
    // 10 back from the end falls on a turn's end; the page begins at that exchange's message.
    const start = recordPageStart(entries, entries.length, 10);
    expect(entries[start]).toMatchObject({ kind: "message", text: "Fråga 7" });
    expect(start).toBe(entries.length - 12);
  });

  it("takes an open question to the user however old, from where its exchange begins", () => {
    const dir = recordDir(program, "a");
    longThread("a", 2);
    appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
    const card = appendEntry(dir, { kind: "card", card: "q1", ask: "question", text: "Postgres eller SQLite?" });
    appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome: "ok" });
    for (let index = 0; index < 20; index++) appendEntry(dir, { kind: "message", from: "coordinator", text: `Not ${index}` });
    const entries = readRecord(dir);
    const start = recordPageStart(entries, entries.length, 5);
    expect(entries.slice(start)).toContainEqual(card);
    // The question came in a woken turn (none of the user's messages opened it): the page begins at its start.
    expect(entries[start]).toMatchObject({ kind: "turn", phase: "start" });
  });

  it("hands older pages by the id of the oldest entry the app has, until none are left", () => {
    const entries = longThread("a", 10);
    const tail = entries.slice(recordPageStart(entries, entries.length, 8));
    const page = recordEarlier(entries, tail[0].id, 8);
    expect(page.more).toBe(true);
    expect([...page.entries, ...tail]).toEqual(entries.slice(entries.length - page.entries.length - tail.length));
    expect(page.entries[0]).toMatchObject({ kind: "message" });
    const rest = recordEarlier(entries, entries[4].id, 100);
    expect(rest).toEqual({ entries: entries.slice(0, 4), more: false });
    expect(recordEarlier(entries, "no-such-entry", 8)).toEqual({ entries: [], more: false });
  });

  it("starts with only the newest page of each record with --tail, and says older ones are left out", () => {
    const entries = longThread("a", 50);
    const seen = new Map();
    const lines = watchStep(program, seen, { entries: true, tail: 20 }).filter((line) => line.record === "a");
    const window = lines.find((line) => line.type === "window");
    const sent = lines.filter((line) => line.type === "entry").map((line) => line.entry as RecordEntry);
    expect(window).toEqual({ type: "window", record: "a", more: true });
    expect(sent.length).toBeLessThan(30);
    expect(sent.at(-1)).toEqual(entries.at(-1));
    // What is written next streams as before.
    const next = appendEntry(recordDir(program, "a"), { kind: "message", from: "user", text: "En till" });
    expect(watchStep(program, seen, { entries: true, tail: 20 }).filter((line) => line.type === "entry")).toEqual([{ type: "entry", record: "a", entry: next }]);
  });

  it("answers a request for older entries on its stdin, and refuses a record outside the program", () => {
    const entries = longThread("a", 10);
    const answer = watchRequest(program, JSON.stringify({ earlier: { record: "a", before: entries[8].id, limit: 4 } }));
    expect(answer).toEqual({ type: "earlier", record: "a", before: entries[8].id, entries: entries.slice(4, 8), more: true });
    expect(watchRequest(program, JSON.stringify({ earlier: { record: "../b", before: entries[8].id } }))).toBeUndefined();
    expect(watchRequest(program, "not json")).toBeUndefined();
  });
});
