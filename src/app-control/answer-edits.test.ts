// An agent edits one of its own earlier posts (Projects and Threads, "Editing an answer").

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentAnswers, agentQuestions, editAnswer, pickAnswer, threadEditEvent } from "./answer-edits.js";
import { workerGuideLines } from "./briefs.js";
import { mcpArguments, MCP_TOOLS } from "./mcp.js";
import { appendEntry, openCard, readRecord, recordDir, rowLine, shownPosts } from "./record.js";
import { readQuestion, writeQuestion } from "./questions.js";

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

describe("a thread edits its open question to the user", () => {
  // Peter's work Mac, 2026-12-19: a thread matched the start of the question it had asked and was
  // told "None of your 2 posts holds" it.
  function asked(dir: string, text: string, at?: Date) {
    const card = appendEntry(dir, { kind: "card", card: `q-${Math.random().toString(36).slice(2, 7)}`, ask: "question", text }, at);
    writeQuestion(program, { id: card.card, task: "fix", from: "w-1", to: "user", text, askedAt: card.at, blocking: false, state: "open" });
    return card;
  }

  it("finds it by words from it, changes what the page, the row and Needs you show, and wakes its coordinator", () => {
    const dir = recordDir(program, "fix");
    fs.mkdirSync(dir, { recursive: true });
    appendEntry(dir, { kind: "post", text: "Mappen är städad." }, new Date("2026-12-19T08:00:00.000Z"));
    appendEntry(dir, { kind: "post", text: "Testerna går igenom." }, new Date("2026-12-19T08:01:00.000Z"));
    const card = asked(dir, "Får jag byta namn på mappen? Det rör två skript.", new Date("2026-12-19T08:02:00.000Z"));
    const record = { role: "worker", task: "fix", paneID: "%5", uuid: "w-1", parent: "c-1", program };
    const done = editAnswer({ program, dir, record, answers: agentAnswers(dir), questions: agentQuestions(dir), text: "Vänta med svaret: jag kollar först vem som använder mappen.", match: "Får jag byta namn", at: new Date("2026-12-19T08:05:00.000Z") });
    expect(done).toMatchObject({ question: card.card, woke: true, original: "Får jag byta namn på mappen? Det rör två skript." });
    const entries = readRecord(dir);
    expect(entries.find((entry) => entry.id === card.id)).toMatchObject({ text: "Får jag byta namn på mappen? Det rör två skript." });
    expect(openCard(entries)).toMatchObject({ card: card.card, text: "Vänta med svaret: jag kollar först vem som använder mappen.", edited: "2026-12-19T08:05:00.000Z" });
    expect(rowLine(entries)).toMatch(/^Vänta med svaret/);
    expect(shownPosts(entries).map((post) => post.text)).toEqual(["Mappen är städad.", "Testerna går igenom."]);
    expect(readQuestion(program, card.card)).toMatchObject({ state: "open", text: "Vänta med svaret: jag kollar först vem som använder mappen." });
    expect(queued("c-1")[0].text).toContain("Worker fix edited its open question to the user: \"Vänta med svaret");
  });

  it("picks the newer of a post and the open question that both hold the words", () => {
    const answers = [{ post: "p1", at: "2026-12-19T08:00:00.000Z", text: "Mappen heter gamla." }];
    const questions = [{ post: "c1", card: "q1", at: "2026-12-19T08:02:00.000Z", text: "Mappen heter gamla: byta?", open: true, question: true }];
    expect(pickAnswer(answers, { match: "mappen heter" }, questions)).toMatchObject({ question: true, answer: { card: "q1" } });
    expect(pickAnswer([{ ...answers[0], at: "2026-12-19T08:03:00.000Z" }], { match: "mappen heter" }, questions)).toMatchObject({ number: 1 });
    // Without --match, the latest post, as before.
    expect(pickAnswer(answers, {}, questions)).toMatchObject({ number: 1 });
    expect(pickAnswer([], {}, questions).error).toMatch(/--match with words from it/);
  });

  it("refuses a question the user answered, saying so", () => {
    const answers = [{ post: "p1", at: "2026-12-19T08:00:00.000Z", text: "Klart." }];
    const questions = [{ post: "c1", card: "q1", at: "2026-12-19T08:02:00.000Z", text: "Får jag byta namn på mappen?", open: false, question: true }];
    expect(pickAnswer(answers, { match: "byta namn" }, questions).error).toMatch(/question of yours the user has answered.*agents ask --user/);
  });

  it("names the starts of the posts and the open question when nothing holds the words", () => {
    const answers = Array.from({ length: 7 }, (_, index) => ({ post: `p${index}`, at: `2026-12-19T08:0${index}:00.000Z`, text: `Inlägg nummer ${index + 1} med **fet** text` }));
    const questions = [{ post: "c1", card: "q1", at: "2026-12-19T08:09:00.000Z", text: "Får jag byta namn på mappen?", open: true, question: true }];
    const { error } = pickAnswer(answers, { match: "något annat" }, questions);
    expect(error).toMatch(/^None of your 7 posts, nor your open question, holds "något annat"\./);
    expect(error).toContain('Your latest posts start: 3 "Inlägg nummer 3 med fet text"');
    expect(error).toContain('7 "Inlägg nummer 7 med fet text"');
    expect(error).not.toContain('2 "Inlägg');
    expect(error).toContain('Your open question starts: "Får jag byta namn på mappen?"');
    expect(pickAnswer(answers.slice(0, 2), { match: "zzz" }).error).toMatch(/^None of your 2 posts holds "zzz"\. Your posts start: 1 .*, 2 .*\. Match words/);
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
