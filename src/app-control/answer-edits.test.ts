// An agent edits one of its own earlier posts (Projects and Threads, "Editing an answer").

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentAnswers, editAnswer, pickAnswer, threadEditEvent } from "./answer-edits.js";
import { workerGuideLines } from "./briefs.js";
import { mcpArguments, MCP_TOOLS } from "./mcp.js";
import { appendEntry, readRecord, recordDir, shownPosts } from "./record.js";

let program: string;
beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "answer-edits-")); });
afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

function queued(uuid: string) {
  const dir = path.join(program, ".queue", uuid);
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith(".txt")).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
  } catch {
    return [];
  }
}

describe("an agent's posts", () => {
  it("are picked by words from them, by number, or the latest", () => {
    const answers = [{ text: "Första svaret om login" }, { text: "Andra svaret" }, { text: "Tredje  svaret om\nlogin" }];
    expect(pickAnswer(answers, {})).toMatchObject({ number: 3 });
    expect(pickAnswer(answers, { match: "SVARET OM login" })).toMatchObject({ number: 3 });
    expect(pickAnswer(answers, { match: "andra" })).toMatchObject({ number: 2 });
    expect(pickAnswer(answers, { turn: "1" })).toMatchObject({ number: 1 });
    expect(pickAnswer(answers, { turn: "-2" })).toMatchObject({ number: 2 });
    expect(pickAnswer(answers, { turn: "last" })).toMatchObject({ number: 3 });
    expect(pickAnswer(answers, { turn: "4" }).error).toMatch(/You have 3 posts/);
    expect(pickAnswer(answers, { match: "deploy" }).error).toMatch(/None of your 3 posts/);
    expect(pickAnswer([], {}).error).toMatch(/posted nothing/);
  });

  it("are matched as the user reads them, without Markdown's marks", () => {
    // Peter's work Mac, 2026-12-08: the words were in a post, with the path in backticks.
    const answers = [{ text: "Kontrolldokumentet finns i TEST." }, { text: "En sak till: `/admission/status` visar **3** records." }];
    expect(pickAnswer(answers, { match: "En sak till: /admission/status visar 3 records" })).toMatchObject({ number: 2 });
  });

  it("without match or turn are the post this turn made, not an older answer (feedback 2026-12-03)", () => {
    const dir = recordDir(program);
    appendEntry(dir, { kind: "post", text: "Från en tidigare session." });
    appendEntry(dir, { kind: "turn", phase: "end", outcome: "ok" });
    appendEntry(dir, { kind: "turn", phase: "start" });
    const now = appendEntry(dir, { kind: "post", text: "Nyss postat, med ett fel." });
    expect(pickAnswer(agentAnswers(dir), {}).answer.post).toBe(now.id);
  });
});

describe("the coordinator edits its own post", () => {
  it("changes the post the page shows, keeps what was written, and wakes nobody", () => {
    // Peter, 2026-12-05: the coordinator corrected a thread's name with agents edit, and the page
    // kept the wrong name (the edit went to its answers in thread.jsonl, which no page reads).
    const dir = recordDir(program);
    appendEntry(dir, { kind: "message", from: "user", text: "Hur går det?" });
    appendEntry(dir, { kind: "post", text: "Igång: prova-tradmenyn." });
    const wrong = appendEntry(dir, { kind: "post", text: "Jag har startat kartlagg-reglerna-for-lankar-i-split-och-tab." });
    const record = { role: "coordinator", paneID: "%1", uuid: "c-1" };
    const answers = agentAnswers(dir);
    expect(answers.map((answer) => answer.text)).toEqual(["Igång: prova-tradmenyn.", "Jag har startat kartlagg-reglerna-for-lankar-i-split-och-tab."]);
    const done = editAnswer({ program, dir, record, answers, text: "Jag har startat kartlagg-reglerna-for-lankar-i.", at: new Date("2026-12-05T12:51:58.000Z") });
    expect(done).toMatchObject({ number: 2, woke: false });
    const entries = readRecord(dir);
    expect(entries.find((entry) => entry.id === wrong.id)).toMatchObject({ text: "Jag har startat kartlagg-reglerna-for-lankar-i-split-och-tab." });
    expect(shownPosts(entries).at(-1)).toMatchObject({ id: wrong.id, text: "Jag har startat kartlagg-reglerna-for-lankar-i.", edited: "2026-12-05T12:51:58.000Z" });
    // A second edit picks the post by its new text, and replaces the first.
    const again = editAnswer({ program, dir, record, answers: agentAnswers(dir), text: "Startad: kartlagg-reglerna-for-lankar-i.", match: "lankar-i." });
    expect(again).toMatchObject({ number: 2 });
    expect(shownPosts(readRecord(dir)).map((post) => post.text)).toEqual(["Igång: prova-tradmenyn.", "Startad: kartlagg-reglerna-for-lankar-i."]);
    expect(fs.existsSync(path.join(program, ".queue"))).toBe(false);
  });
});

