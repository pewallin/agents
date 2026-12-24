import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answeredInWords, appendEntry, asksInWords, appendRun, failure, newRunID, openCard, readRecord, readRuns, plainLine, readSteps, recordDir, recordState, rowLine, shownPosts, updateRun, writeSteps } from "./record.js";

let program: string;
beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "record-")); });
afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

describe("a thread's record", () => {
  it("keeps entries in order, reads after an id, and leaves no lock", () => {
    const dir = recordDir(program, "ph-03");
    const message = appendEntry(dir, { kind: "message", from: "user", text: "  Bygg det\r\nnu ", via: "page" });
    const post = appendEntry(dir, { kind: "post", run: "run-1", text: "Jag börjar." });
    expect(readRecord(dir).map((entry) => entry.kind)).toEqual(["message", "post"]);
    expect(readRecord(dir)[0]).toMatchObject({ from: "user", text: "Bygg det\nnu" });
    expect(readRecord(dir, { after: message.id })).toEqual([post]);
    expect(fs.existsSync(path.join(dir, "record.lock"))).toBe(false);
    expect(dir).toBe(path.join(program, "tasks", "ph-03"));
    expect(recordDir(program)).toBe(program);
  });

  it("says what its agent still asks in its own posts, until the user writes or the question is edited away", () => {
    const dir = recordDir(program);
    const asks = () => asksInWords(readRecord(dir));
    appendEntry(dir, { kind: "message", from: "user", text: "Why is it slow?", via: "page" });
    expect(asks()).toBeUndefined();
    const post = appendEntry(dir, { kind: "post", text: "The shell loads **nvm** at start (see v1.2.3).\n\nShall I load `nvm` only when it is used? It is safe." });
    appendEntry(dir, { kind: "post", text: "The thread has begun." });
    expect(asks()).toBe("Shall I load nvm only when it is used?");
    appendEntry(dir, { kind: "edit", post: post.id, text: "The shell loads nvm at start. You settled the rest in the thread." });
    expect(asks()).toBeUndefined();
    appendEntry(dir, { kind: "post", text: "One or two?" });
    expect(asks()).toBe("One or two?");
    appendEntry(dir, { kind: "message", from: "user", text: "Two", via: "page" });
    expect(asks()).toBeUndefined();
    appendEntry(dir, { kind: "post", text: "Done: https://example.com/?a=1 and\n```\nis it?\n```" });
    expect(asks()).toBeUndefined();
  });

  it("shows an edited post with its new text", () => {
    const dir = recordDir(program, "a");
    const post = appendEntry(dir, { kind: "post", text: "Fel." });
    appendEntry(dir, { kind: "edit", post: post.id, text: "Rätt." });
    expect(shownPosts(readRecord(dir))).toEqual([expect.objectContaining({ id: post.id, text: "Rätt.", edited: expect.any(String) })]);
  });

  it("takes a question as answered once its agent had the user's answer in words and a turn ended since", () => {
    const dir = recordDir(program, "w");
    const entry = (input: Parameters<typeof appendEntry>[1]) => appendEntry(dir, input);
    entry({ kind: "turn", run: "r1", phase: "start" });
    entry({ kind: "card", card: "q1", ask: "question", text: "Får jag ta bort den gamla tabellen?" });
    entry({ kind: "turn", run: "r1", phase: "end", outcome: "ok" });
    // The coordinator's own words answer nothing; the user's, passed on, do once a turn took them.
    entry({ kind: "message", from: "coordinator", text: "Vänta lite" });
    expect(answeredInWords(readRecord(dir))).toBeUndefined();
    entry({ kind: "message", from: "coordinator", text: "Från användaren: ja", forwarded: [{ id: "m-1", at: new Date().toISOString(), text: "ja" }] });
    expect(answeredInWords(readRecord(dir))).toBeUndefined();
    entry({ kind: "turn", run: "r1", phase: "start" });
    entry({ kind: "turn", run: "r1", phase: "end", outcome: "failed", why: "nätet" });
    expect(answeredInWords(readRecord(dir))).toBeUndefined();
    entry({ kind: "turn", run: "r1", phase: "start" });
    entry({ kind: "post", text: "Tack för ditt ja, tabellen är borta." });
    entry({ kind: "turn", run: "r1", phase: "end", outcome: "ok" });
    expect(answeredInWords(readRecord(dir))?.card).toBe("q1");
    // A permission is never answered so.
    const other = recordDir(program, "p");
    appendEntry(other, { kind: "card", card: "p1", ask: "permission", text: "May it: Run rm?" });
    appendEntry(other, { kind: "message", from: "user", text: "ja" });
    appendEntry(other, { kind: "turn", run: "r1", phase: "end", outcome: "ok" });
    expect(answeredInWords(readRecord(other))).toBeUndefined();
  });

  it("is not working once its turn took what was steered in, or its subagent ended mid-turn", () => {
    // Peter, 2026-12-17: rows and page titles spun after the agent was done.
    const dir = recordDir(program, "s");
    appendRun(dir, { id: "r1", agent: "claude", start: "fresh", startedAt: new Date().toISOString() });
    appendEntry(dir, { kind: "message", from: "user", text: "Gör det" });
    appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
    appendEntry(dir, { kind: "message", from: "user", text: "och testerna", steer: true });
    appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome: "ok" });
    expect(recordState(readRecord(dir), readRuns(dir))).toBe("idle");
    appendEntry(dir, { kind: "message", from: "user", text: "En sak till" });
    expect(recordState(readRecord(dir), readRuns(dir))).toBe("working");
    appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
    expect(recordState(readRecord(dir), readRuns(dir))).toBe("working");
    updateRun(dir, "r1", { endedAt: new Date().toISOString(), why: "its window is gone" });
    expect(recordState(readRecord(dir), readRuns(dir))).toBe("idle");
  });

  it("knows its state from the record alone", () => {
    const dir = recordDir(program, "a");
    const state = () => recordState(readRecord(dir));
    expect(state()).toBe("idle");
    appendEntry(dir, { kind: "message", from: "user", text: "Gör det" });
    expect(state()).toBe("working");
    appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
    expect(state()).toBe("working");
    appendEntry(dir, { kind: "card", card: "q1", ask: "question", text: "Vilken databas? Postgres eller SQLite." });
    expect(state()).toBe("needs-you");
    expect(rowLine(readRecord(dir))).toBe("Vilken databas?");
    appendEntry(dir, { kind: "answer", card: "q1", text: "Postgres" });
    expect(openCard(readRecord(dir))).toBeUndefined();
    expect(state()).toBe("working");
    appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome: "ok" });
    expect(state()).toBe("idle");
    appendEntry(dir, { kind: "message", from: "user", text: "Och testerna?" });
    appendEntry(dir, { kind: "turn", run: "r2", phase: "start" });
    appendEntry(dir, { kind: "turn", run: "r2", phase: "end", outcome: "interrupted", why: "Claude avslutades" });
    expect(state()).toBe("failed");
    expect(failure(readRecord(dir))).toMatchObject({ outcome: "interrupted", why: "Claude avslutades" });
    // A report changes nothing the user sees; anything else after the failure does.
    appendEntry(dir, { kind: "report", text: "state: half done" });
    expect(state()).toBe("failed");
    appendEntry(dir, { kind: "post", text: "Jag fortsätter." });
    expect(state()).toBe("idle");
    appendEntry(dir, { kind: "resolved", who: "user" });
    expect(state()).toBe("resolved");
    appendEntry(dir, { kind: "reopened", who: "user" });
    expect(state()).toBe("idle");
  });

  it("says where a thread stands in plain words: its status, else its last post", () => {
    const dir = recordDir(program, "a");
    // A thread that has said nothing has no line: its brief is not a status.
    expect(rowLine(readRecord(dir))).toBeUndefined();
    appendEntry(dir, { kind: "post", text: "Läget: [api #14](https://example.com/pull/14) är **mergad**, se https://example.com/x. Mer sen." });
    expect(rowLine(readRecord(dir))).toBe("Läget: api #14 är mergad, se.");
    appendEntry(dir, { kind: "post", text: "Parsern är klar. PR:en är uppe.", status: "PR uppe, CI kör" });
    expect(rowLine(readRecord(dir))).toBe("PR uppe, CI kör");
    // A report's line is a status too; the newest status stands.
    appendEntry(dir, { kind: "report", text: "Väntar på ditt ja till deploy\n\nDetaljer här." });
    expect(rowLine(readRecord(dir))).toBe("Väntar på ditt ja till deploy");
    // A later post that gives no status is newer news than the status before it.
    appendEntry(dir, { kind: "post", text: "Deployen är klar. Allt grönt.", at: new Date(Date.now() + 1000).toISOString() });
    expect(rowLine(readRecord(dir))).toBe("Deployen är klar.");
  });

  it("strips Markdown and links to plain text", () => {
    expect(plainLine("## Rubrik\n- [AB-758](https://x.atlassian.net/browse/AB-758) `code` _kursiv_ (https://x.y)")).toBe("Rubrik AB-758 code kursiv");
  });
});

