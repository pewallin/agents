import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { NO_AGENT_MS } from "../record-work.js";
import { appendEntry, appendRun, recordDir } from "./record.js";
import { listProjects, runProjectList, setProjectIcon } from "./project-list.js";

let dir: string;
const realHome = process.env.HOME;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "project-list-")); process.env.HOME = dir; });
afterEach(() => { process.env.HOME = realHome; fs.rmSync(dir, { recursive: true, force: true }); });

function project(name: string, record: Record<string, unknown>): string {
  const program = path.join(dir, name);
  fs.mkdirSync(program, { recursive: true });
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify(record));
  return program;
}

function thread(program: string, task: string): string {
  const at = recordDir(program, task);
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, "task.json"), JSON.stringify({ title: task }));
  return at;
}

describe("agents project list", () => {
  it("lists every project in the order made, with its symbol, and leaves out a folder without one", () => {
    project("docs-site", { name: "Docs site", folder: "/w/docs", created: "2026-12-02T10:00:00.000Z", color: "teal", icon: { letter: "D" } });
    project("shop", { name: "Shop", folder: "/w/shop", created: "2026-12-01T10:00:00.000Z", archived: true, icon: { nerd: "nf-md-cart" } });
    project("old-coordinator", { name: "Old" });
    fs.mkdirSync(path.join(dir, "empty"));
    expect(listProjects(dir)).toEqual([
      { program: path.join(dir, "shop"), name: "Shop", folder: "/w/shop", created: "2026-12-01T10:00:00.000Z", archived: true, icon: { nerd: "nf-md-cart" }, state: "idle", needsYou: 0 },
      { program: path.join(dir, "docs-site"), name: "Docs site", folder: "/w/docs", created: "2026-12-02T10:00:00.000Z", color: "teal", icon: { letter: "D" }, state: "idle", needsYou: 0 },
    ]);
  });

  it("says where the project stands from its records: needs you before working, and counts what waits", () => {
    const program = project("docs-site", { name: "Docs site", folder: "/w/docs" });
    appendEntry(recordDir(program), { kind: "message", from: "user", text: "Bygg det" });
    expect(listProjects(dir)[0]).toMatchObject({ state: "working", needsYou: 0 });
    appendEntry(thread(program, "a"), { kind: "card", card: "q1", ask: "question", text: "Postgres eller SQLite?" });
    appendEntry(thread(program, "b"), { kind: "card", card: "q2", ask: "question", text: "Vilken port?" });
    expect(listProjects(dir)[0]).toMatchObject({ state: "needs-you", needsYou: 2 });
    appendEntry(recordDir(program, "a"), { kind: "resolved", who: "user" });
    expect(listProjects(dir)[0]).toMatchObject({ state: "needs-you", needsYou: 1 });
    // A thread blocked on another thread or its coordinator is not the user's to do.
    const blocked = thread(program, "c");
    fs.writeFileSync(path.join(blocked, "report.json"), JSON.stringify({ state: "blocked", line: "Waits on the export from thread a", updatedAt: new Date().toISOString() }));
    expect(listProjects(dir)[0]).toMatchObject({ needsYou: 1 });
  });

  it("stops saying working when time alone ends the work: a message the turn it was written in took", () => {
    const program = project("shop", { name: "Shop", folder: "/w/shop" });
    const at = thread(program, "fix");
    appendRun(at, { id: "r1", agent: "claude", start: "fresh", startedAt: new Date().toISOString() });
    appendEntry(at, { kind: "turn", run: "r1", phase: "start" });
    appendEntry(at, { kind: "message", from: "user", text: "och testa" });
    appendEntry(at, { kind: "turn", run: "r1", phase: "end", outcome: "ok" });
    expect(listProjects(dir)[0].state).toBe("working");
    vi.useFakeTimers({ now: Date.now() + NO_AGENT_MS + 1_000, toFake: ["Date"] });
    onTestFinished(() => vi.useRealTimers());
    expect(listProjects(dir)[0].state).toBe("idle");
  });

  it("says when a thread is renamed, so the app names it anew", () => {
    const program = project("docs-site", { name: "Docs site", folder: "/w/docs" });
    expect(listProjects(dir)[0].titles).toBeUndefined();
    const at = thread(program, "a");
    const first = listProjects(dir)[0].titles;
    expect(first).toMatch(/^[0-9a-f]{12}$/);
    expect(listProjects(dir)[0].titles).toBe(first);
    fs.writeFileSync(path.join(at, "task.json"), JSON.stringify({ title: "Fix Safari export button" }));
    fs.utimesSync(path.join(at, "task.json"), new Date(), new Date(Date.now() + 5000));
    const renamed = listProjects(dir)[0];
    expect(renamed.titles).toMatch(/^[0-9a-f]{12}$/);
    expect(renamed.titles).not.toBe(first);
    expect(renamed).toMatchObject({ state: "idle", needsYou: 0 });
  });

  it("lists the project's subagents, newest first, with their thread, so Conversations can show them", () => {
    const program = project("docs-site", { name: "Docs site", folder: "/w/docs" });
    expect(listProjects(dir)[0].agents).toBeUndefined();
    appendRun(recordDir(program), { id: "c1", agent: "claude", session: "s-c1", start: "fresh", startedAt: "2026-12-16T10:00:00.000Z" });
    const at = thread(program, "safari");
    fs.writeFileSync(path.join(at, "task.json"), JSON.stringify({ title: "Fix Safari export button" }));
    appendRun(at, { id: "t1", agent: "kiro", session: "s-t1", start: "fresh", startedAt: "2026-12-16T11:00:00.000Z", endedAt: "2026-12-16T11:30:00.000Z" });
    appendRun(at, { id: "t2", agent: "kiro", start: "continued", startedAt: "2026-12-16T12:00:00.000Z" });
    expect(listProjects(dir)[0].agents).toEqual([
      { run: "t2", task: "safari", title: "Fix Safari export button", agent: "kiro", ordinal: 2, startedAt: "2026-12-16T12:00:00.000Z" },
      { run: "t1", task: "safari", title: "Fix Safari export button", agent: "kiro", session: "s-t1", ordinal: 1, startedAt: "2026-12-16T11:00:00.000Z", endedAt: "2026-12-16T11:30:00.000Z" },
      { run: "c1", agent: "claude", session: "s-c1", ordinal: 1, startedAt: "2026-12-16T10:00:00.000Z" },
    ]);
    // A run that ends is told again: its runs file is part of what the list watches.
    appendRun(at, { id: "t2", agent: "kiro", start: "continued", startedAt: "2026-12-16T12:00:00.000Z", endedAt: "2026-12-16T12:10:00.000Z" });
    fs.utimesSync(path.join(at, "runs.jsonl"), new Date(), new Date(Date.now() + 5000));
    expect(listProjects(dir)[0].agents?.[0]).toMatchObject({ run: "t2", endedAt: "2026-12-16T12:10:00.000Z" });
  });

  it("names a project without a name by its directory", () => {
    project("plain", { folder: "/w/plain" });
    expect(listProjects(dir)[0]).toMatchObject({ name: "plain" });
  });

  it("prints one JSON object without --watch", async () => {
    project("docs-site", { name: "Docs site", folder: "/w/docs" });
    const lines: string[] = [];
    await runProjectList({ dir, write: (line) => lines.push(line) });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).projects[0]).toMatchObject({ name: "Docs site", state: "idle" });
  });
});

describe("agents project icon", () => {
  it("writes the colour and letter or glyph, keeping the rest, and takes away what is the default", () => {
    const program = project("docs-site", { name: "Docs site", folder: "/w/docs", color: "teal", icon: { letter: "D" } });
    expect(setProjectIcon(program, { color: "plum", nerd: "nf-md-book" }, dir)).toEqual({ ok: true });
    expect(JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8"))).toEqual({ name: "Docs site", folder: "/w/docs", color: "plum", icon: { nerd: "nf-md-book" } });
    expect(setProjectIcon(program, {}, dir)).toEqual({ ok: true });
    expect(JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8"))).toEqual({ name: "Docs site", folder: "/w/docs" });
  });

  it("refuses a folder that is not one of this computer's projects", () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "elsewhere-"));
    fs.writeFileSync(path.join(elsewhere, "program.json"), "{}");
    expect(setProjectIcon(elsewhere, { color: "plum" }, dir)).toMatchObject({ ok: false });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });
});