describe("a thread edits its own post", () => {
  it("changes the post on its page and wakes its coordinator with one short line", () => {
    const dir = recordDir(program, "fix");
    fs.mkdirSync(dir, { recursive: true });
    appendEntry(dir, { kind: "post", text: "Inloggningen fungerar igen." });
    appendEntry(dir, { kind: "post", text: "PR:en är mergad." });
    const record = { role: "worker", task: "fix", paneID: "%5", uuid: "w-1", parent: "c-1", program };
    const done = editAnswer({ program, dir, record, answers: agentAnswers(dir), text: "Inloggningen fungerar igen, utom med SSO.", match: "inloggningen", at: new Date("2026-11-28T11:00:00.000Z") });
    expect(done).toMatchObject({ number: 1, woke: true });
    expect(shownPosts(readRecord(dir))[0]).toMatchObject({ text: "Inloggningen fungerar igen, utom med SSO.", edited: "2026-11-28T11:00:00.000Z" });
    const lines = queued("c-1");
    expect(lines).toHaveLength(1);
    expect(lines[0].event).toMatchObject({ kind: "thread", thread: "fix", from: "worker:fix" });
    expect(lines[0].text).toContain("Worker fix edited its post 1 to the user: \"Inloggningen fungerar igen, utom med SSO.\"");
    expect(lines[0].text).toContain("nobody was notified");
  });

  it("says in its wake line which thread and post, with the start of the new text", () => {
    const event = threadEditEvent("/p", "fix", 2, `Ny text ${"x".repeat(400)}`);
    expect(event.summary).toMatch(/^Worker fix edited its post 2 to the user: "Ny text x+…"$/);
    expect(event.text).toMatch(/end your turn with \S*agents quiet/);
  });
});

describe("agents learn that they may edit (prompts only name the tool)", () => {
  it("is in WORKER.md and the MCP tools", () => {
    const text = workerGuideLines(program, "agents").join("\n");
    expect(text).toContain("## Editing a post");
    expect(text).toMatch(/agents'? edit/);
    expect(text).toMatch(/A new result or question\s+still goes in a new post/);
    expect(text).toMatch(/When an earlier post of yours\s+turns out wrong, correct that post too/);
    expect(text).toMatch(/only when it matters for the result/);
    expect(MCP_TOOLS.map((tool) => tool.name)).toContain("edit");
    expect(mcpArguments("edit", { text: "Ny text", match: "login" })).toEqual({ argv: ["edit", "Ny text", "--match", "login"] });
    expect(mcpArguments("edit", { text: "Ny text", turn: -2 })).toEqual({ argv: ["edit", "Ny text", "--turn", "-2"] });
    expect(mcpArguments("edit", { text: "x", turn: 1, match: "y" }).error).toMatch(/not both/);
  });
});