describe("a thread's subagents and steps", () => {
  it("keeps each run as it stands, newest first", () => {
    const dir = recordDir(program, "a");
    const first = appendRun(dir, { id: newRunID(new Date("2026-12-02T10:00:00Z")), agent: "kiro", start: "fresh", startedAt: "2026-12-02T10:00:00.000Z" });
    appendRun(dir, { id: "run-2", agent: "claude", start: "replaced", why: "stopped responding", startedAt: "2026-12-02T11:00:00.000Z" });
    updateRun(dir, first.id, { endedAt: "2026-12-02T10:30:00.000Z", session: "s1" });
    const runs = readRuns(dir);
    expect(runs.map((run) => run.id)).toEqual(["run-2", first.id]);
    expect(runs[1]).toMatchObject({ agent: "kiro", session: "s1", endedAt: "2026-12-02T10:30:00.000Z" });
  });

  it("replaces the step list whole, and an empty list removes it", () => {
    const dir = recordDir(program, "a");
    writeSteps(dir, ["Läs", "Bygg", "Testa"], 5);
    expect(readSteps(dir)).toMatchObject({ steps: ["Läs", "Bygg", "Testa"], done: 3 });
    writeSteps(dir, [], 0);
    expect(readSteps(dir)).toBeUndefined();
  });
});

describe("a thread's steps", () => {
  it("reads an agent's own todo list, as its host writes it, as texts and how many are done", async () => {
    const { readSteps } = await import("./record.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steps-"));
    fs.writeFileSync(path.join(dir, "steps.json"), JSON.stringify({ at: "2026-12-03T10:00:00Z", steps: [{ text: "Bygg", status: "completed" }, { text: "Testa", status: "in_progress" }] }));
    expect(readSteps(dir)).toEqual({ steps: ["Bygg", "Testa"], done: 1, at: "2026-12-03T10:00:00Z" });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("what an agent writes to the user", () => {
  it("is more than a remark: a paragraph, a list, or some length", async () => {
    const { saysToUser } = await import("./record.js");
    expect(saysToUser("Let me check the logs.")).toBe(false);
    expect(saysToUser("Klart i TEST.\n\nNu kan du starta PROD.")).toBe(true);
    expect(saysToUser("Nu kan du:\n1. Avbryta\n2. Starta")).toBe(true);
    expect(saysToUser("x".repeat(160))).toBe(true);
  });
});
