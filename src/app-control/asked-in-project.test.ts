// A thread's question in its project's chat: shown as it is asked, closed as it is answered, wherever.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { addEntries, appendEntry, readRecord, recordDir } from "./record.js";
import { aboutThread } from "./post.js";

const questions = [{ text: "Ship?", choices: [{ label: "Now" }, { label: "Later" }] }];

describe("a thread's question in the project's chat", () => {
  let program: string;
  let thread: string;
  const shown = () => readRecord(program).flatMap((entry) => (entry.kind === "asked" ? [entry] : []));
  beforeEach(() => {
    program = fs.mkdtempSync(path.join(os.tmpdir(), "asked-"));
    thread = recordDir(program, "price");
    fs.mkdirSync(thread, { recursive: true });
    fs.writeFileSync(path.join(thread, "task.json"), JSON.stringify({ title: "Show prices" }));
    appendEntry(program, { kind: "post", text: "Hi" });
  });

  it("stands there with its answers, and closes with the answer given in the thread", () => {
    appendEntry(thread, { kind: "post", text: "Not a question" });
    appendEntry(thread, { kind: "card", card: "q1", ask: "question", text: "Ship?", questions, background: "Long" });
    expect(shown()).toMatchObject([{ task: "price", title: "Show prices", card: "q1", text: "Ship?", questions }]);
    expect(shown()[0]).not.toHaveProperty("background");
    const answer = appendEntry(thread, { kind: "answer", card: "q1", text: "Now", pressed: true });
    expect(shown().at(-1)).toMatchObject({ card: "q1", answer: { at: answer.at, text: "Now", pressed: true } });
    appendEntry(thread, { kind: "answer", card: "q1", choice: "closed", closed: "The thread was resolved" });
    expect(shown()).toHaveLength(2);
  });

  it("says why one closed, has its edited words, and leaves with a question that was deleted", () => {
    const card = appendEntry(thread, { kind: "card", card: "q1", ask: "question", text: "Wich?" });
    appendEntry(thread, { kind: "edit", post: card.id, text: "Which?" });
    expect(shown().at(-1)).toMatchObject({ text: "Which?" });
    appendEntry(thread, { kind: "answer", card: "q1", choice: "closed", closed: "Withdrawn: solved" });
    expect(shown().at(-1)?.answer?.closed).toBe("Withdrawn: solved");
    const next = appendEntry(thread, { kind: "card", card: "q2", ask: "question", text: "And now?" });
    appendEntry(thread, { kind: "deleted", from: next.id, how: "none", said: { messages: 0, relayed: 0, posts: 0 } });
    expect(shown().at(-1)).toMatchObject({ card: "q2", answer: { closed: "Deleted in the thread" } });
  });

  it("takes those that come from another computer once, and no permission", () => {
    const entry = { id: "c-1", at: "2027-01-01T10:00:00.000Z", kind: "card" as const, card: "q1", ask: "question" as const, text: "Ship?" };
    addEntries(thread, [entry]);
    addEntries(thread, [entry]);
    appendEntry(thread, { kind: "card", card: "p1", ask: "permission", text: "May it?" });
    expect(shown().map(({ card }) => card)).toEqual(["q1"]);
  });

  it("is nowhere when the project has no chat of its own (the computer a thread runs on)", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "asked-"));
    fs.mkdirSync(recordDir(other, "price"), { recursive: true });
    appendEntry(recordDir(other, "price"), { kind: "card", card: "q1", ask: "question", text: "Ship?" });
    expect(readRecord(other)).toEqual([]);
  });
});

describe("the thread a coordinator's post is about", () => {
  const threads = [{ task: "show-prices", title: "Show prices" }, { task: "menu", title: "Menu" }, { task: "fix-export", title: "Fix export" }];
  const about = (text: string, given?: string) => aboutThread("/p", text, given, threads);
  it("is the only one the text names, by title or task, whole", () => {
    expect(about("**Show prices** is done.")).toEqual({ task: "show-prices", title: "Show prices" });
    expect(about("`fix-export` waits.")).toEqual({ task: "fix-export", title: "Fix export" });
    expect(about("Show pricesheet is done.")).toBeUndefined();
    expect(about("Show prices is done, Fix export is not.")).toBeUndefined();
    expect(about("Nothing waits on you.")).toBeUndefined();
    expect(about("```\nShow prices\n```")).toBeUndefined();
  });
  it("is the one it says, or none", () => {
    expect(about("Both are done: Show prices and Fix export", "fix-export")).toEqual({ task: "fix-export", title: "Fix export" });
    expect(about("Show prices is done.", "none")).toBeUndefined();
  });
});
