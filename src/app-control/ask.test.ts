import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STALE_CLAIM_MS, settleStaleClaims, typeQueuedLines } from "./ask.js";
import { enqueueMessage, enqueueRider, queueNames, RIDER_SUFFIX } from "./messages.js";
import { requeue, sentLines } from "./taken.js";
import type { PaneRecord } from "./types.js";

describe("queued lines typed into an agent's prompt", () => {
  let program: string;
  const pane = { paneID: "%999999", uuid: "u-1" } as PaneRecord;
  const dir = () => path.join(program, ".queue", "u-1");

  /** A tmux that runs `script` for each key it is sent. */
  function tmux(script: string) {
    const bin = path.join(program, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\ncase "$*" in *send-keys*) ${script};; esac\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  }

  beforeEach(() => {
    program = fs.mkdtempSync(path.join(os.tmpdir(), "typed-"));
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(program, { recursive: true, force: true });
  });

  it("are claimed as of now, however long they waited", () => {
    enqueueMessage(program, "u-1", "Go on", "Go on");
    const [name] = queueNames(program, "u-1", ".txt");
    const old = new Date(Date.now() - 10 * STALE_CLAIM_MS);
    fs.utimesSync(path.join(dir(), name), old, old);
    // While it is typed, its claim is kept as it is for another process to find.
    tmux(`cp -p '${dir()}'/*.sending '${program}/'`);
    expect(typeQueuedLines(program, "u-1", pane, [name], undefined)).toBe(true);
    fs.mkdirSync(dir(), { recursive: true });
    fs.renameSync(path.join(program, `${name}.sending`), path.join(dir(), `${name}.sending`));
    settleStaleClaims(program, "u-1");
    expect(queueNames(program, "u-1", ".sending")).toHaveLength(1);
  });

  it("wait again with the notes that rode with them when the agent refused them", () => {
    enqueueMessage(program, "u-1", "Go on", "Go on");
    enqueueRider(program, "u-1", "Thread till posted", "Thread till posted");
    tmux(":");
    expect(typeQueuedLines(program, "u-1", pane, queueNames(program, "u-1", ".txt"), undefined)).toBe(true);
    expect(fs.readdirSync(dir())).toEqual([]);
    const [{ sent }] = sentLines(program);
    expect(requeue(program, "u-1", sent!)).toBe(true);
    expect(queueNames(program, "u-1", ".txt")).toHaveLength(1);
    expect(queueNames(program, "u-1", RIDER_SUFFIX)).toHaveLength(1);
  });
});
