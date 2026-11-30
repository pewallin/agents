import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enqueueMessage, queueNames, readQueued } from "./messages.js";
import { reviveSupervisor } from "./supervisor-control.js";
import { dropSent, keepSent, requeue, sentLines, takenState } from "./taken.js";

const none = () => undefined;

describe("a line that was given to an agent", () => {
  let program: string;
  beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "taken-")); });
  afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

  it("is taken once its agent works, not when its host has it", () => {
    const sent = { at: 1000, paneID: "%999999", promptId: "p1", queued: [] };
    const host = (state: string) => ({ status: "working", prompt: () => ({ state }), sessionFile: none });
    expect(takenState(sent, host("sent"))).toBe("waiting");
    expect(takenState(sent, host("taken"))).toBe("taken");
    expect(takenState(sent, host("failed"))).toBe("refused");
  });

  it("goes by the agent's own signs where no host says", () => {
    const sent = { at: 1000, paneID: "%999999", queued: [] };
    expect(takenState(sent, { status: "working", sessionFile: none })).toBe("taken");
    expect(takenState(sent, { status: "attention", sessionFile: none })).toBe("taken");
    expect(takenState(sent, { status: "idle", sessionFile: none })).toBe("waiting");
    expect(takenState(sent, { status: undefined, sessionFile: none })).toBe("unknown");
    // A turn no tick saw.
    const file = path.join(program, "transcript.jsonl");
    fs.writeFileSync(file, "{}");
    expect(takenState(sent, { status: "idle", sessionFile: () => ({ file }) })).toBe("taken");
  });

  it("goes back as it was queued when refused, three times at most", () => {
    const id = enqueueMessage(program, "u1", "Do it", "Do it");
    const take = () => {
      const [name] = queueNames(program, "u1", ".txt");
      const file = path.join(program, ".queue", "u1", name);
      const entry = readQueued(file);
      fs.rmSync(file);
      keepSent(program, "u1", { paneID: "%1", promptId: "p", queued: [{ name, entry, tries: entry.tries }] });
      return sentLines(program)[0];
    };
    for (const tries of [1, 2]) {
      const line = take();
      expect(requeue(program, "u1", line.sent)).toBe(true);
      dropSent(line.file);
      const [name] = queueNames(program, "u1", ".txt");
      expect(readQueued(path.join(program, ".queue", "u1", name))).toMatchObject({ id, text: "Do it", tries });
    }
    const last = take();
    expect(requeue(program, "u1", last.sent)).toBe(false);
    dropSent(last.file);
    expect(sentLines(program)).toEqual([]);
  });
});

describe("a supervisor that died", () => {
  let program: string;
  beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "revive-")); fs.mkdirSync(path.join(program, ".run")); });
  afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

  it("is left alone when it ended by itself, or beats", () => {
    expect(reviveSupervisor(program)).toBe(false);
    fs.writeFileSync(path.join(program, ".run", "supervisor.pid"), "999999\n");
    fs.writeFileSync(path.join(program, ".run", "supervisor.json"), JSON.stringify({ pid: 999999, beatAt: Date.now() }));
    expect(reviveSupervisor(program)).toBe(false);
  });
});
