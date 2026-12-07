import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { effectiveStatus } from "./delivery.js";
import { noteActivity, quietMinutes, savedWorkerField, signOfLife, stalledLine } from "./stalled.js";

const none = () => undefined;

describe("a working worker's signs of life", () => {
  it("does not take a working line's clock for one", () => {
    expect(signOfLife("Reading a.ts\n• Working (57s • esc to interrupt)")).toBe(signOfLife("Reading a.ts\n• Working (1m 12s • esc to interrupt)"));
    expect(signOfLife("Reading a.ts")).not.toBe(signOfLife("Reading b.ts"));
  });

  it("counts from the last change, not from a supervisor that started anew", () => {
    const tracked: Record<string, unknown> = {};
    const look = (now: number, text: string) => noteActivity(tracked, { now, paneID: "%999999", text, agent: undefined, session: undefined, sessionFile: none });
    expect(look(1_000_000, "a")).toBe(1_000_000);
    expect(look(1_060_000, "a")).toBe(1_000_000);
    expect(look(1_120_000, "b")).toBe(1_120_000);
    const saved = JSON.parse(JSON.stringify(tracked, savedWorkerField));
    expect(Object.keys(saved)).toEqual(["activityAt"]);
    expect(noteActivity(saved, { now: 1_900_000, paneID: "%999999", text: "b", agent: undefined, session: undefined, sessionFile: none })).toBe(saved.activityAt);
    // A line that went in is one too.
    expect(noteActivity(tracked, { now: 1_300_000, paneID: "%999999", text: "b", agent: undefined, session: undefined, deliveredAt: 1_250_000, sessionFile: none })).toBe(1_250_000);
  });

  it("says in minutes what its coordinator is told, with what it did last", () => {
    expect(stalledLine("build-it", 12, "Run build_index.sh")).toMatch(/no sign of life for 12 minutes.*Run build_index\.sh.*--mode steer.*agents'? respawn build-it --replace/);
  });

  describe("in agent status", () => {
    let program: string;
    beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "stalled-")); fs.mkdirSync(path.join(program, ".run")); });
    afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

    it("names the minutes a working worker has been quiet, from two on", () => {
      const now = Date.now();
      fs.writeFileSync(path.join(program, ".run", "workers.json"), JSON.stringify({ workers: {
        quiet: { status: "working", activityAt: now - 6.5 * 60000 },
        busy: { status: "working", activityAt: now - 30000 },
        idle: { status: "idle", activityAt: now - 60 * 60000 },
      } }));
      expect(["quiet", "busy", "idle", "unknown"].map((uuid) => quietMinutes(program, uuid, now))).toEqual([6, undefined, undefined, undefined]);
    });
  });
});

describe("a choice on a screen that stands still", () => {
  const choice = { text: "Allow Codex to run this?\n› 1. Yes, proceed (y)\n  2. No", stableTicks: 2 };

  it("is waited on, whatever hooks that say nothing of permissions report", () => {
    expect(effectiveStatus("working", choice)).toBe("attention");
  });

  it("is not while the screen moves, nor in a pane whose host holds the session", () => {
    expect(effectiveStatus("working", { ...choice, stableTicks: 0 })).toBe("working");
    expect(effectiveStatus("working", choice, { hosted: () => true })).toBe("working");
    expect(effectiveStatus("idle", choice)).toBe("idle");
  });
});
