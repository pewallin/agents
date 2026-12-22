import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendEntry, appendRun, recordDir } from "../app-control/record.js";
import { watchStep } from "../app-control/record-watch.js";
import { RECORD_CONTRACT } from "./contract.js";
import { RESUME_ENTRIES, RecordStore } from "./store.js";
import { RecordStreams, type Follow, type Line } from "./streams.js";

let program: string;
const realHome = process.env.HOME;
beforeEach(() => {
  program = fs.mkdtempSync(path.join(os.tmpdir(), "record-streams-"));
  process.env.HOME = program;
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Docs site", folder: program }));
});
afterEach(() => { process.env.HOME = realHome; fs.rmSync(program, { recursive: true, force: true }); });

function thread(name: string, posts: number): string[] {
  const dir = recordDir(program, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ title: `Thread ${name}` }));
  fs.writeFileSync(path.join(dir, "brief.md"), `## Brief\nThe brief of ${name}\n`);
  appendRun(dir, { id: `run-${name}`, agent: "claude", start: "fresh", startedAt: "2026-12-20T10:00:01.000Z", pane: "%7" });
  return Array.from({ length: posts }, (_, index) => appendEntry(dir, { kind: "message", from: "user", text: `${name} ${index}` }).id);
}

function streams(): RecordStreams {
  const store = new RecordStore(program);
  for (const line of watchStep(program, new Map(), { entries: true, tail: 120 })) store.take(JSON.parse(JSON.stringify(line)));
  return new RecordStreams({ program, project: () => "Docs site", store });
}

function follow(from: RecordStreams, which: Follow): { lines: Line[]; end: () => void; entries: (record: string) => string[] } {
  const lines: Line[] = [];
  const end = from.follow(which, (line) => lines.push(line));
  return { lines, end, entries: (record) => lines.filter((line) => line.type === "entry" && line.record === record).map((line) => (line.entry as { id: string }).id) };
}

describe("a client that follows one record", () => {
  it("gets that record's latest entries, and of the others only what a page shows of them", () => {
    const ids = thread("a", 300);
    thread("b", 5);
    const { lines, entries } = follow(streams(), { record: "a" });
    expect(lines[0]).toMatchObject({ type: "hello", contract: RECORD_CONTRACT, resumed: false });
    expect(lines.at(-1)).toEqual({ type: "ready", record: "a" });
    expect(entries("a")).toEqual(ids.slice(-120));
    expect(lines).toContainEqual({ type: "window", record: "a", more: true });
    expect(entries("b")).toEqual([]);
    expect(lines.find((line) => line.type === "meta" && line.record === "a")).toMatchObject({ brief: expect.stringContaining("The brief of a") });
    const other = lines.find((line) => line.type === "meta" && line.record === "b");
    expect(other).toMatchObject({ title: "Thread b" });
    expect(other).not.toHaveProperty("brief");
  });

  it("goes on after the last entry it has: only what came meanwhile", () => {
    const ids = thread("a", 200);
    const { lines, entries } = follow(streams(), { record: "a", after: ids[196] });
    expect(lines[0]).toMatchObject({ type: "hello", resumed: true });
    expect(entries("a")).toEqual(ids.slice(197));
    expect(lines.some((line) => line.type === "window" && line.record === "a")).toBe(false);
  });

  it("starts over when its last entry is gone, or too long ago", () => {
    const ids = thread("a", RESUME_ENTRIES + 2);
    const host = streams();
    for (const after of ["p-unknown", ids[0]]) {
      const { lines, entries } = follow(host, { record: "a", after });
      expect(lines[0]).toMatchObject({ resumed: false });
      expect(entries("a")).toEqual(ids.slice(-120));
    }
    expect(follow(host, { record: "a", after: ids[1] }).lines[0]).toMatchObject({ resumed: true });
  });

  it("is told each change of its page, until it leaves", () => {
    thread("a", 1);
    const host = streams();
    const one = follow(host, { record: "a" });
    const rows = follow(host, { rows: true });
    const every = follow(host, {});
    const from = { one: one.lines.length, rows: rows.lines.length, every: every.lines.length };
    const own = { type: "entry", record: "a", entry: { id: "p1", at: "t", kind: "post", text: "Mine" } };
    const other = { type: "entry", record: "b", entry: { id: "p2", at: "t", kind: "post", text: "Not this page's" } };
    const state = { type: "state", record: "b", state: "working" };
    for (const line of [own, other, state]) host.publish(line);
    expect(one.lines.slice(from.one)).toEqual([own, state]);
    expect(every.lines.slice(from.every)).toEqual([own, other, state]);
    // The list of threads is told that something came, never the words.
    expect(rows.lines.slice(from.rows)).toEqual([{ ...own, entry: { id: "p1", at: "t", kind: "post" } }, { ...other, entry: { id: "p2", at: "t", kind: "post" } }, state]);
    expect(host.size).toBe(3);
    one.end();
    host.publish(state);
    expect(one.lines.slice(from.one)).toHaveLength(2);
    expect(host.size).toBe(2);
  });
});
