import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendEntry, appendRun, openNotice, readRecord, readRuns, recordDir, recordState, rowLine, updateRun, type RecordEntryInput } from "./record.js";
import { CLAUDE_TERMINAL_MARGIN_MS, holdsForLimit, nextResume, RESUME_APART_MS, RESUME_MARGIN_MS, resumesAt, resumeTick, resumeWhen, reviveForResume, standingFailure, STAY_MS } from "./resume.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const start = Date.parse("2026-12-21T20:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

let root: string;
let program: string;
let clock: number;
const saved = process.env.AGENTS_SHARED_HOME;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "resume-"));
  process.env.AGENTS_SHARED_HOME = path.join(root, "home");
  program = path.join(root, "shop");
  clock = start;
});
afterEach(() => {
  if (saved === undefined) delete process.env.AGENTS_SHARED_HOME; else process.env.AGENTS_SHARED_HOME = saved;
  fs.rmSync(root, { recursive: true, force: true });
});

const add = (task: string | undefined, entry: RecordEntryInput, at = clock) => appendEntry(recordDir(program, task), { ...entry, at: iso(at) } as RecordEntryInput);
/** A record whose agent stopped at `at` on `trouble`, in a turn begun a minute before. */
function stops(task: string | undefined, trouble: Record<string, unknown> | undefined, { at = clock, agent = "codex", run = `r-${task}`, ...entry }: Record<string, any> = {}) {
  const dir = recordDir(program, task);
  fs.mkdirSync(dir, { recursive: true });
  if (!readRuns(dir).some((known) => known.id === run)) appendRun(dir, { id: run, agent, start: "fresh", startedAt: iso(at - HOUR), window: "@1" });
  add(task, { kind: "turn", run, phase: "start" }, at - MINUTE);
  add(task, { kind: "turn", run, phase: "end", outcome: "failed", why: "Codex: You've hit your usage limit.", ...(trouble ? { trouble } : {}), ...entry } as RecordEntryInput, at);
}
const failure = (task?: string) => standingFailure(readRecord(recordDir(program, task)), readRuns(recordDir(program, task)));
let resumed: Array<string | undefined>;
const tick = (now: number, agents: Record<string, string> = {}, going = program) => {
  resumed = [];
  clock = now;
  return resumeTick(going, { agentOf: (task) => agents[task ?? "coordinator"], resume: (task) => { resumed.push(task ?? "coordinator"); return true; }, now });
};

