import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queueNames, readQueued } from "./messages.js";
import type { PollWatch, Watch } from "./types.js";
import { processWatches, readWatches, removeWatch, saveWatch } from "./watch.js";

describe("a project's watches", () => {
  let program: string;

  beforeEach(() => {
    program = fs.mkdtempSync(path.join(os.tmpdir(), "watches-"));
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(program, { recursive: true, force: true });
  });

  const poll = (cmd: string, more: Partial<PollWatch> = {}) => saveWatch(program, {
    id: "watch-1", kind: "poll", target: "u-1", label: "The build", cmd, cwd: program, createdAt: Date.now(), deadline: Date.now() + 60_000, every: 10_000, until: "success", nextAt: 0, ...more,
  });
  const told = () => queueNames(program, "u-1", ".txt").map(name => readQueued(path.join(program, ".queue", "u-1", name)));
  const watch = () => readWatches(program)[0] as PollWatch | undefined;

  it("tells its agent of a reminder whose time came, also one that rested", () => {
    saveWatch(program, { id: "remind-1", kind: "remind", target: "u-1", text: "Look at the build", createdAt: Date.now(), dueAt: Date.now() - 1 } as Watch);
    expect(processWatches(program)).toBe(0);
    expect(told()).toMatchObject([{ summary: "Reminder: Look at the build", starts: true, event: { kind: "note", words: "data" } }]);
  });

  it("tells when a poll succeeds, and looks again when it does not", async () => {
    poll("test -f ready || { echo not yet; exit 3; }");
    expect(processWatches(program)).toBe(1);
    await vi.waitFor(() => expect(watch()?.polls).toBe(1));
    expect(watch()?.nextAt).toBeGreaterThan(Date.now());
    fs.writeFileSync(path.join(program, "ready"), "");
    saveWatch(program, { ...watch()!, nextAt: 0 });
    processWatches(program);
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    expect(told()[0]?.summary).toBe('Watch "The build" succeeded');
    expect(readWatches(program)).toEqual([]);
  });

  it("holds nothing up while a poll's command hangs, runs it once, and stops it with what it started", async () => {
    poll("echo x >> runs; sleep 30 & sleep 30", { until: "change", firstOutput: "before" });
    const began = Date.now();
    processWatches(program, { pollTimeout: 700 });
    processWatches(program, { pollTimeout: 700 });
    expect(Date.now() - began).toBeLessThan(500);
    await vi.waitFor(() => expect(watch()?.polls).toBe(1), { timeout: 5000 });
    expect(fs.readFileSync(path.join(program, "runs"), "utf8")).toBe("x\n");
    // One that was stopped said nothing new.
    expect(told()).toEqual([]);
  });

  it("is not there again when it was cancelled while its command ran", async () => {
    poll("sleep 0.3; exit 1");
    processWatches(program);
    removeWatch(program, "watch-1");
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(readWatches(program)).toEqual([]);
  });
});
