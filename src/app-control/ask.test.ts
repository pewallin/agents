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

  it("are a sent line that names who types them before a key is sent", () => {
    enqueueMessage(program, "u-1", "Go on", "Go on");
    tmux(`cp -r '${program}/.run/sent' '${program}/while-typed' 2>/dev/null; ls '${dir()}' > '${program}/queue-while-typed'`);
    expect(typeQueuedLines(program, "u-1", pane, queueNames(program, "u-1", ".txt"), undefined)).toBe(true);
    const [file] = fs.readdirSync(path.join(program, "while-typed", "u-1"));
    expect(JSON.parse(fs.readFileSync(path.join(program, "while-typed", "u-1", file), "utf8"))).toMatchObject({ typist: process.pid, queued: [{ entry: { text: "Go on" } }] });
    expect(fs.readFileSync(path.join(program, "queue-while-typed"), "utf8")).toBe("");
    expect(sentLines(program)).toHaveLength(1);
    expect(sentLines(program)[0].sent?.typist).toBeUndefined();
  });

  it("wait again when no key could be sent", () => {
    enqueueMessage(program, "u-1", "Go on", "Go on");
    tmux("exit 1");
    const names = queueNames(program, "u-1", ".txt");
    expect(typeQueuedLines(program, "u-1", pane, names, undefined)).toBe(false);
    expect(queueNames(program, "u-1", ".txt")).toEqual(names);
    expect(sentLines(program)).toEqual([]);
  });

  it("claimed by a CLI that died before it typed wait again, and one just claimed is left, however long it waited", () => {
    enqueueMessage(program, "u-1", "Go on", "Go on");
    const [name] = queueNames(program, "u-1", ".txt");
    const claimed = path.join(dir(), `${name}.sending`);
    fs.renameSync(path.join(dir(), name), claimed);
    settleStaleClaims(program, "u-1");
    expect(fs.existsSync(claimed)).toBe(true);
    const old = new Date(Date.now() - STALE_CLAIM_MS - 1000);
    fs.utimesSync(claimed, old, old);
    settleStaleClaims(program, "u-1");
    expect(queueNames(program, "u-1", ".txt")).toEqual([name]);
  });

  it("wait again with the notes that rode with them when the agent refused them", () => {
    enqueueMessage(program, "u-1", "Go on", "Go on");
    enqueueRider(program, "u-1", "Thread till posted", "Thread till posted");
    tmux(":");
    expect(typeQueuedLines(program, "u-1", pane, queueNames(program, "u-1", ".txt"), undefined)).toBe(true);
    expect(fs.readdirSync(dir())).toEqual([]);
    const [{ sent }] = sentLines(program);
    expect(requeue(program, "u-1", sent!)).toEqual([]);
    expect(queueNames(program, "u-1", ".txt")).toHaveLength(1);
    expect(queueNames(program, "u-1", RIDER_SUFFIX)).toHaveLength(1);
  });
});