describe("when a stopped agent goes on by itself", () => {
  const usage = (resetsAt?: number) => ({ kind: "usage", ...(resetsAt ? { resetsAt: iso(resetsAt) } : {}) });

  it("is a little after its limit opens again, later for a Claude that does so itself in its terminal", () => {
    stops("a", usage(start + 2 * HOUR));
    expect(resumesAt(failure("a")!, { now: start })).toBe(start + 2 * HOUR + RESUME_MARGIN_MS);
    stops("b", usage(start + 2 * HOUR), { agent: "claude", terminal: true });
    expect(resumesAt(failure("b")!, { now: start })).toBe(start + 2 * HOUR + CLAUDE_TERMINAL_MARGIN_MS);
  });

  it("is an hour when the agent did not say, minutes when its provider was down, never for what waiting does not mend", () => {
    stops("a", usage());
    expect(resumesAt(failure("a")!, { now: start })).toBe(start + HOUR);
    stops("b", { kind: "provider" });
    expect(resumesAt(failure("b")!, { now: start })).toBe(start + 2 * MINUTE);
    for (const kind of ["login", "billing", "context", "model", "refused", "other"]) {
      stops(kind, { kind });
      expect(resumesAt(failure(kind)!, { now: start })).toBeUndefined();
    }
    // A month's quota: the user's to decide.
    stops("m", usage(start + 11 * 24 * HOUR));
    expect(resumesAt(failure("m")!, { now: start })).toBeUndefined();
    // Trouble nobody knows (its window closed): not one that passes.
    stops("n", undefined);
    expect(failure("n")).toBeUndefined();
  });

  it("is over once the user writes, answers or resolves it, or a turn begins, not for what agents write", () => {
    const over: Array<[string, RecordEntryInput]> = [
      ["message", { kind: "message", from: "user", text: "Fortsätt" }],
      ["answer", { kind: "answer", card: "c1" }],
      ["resolved", { kind: "resolved", who: "user" }],
      ["turn", { kind: "turn", run: "r-turn", phase: "start" }],
    ];
    for (const [task, entry] of over) {
      stops(task, usage());
      expect(failure(task)).toBeDefined();
      add(task, entry);
      expect([task, failure(task)]).toEqual([task, undefined]);
    }
    stops("agents", usage());
    add("agents", { kind: "message", from: "coordinator", text: "Hur går det?" });
    expect(failure("agents")).toBeDefined();
    // It rested, which changes nothing; its coordinator closed it.
    updateRun(recordDir(program, "agents"), "r-agents", { endedAt: iso(start), why: "rested after 30 minutes idle" });
    expect(failure("agents")).toBeDefined();
    updateRun(recordDir(program, "agents"), "r-agents", { closed: true });
    expect(failure("agents")).toBeUndefined();
    // One in a pane of the user's own is theirs to go on in.
    fs.mkdirSync(recordDir(program, "own"), { recursive: true });
    appendRun(recordDir(program, "own"), { id: "r-own", agent: "codex", start: "fresh", startedAt: iso(start) });
    stops("own", usage());
    expect(failure("own")).toBeUndefined();
  });

  it("is at once when the user has chosen another agent since, within a day", () => {
    stops("a", { kind: "usage", resetsAt: iso(start + 11 * 24 * HOUR) });
    expect(resumesAt(failure("a")!, { agent: "kiro-cli", now: start + HOUR })).toBe(start);
    expect(resumesAt(failure("a")!, { agent: "kiro-cli", now: start + 25 * HOUR })).toBeUndefined();
    // The same agent by another of its names is no change; a session too large is not the agent's.
    expect(resumesAt(failure("a")!, { agent: "/opt/bin/codex", now: start + HOUR })).toBeUndefined();
    stops("b", { kind: "context" });
    expect(resumesAt(failure("b")!, { agent: "kiro-cli", now: start + HOUR })).toBeUndefined();
  });
});

