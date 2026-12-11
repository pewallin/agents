import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendRun, recordDir } from "./record.js";
import { resumeLaunch } from "./record-resume.js";

describe("a new run of a thread", () => {
  const program = fs.mkdtempSync(path.join(os.tmpdir(), "resume-"));
  afterEach(() => fs.rmSync(recordDir(program, "t"), { recursive: true, force: true }));
  let minute = 0;
  const run = (agent: string, session?: string) => {
    const dir = recordDir(program, "t");
    fs.mkdirSync(dir, { recursive: true });
    minute += 1;
    appendRun(dir, { id: `r-${agent}-${session}-${minute}`, agent, ...(session ? { session } : {}), start: "fresh", startedAt: `2026-12-04T10:${String(minute).padStart(2, "0")}:00.000Z` });
  };
  const found = () => "/x/session.jsonl";

  it("goes on in its last session, with the agent and options it runs now", () => {
    run("claude", "s1");
    run("claude");
    expect(resumeLaunch(program, "t", "claude --model opus", { transcriptOf: found })).toEqual({ command: "claude --model opus --resume s1", session: "s1" });
    // The newest session, not the first.
    run("claude", "s2");
    expect(resumeLaunch(program, "t", "claude", { transcriptOf: found })).toEqual({ command: "claude --resume s2", session: "s2" });
    run("kiro-cli", "k1");
    expect(resumeLaunch(program, "t", "kiro-cli chat", { transcriptOf: found })).toEqual({ command: "kiro-cli chat --resume-id k1", session: "k1" });
  });

  it("starts fresh with no session, another agent, or a session gone from disk", () => {
    expect(resumeLaunch(program, "t", "claude", { transcriptOf: found })).toBeUndefined();
    run("claude", "s1");
    expect(resumeLaunch(program, "t", "kiro-cli chat", { transcriptOf: found })).toBeUndefined();
    expect(resumeLaunch(program, "t", "claude", { transcriptOf: () => null })).toBeUndefined();
  });

  it("starts fresh once after Delete From Here could not cut its session", () => {
    run("codex", "c1");
    const dir = recordDir(program, "t");
    const last = fs.readFileSync(path.join(dir, "runs.jsonl"), "utf8").trim().split("\n").at(-1)!;
    fs.appendFileSync(path.join(dir, "runs.jsonl"), `${JSON.stringify({ ...JSON.parse(last), freshNext: true })}\n`);
    expect(resumeLaunch(program, "t", "codex", { transcriptOf: found })).toBeUndefined();
    // The fresh run that follows has its own session, and goes on in it.
    run("codex", "c2");
    expect(resumeLaunch(program, "t", "codex", { transcriptOf: found })).toEqual({ command: "codex resume c2", session: "c2" });
  });
});
