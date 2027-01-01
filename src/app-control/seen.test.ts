import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RecordSession } from "../record-host/session.js";
import { RecordStore } from "../record-host/store.js";
import { appendEntry, recordDir } from "./record.js";
import { watchStep, type Watched } from "./record-watch.js";
import { markSeen, readSeen } from "./seen.js";

let program: string;
beforeEach(() => {
  program = fs.mkdtempSync(path.join(os.tmpdir(), "seen-"));
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Docs site" }));
});
afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

describe("how far the user has read a record", () => {
  it("moves forward only, and only to an entry the record has", () => {
    const dir = recordDir(program);
    const [one, two] = ["One", "Two"].map((text) => appendEntry(dir, { kind: "post", text }));
    expect(markSeen(program, "coordinator", "gone")).toBeUndefined();
    expect(readSeen(dir)).toBeUndefined();
    expect(markSeen(program, "coordinator", two.id)).toEqual({ entry: two.id, at: two.at });
    expect(markSeen(program, "coordinator", one.id)).toEqual({ entry: two.id, at: two.at });
    expect(readSeen(dir)).toEqual({ entry: two.id, at: two.at });
  });

  it("is told to the record's pages: none yet, then how far, by whichever page of it says so", async () => {
    const post = appendEntry(recordDir(program), { kind: "post", text: "One" });
    const store = new RecordStore(program);
    const watched = new Map<string, Watched>();
    const step = () => watchStep(program, watched, { entries: true }).filter((line) => { store.take(line); return line.type === "seen"; });
    expect(step()).toEqual([{ type: "seen", record: "coordinator", seen: null }]);
    expect(store.page("coordinator", "Docs site").seen).toBeNull();
    const ran: string[][] = [];
    const session = new RecordSession(program, store, { run: async (args) => { ran.push(args); return { status: 0, stdout: "" }; } });
    const seen = { entry: post.id, at: post.at };
    expect(await session.handle({ op: "action", action: "seen", entry: post.id })).toMatchObject({ ok: true, result: seen });
    expect(ran).toEqual([]);
    expect(await session.handle({ op: "action", action: "seen" })).toMatchObject({ ok: false, error: { code: "usage" } });
    expect(step()).toEqual([{ type: "seen", record: "coordinator", seen }]);
    expect(step()).toEqual([]);
    expect(store.page("coordinator", "Docs site").seen).toEqual(seen);
  });
});