describe("the supervisor's look at what waits", () => {
  const reset = start + 2 * HOUR;
  const limited = { kind: "usage", resetsAt: iso(reset) };

  it("says on the page when it goes on, holds what agents write until then, and lets it go on once", () => {
    stops("a", limited);
    expect(tick(start)).toEqual({ waits: 1, stay: true });
    const dir = recordDir(program, "a");
    expect(openNotice(readRecord(dir))).toMatchObject({ reason: "resume", until: iso(reset + RESUME_MARGIN_MS), text: `Goes on by itself at ${resumeWhen(reset + RESUME_MARGIN_MS, start)}` });
    // Its row stays red, and says when.
    expect(rowLine(readRecord(dir))).toMatch(/^Goes on by itself at /);
    add("a", { kind: "message", from: "coordinator", text: "Ta detta också" });
    expect(recordState(readRecord(dir), readRuns(dir))).toBe("failed");
    expect(holdsForLimit(program, "a", "codex", start)).toBe(true);
    // Nothing is written while nothing changes.
    const before = readRecord(dir).length;
    tick(start + MINUTE);
    expect(readRecord(dir)).toHaveLength(before);
    expect(nextResume(program)).toBe(reset + RESUME_MARGIN_MS);

    expect(tick(reset + RESUME_MARGIN_MS)).toEqual({ waits: 0, stay: false });
    expect(resumed).toEqual(["a"]);
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "notice", reason: "resume", ended: true, resumed: true });
    expect(openNotice(readRecord(dir))).toBeUndefined();
    expect(holdsForLimit(program, "a", "codex", clock)).toBe(false);
    expect(nextResume(program)).toBeUndefined();
    // Its turn has not begun yet: not again.
    tick(reset + 10 * MINUTE);
    expect(resumed).toEqual([]);
  });

  it("lets many on one limit go on one at a time, the coordinator first, over projects too", () => {
    stops("a", limited, { at: start - 3 * MINUTE });
    stops("b", limited, { at: start - 2 * MINUTE });
    stops(undefined, limited, { at: start - MINUTE });
    stops("k", { kind: "usage", resetsAt: iso(reset) }, { agent: "claude" });
    tick(start);
    const opens = reset + RESUME_MARGIN_MS;
    expect(openNotice(readRecord(recordDir(program, "b")))).toMatchObject({ until: iso(opens + 2 * RESUME_APART_MS) });
    tick(opens);
    expect(resumed.sort()).toEqual(["coordinator", "k"]);
    tick(opens + 2_000);
    expect(resumed).toEqual([]);
    tick(opens + RESUME_APART_MS);
    expect(resumed).toEqual(["a"]);
    // Another project's thread of the same agent takes its place in the same row.
    const first = program;
    program = path.join(root, "other");
    stops("z", limited, { at: start });
    tick(opens + RESUME_APART_MS + 5_000);
    expect(resumed).toEqual([]);
    program = first;
    tick(opens + 2 * RESUME_APART_MS);
    expect(resumed).toEqual(["b"]);
  });

  it("waits longer when the first to go on is refused for a later limit", () => {
    stops("a", limited, { at: start - MINUTE });
    stops("b", limited);
    const opens = reset + RESUME_MARGIN_MS;
    tick(opens);
    expect(resumed).toEqual(["a"]);
    // The week's limit was used up too.
    stops("a", { kind: "usage", resetsAt: iso(opens + 50 * HOUR) }, { at: opens + 30_000 });
    expect(tick(opens + RESUME_APART_MS)).toEqual({ waits: 2, stay: false });
    expect(resumed).toEqual([]);
    expect(openNotice(readRecord(recordDir(program, "b")))).toMatchObject({ until: iso(opens + 50 * HOUR + RESUME_MARGIN_MS) });
  });

  it("gives up after three that failed in a row, and starts counting again once one went well", () => {
    let now = start;
    for (const wait of [2, 10, 30]) {
      stops("a", { kind: "provider" }, { at: now });
      now += wait * MINUTE;
      tick(now - 1);
      expect(resumed).toEqual([]);
      tick(now);
      expect(resumed).toEqual(["a"]);
      now += 2 * MINUTE;
    }
    stops("a", { kind: "provider" }, { at: now });
    expect(tick(now + 24 * HOUR)).toEqual({ waits: 0, stay: false });
    expect(resumed).toEqual([]);
    add("a", { kind: "turn", run: "r-a", phase: "start" }, now);
    add("a", { kind: "turn", run: "r-a", phase: "end", outcome: "ok" }, now);
    stops("a", { kind: "provider" }, { at: now + HOUR });
    expect(tick(now + HOUR).waits).toBe(1);
  });

  it("takes back what the page said once the user writes", () => {
    stops("a", limited);
    tick(start);
    add("a", { kind: "message", from: "user", text: "Fortsätt nu" });
    expect(tick(start + 2_000).waits).toBe(0);
    expect(openNotice(readRecord(recordDir(program, "a")))).toBeUndefined();
    expect(readRecord(recordDir(program, "a")).at(-1)).toMatchObject({ ended: true });
    expect(nextResume(program)).toBeUndefined();
  });

  it("goes on with another agent as soon as the user has chosen one", () => {
    stops("a", { kind: "usage", resetsAt: iso(start + 11 * 24 * HOUR) });
    tick(start + HOUR, { a: "codex" });
    expect(resumed).toEqual([]);
    tick(start + 2 * HOUR, { a: "claude" });
    expect(resumed).toEqual(["a"]);
  });

  it("has its supervisor started again when none runs and the wait is near", () => {
    stops("a", { kind: "usage", resetsAt: iso(start + 24 * HOUR) });
    expect(tick(start)).toEqual({ waits: 1, stay: false });
    const started: string[] = [];
    const look = (now: number) => reviveForResume(program, (own) => started.push(own), now);
    expect(look(start)).toBe(false);
    const near = start + 24 * HOUR + RESUME_MARGIN_MS - STAY_MS;
    fs.writeFileSync(path.join(program, ".run", "supervisor.json"), JSON.stringify({ beatAt: near - 2_000 }));
    expect(look(near)).toBe(false);
    expect(look(near + 5 * MINUTE)).toBe(true);
    // Past due after a night without the machine: still.
    expect(look(near + 48 * HOUR)).toBe(true);
    expect(started).toEqual([program, program]);
  });
});
