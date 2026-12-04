import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendRun, recordDir } from "./record.js";
import { resumeLaunch } from "./record-resume.js";

describe("a new run of a thread", () => {
  const program = fs.mkdtempSync(path.join(os.tmpdir(), "resume-"));
  afterEach(() => fs.rmSync(recordDir(program, "t"), { recursive: true, force: true }));
  const run = (agent: string, session?: string) => {
    const dir = recordDir(program, "t");
    fs.mkdirSync(dir, { recursive: true });
    appendRun(dir, { id: `r-${agent}-${session}`, agent, ...(session ? { session } : {}), start: "fresh", startedAt: "2026-12-04T10:00:00.000Z" });
  };
  const found = () => "/x/session.jsonl";

  it("goes on in its last session, with the agent and options it runs now", () => {
    run("claude", "s1");
    run("claude");
    expect(resumeLaunch(program, "t", "claude --model opus", { transcriptOf: found })).toEqual({ command: "claude --model opus --resume s1", session: "s1" });
    run("kiro-cli", "k1");
    expect(resumeLaunch(program, "t", "kiro-cli chat", { transcriptOf: found })).toEqual({ command: "kiro-cli chat --resume-id k1", session: "k1" });
  });

  it("starts fresh with no session, another agent, or a session gone from disk", () => {
    expect(resumeLaunch(program, "t", "claude", { transcriptOf: found })).toBeUndefined();
    run("claude", "s1");
    expect(resumeLaunch(program, "t", "kiro-cli chat", { transcriptOf: found })).toBeUndefined();
    expect(resumeLaunch(program, "t", "claude", { transcriptOf: () => null })).toBeUndefined();
  });
});
