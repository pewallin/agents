import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendEntry, readRecord, recordState } from "./record.js";
import { watchStep, type Watched } from "./record-watch.js";
import { ensureStartMessage, startMessageText } from "./start-message.js";

const made: string[] = [];
function project(meta: Record<string, unknown> = {}) {
  const program = fs.mkdtempSync(path.join(os.tmpdir(), "start-message-"));
  made.push(program);
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder: "/code/shop", agent: "claude", ...meta }));
  return program;
}
afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const watch = (program: string) => watchStep(program, new Map<string, Watched>(), { entries: true, tail: 120 });

describe("a new project's start message", () => {
  it("is the first post its page gets, once, and leaves the project idle", () => {
    const program = project({ startMessage: "ask" });
    const entries = watch(program).filter((line) => line.type === "entry");
    expect(entries).toHaveLength(1);
    expect(entries[0].entry).toMatchObject({ kind: "post", text: startMessageText("ask") });
    // Opened again, by a new stream each time.
    watch(program);
    ensureStartMessage(program);
    const record = readRecord(program);
    expect(record).toHaveLength(1);
    expect(record[0]).not.toHaveProperty("notify");
    expect(recordState(record, [])).toBe("idle");
  });

  it("asks for a goal only when the project was made without one", () => {
    expect(startMessageText("ask")).toMatch(/What do you want to start with\?$/);
    const program = project({ startMessage: "goal" });
    ensureStartMessage(program);
    expect(readRecord(program)).toMatchObject([{ kind: "post", text: startMessageText("goal") }]);
    expect(startMessageText("goal")).not.toContain("What do you want to start with?");
  });

  it("is not added to a project that was there before it, begun or not", () => {
    const empty = project();
    watch(empty);
    expect(readRecord(empty)).toEqual([]);
    const begun = project({ startMessage: "ask" });
    appendEntry(begun, { kind: "message", from: "user", text: "Fix the export" });
    watch(begun);
    expect(readRecord(begun)).toHaveLength(1);
  });
});
