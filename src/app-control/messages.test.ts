import { describe, expect, it } from "vitest";
import { parseEnvelopeLine } from "../agent-envelope.js";
import { RIDING_GIST_LIMIT, RIDING_TEXT_LIMIT, THREADS_NOW, deliveryLine, messageEvent, enqueueMessage, readQueued, ridingEntries, stillWaitsLine, threadEvent, usersTurn, wakeLine, wakeSummary } from "./messages.js";
import { userWordsIn } from "../../web/acp-view/src/coordination.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("a message in a coordinator's thread", () => {
  it("says who wrote what in the line itself, its first 200 characters", () => {
    const long = "x".repeat(300);
    const user = threadEvent("/p", "ph01-jobs", "user", `Kan du ta med Safari också? ${long}`);
    expect(user.summary.startsWith('Worker ph01-jobs got a message from the user: "Kan du ta med Safari också? ')).toBe(true);
    expect(user.summary.length).toBeLessThanOrEqual(260);
    expect(user.event).toEqual({ kind: "thread", thread: "ph01-jobs", from: "agents" });
    expect(user.text).toContain("agents session-log --task ph01-jobs --program /p --json");
    const reply = threadEvent("/p", "ph01-jobs", "worker", "Klart, Safari är med.");
    expect(reply.summary).toBe('Worker ph01-jobs answered the user: "Klart, Safari är med."');
    expect(reply.event.from).toBe("worker:ph01-jobs");
  });

  it("keeps its preview when it waits in the queue", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-event-"));
    const event = threadEvent("/p", "t1", "worker", "y".repeat(250));
    const file = path.join(dir, "1-m.txt");
    fs.writeFileSync(file, `${JSON.stringify({ id: "m", summary: event.summary, text: event.text, event: event.event })}\n`);
    expect(readQueued(file).summary).toBe(event.summary);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("a done while words still wait for the thread", () => {
  it("names the user's and the coordinator's words, and nothing else that waits", () => {
    const program = fs.mkdtempSync(path.join(os.tmpdir(), "still-waits-"));
    expect(stillWaitsLine(program, "w-1")).toBeUndefined();
    enqueueMessage(program, "w-1", "CI is green", "Reminder", undefined, { event: { kind: "note" } });
    enqueueMessage(program, "w-1", "From worker ui: hi", "Message from ui", undefined, { event: { kind: "message", from: "worker:ui" } });
    expect(stillWaitsLine(program, "w-1")).toBeUndefined();
    enqueueMessage(program, "w-1", "From the user:\nPrices are whole öre", "Prices are whole öre", undefined, { lines: true, at: 1000, event: { kind: "message", from: "user" } });
    enqueueMessage(program, "w-1", "From your coordinator:\nKeep the old export", "Message from the coordinator", undefined, { lines: true, at: 2000, event: { kind: "message", from: "coordinator" } });
    const line = stillWaitsLine(program, "w-1")!;
    expect(line).toContain('the user\'s "Prices are whole öre" and your "Keep the old export"');
    expect(line).not.toContain("CI is green");
    expect(line).toContain("Do not tell the user it is done");
    expect(stillWaitsLine(program, "w-2")).toBeUndefined();
    fs.rmSync(program, { recursive: true, force: true });
  });
});

describe("the CLI's own reminder", () => {
  it("is protocol text, not data, from its queue to its line", () => {
    const program = fs.mkdtempSync(path.join(os.tmpdir(), "own-"));
    expect(messageEvent({ kind: "note", own: true })).toEqual({ kind: "note", from: "agents", own: true });
    expect(messageEvent({ kind: "note" })).toMatchObject({ words: "data" });
    expect(messageEvent({ kind: "note", from: "worker:ui", own: true })).toMatchObject({ words: "data" });
    const queued = { summary: "Reminder", text: "Post your answer.", event: messageEvent({ kind: "note", own: true }) };
    const line = parseEnvelopeLine(deliveryLine(program, [queued]))!;
    expect(line).toMatchObject({ kind: "note", from: "agents" });
    expect(line.words).toBeUndefined();
    fs.rmSync(program, { recursive: true, force: true });
  });
});

describe("a coordinator's start with the user's first words", () => {
  const start = { summary: "Coordinator of “Shop”", text: "Read the protocol.", event: { kind: "start" } };
  const goal = { summary: "Fix the cart", text: "From the user: Fix the cart\n\nand the search", event: { kind: "message", from: "user" } };
  const wake = { summary: "Worker ui is done", text: "Worker ui is done", event: { kind: "wake" } };

  it("is the user's message, and the file has both", () => {
    const program = fs.mkdtempSync(path.join(os.tmpdir(), "goal-"));
    const line = parseEnvelopeLine(deliveryLine(program, [start, goal]))!;
    expect(line).toMatchObject({ kind: "message", from: "user", words: "verbatim", summary: "Fix the cart" });
    const file = fs.readFileSync(line.file!, "utf8");
    expect(file).toContain("Read the protocol.");
    expect(file).toContain("From the user: Fix the cart\n\nand the search");
    fs.rmSync(program, { recursive: true, force: true });
  });

  it("leads with the start's ROLE sentence, which readers keep apart from the user's words", () => {
    const program = fs.mkdtempSync(path.join(os.tmpdir(), "goal-"));
    const role = { ...start, text: "ROLE: coordinator of the project in /p. Your protocol: /c.md; read it first.\n\nThe thread so far: nothing." };
    const typed = deliveryLine(program, [role, goal]);
    expect(typed).toContain('role="coordinator"');
    expect(typed).toContain("ROLE: coordinator of the project in /p. Your protocol: /c.md; read it first. The rest of your start is in the file this line names");
    expect(typed).not.toContain("The thread so far");
    expect(parseEnvelopeLine(typed)).toMatchObject({ kind: "message", from: "user", words: "verbatim", role: "coordinator", summary: "Fix the cart" });
    expect(parseEnvelopeLine(typed)!.lead).toMatch(/^ROLE: coordinator/);
    const worker = { ...start, text: "ROLE: worker. You work on thread \"ui\".", event: { kind: "start", thread: "ui" } };
    expect(parseEnvelopeLine(deliveryLine(program, [worker, goal]))).toMatchObject({ role: "worker", summary: "Fix the cart" });
    fs.rmSync(program, { recursive: true, force: true });
  });

  it("is not while an agent's word is among them, and a start alone is the CLI's", () => {
    const program = fs.mkdtempSync(path.join(os.tmpdir(), "goal-"));
    expect(parseEnvelopeLine(deliveryLine(program, [start, goal, wake]))).toMatchObject({ kind: "messages", words: "data" });
    expect(parseEnvelopeLine(deliveryLine(program, [start]))).toMatchObject({ kind: "start", from: "agents" });
    fs.rmSync(program, { recursive: true, force: true });
  });
});

describe("the user's message among the threads' notes", () => {
  const note = (name: string) => ({ name, entry: { summary: `Worker ${name} answered the user`, text: "", event: { kind: "thread", thread: name, from: "agents" } } });
  const said = { name: "2-u", entry: { summary: "du ska ha fått meddelande", text: "", event: { kind: "message", from: "user" } } };
  const start = { name: "0-s", entry: { summary: "Coordinator", text: "", event: { kind: "start" } } };

  it("goes in alone, so the turn is theirs and answers them, and the notes wait for the next", () => {
    expect(usersTurn([note("1-a"), said, note("3-b")])).toEqual(["2-u"]);
    expect(usersTurn([start, note("1-a"), said])).toEqual(["0-s", "2-u"]);
    const program = fs.mkdtempSync(path.join(os.tmpdir(), "turn-"));
    expect(parseEnvelopeLine(deliveryLine(program, [said.entry]))).toMatchObject({ from: "user", words: "verbatim" });
    fs.rmSync(program, { recursive: true, force: true });
  });

  it("carries the notes that waited after the user's words, as theirs, and short however many", () => {
    const program = fs.mkdtempSync(path.join(os.tmpdir(), "turn-"));
    const words = { summary: "hur går det?", text: "From the user: hur går det?", event: { kind: "message", from: "user" } };
    const thread = (n: number, length = 40) => ({ summary: `Worker t${n} posted`, text: `t${n} ${"x".repeat(length)}`, event: { kind: "thread", thread: `t${n}`, from: "agents" } });
    const digest = { summary: THREADS_NOW, text: "- t1: working\n- t2: done", event: { kind: "note", from: "agents" } };
    const riding = ridingEntries([digest, thread(1), thread(2)], { users: true });
    expect(riding[0].text).toMatch(/for knowing only\. Answer the user's message above first/);
    const line = deliveryLine(program, [words, ...riding]);
    const parsed = parseEnvelopeLine(line);
    expect(parsed).toMatchObject({ from: "user", words: "verbatim", summary: "hur går det?" });
    const file = fs.readFileSync(parsed!.file!, "utf8");
    // The user's words first, then the notes; a page's bubble shows their words alone.
    expect(file.indexOf("hur går det?")).toBeLessThan(file.indexOf("t1 x"));
    expect(file).toContain("- t2: done");
    expect(userWordsIn(file)).toBe("hur går det?");
    // A backlog: the digest and the newest notes whole, older ones by their gist, the oldest counted.
    const many = Array.from({ length: 60 }, (_, n) => thread(n, 900));
    const shaped = ridingEntries([digest, ...many], { users: true });
    const total = shaped.reduce((sum, entry) => sum + entry.text.length, 0);
    expect(total).toBeLessThan(RIDING_TEXT_LIMIT + RIDING_GIST_LIMIT * 400 + 400);
    expect(shaped.some((entry) => entry.text === digest.text)).toBe(true);
    expect(shaped.some((entry) => entry.text.startsWith("t59 "))).toBe(true);
    expect(shaped.some((entry) => entry.text.startsWith("t0 "))).toBe(false);
    expect(shaped.filter((entry) => /cut to its gist/.test(entry.text))).toHaveLength(RIDING_GIST_LIMIT);
    expect(shaped[0].text).toMatch(/older notes are left out; `agents status --overview`/);
    // Oldest first, as they waited.
    const whole = shaped.filter((entry) => /^t\d+ x/.test(entry.text)).map((entry) => Number(/^t(\d+)/.exec(entry.text)![1]));
    expect(whole).toEqual([...whole].sort((a, b) => a - b));
    // Without the user's words, nothing to say ahead of a short backlog.
    expect(ridingEntries([thread(1)])).toEqual([{ ...thread(1), riding: true }]);
    expect(ridingEntries([])).toEqual([]);
    fs.rmSync(program, { recursive: true, force: true });
  });

  it("leaves lines from agents alone together", () => {
    expect(usersTurn([note("1-a"), note("3-b")])).toEqual(["1-a", "3-b"]);
  });
});

describe("a wake line", () => {
  it("names the first of several messages too long to name together", () => {
    const program = fs.mkdtempSync(path.join(os.tmpdir(), "wake-"));
    fs.mkdirSync(path.join(program, "messages"));
    const entry = (summary: string) => ({ summary, text: summary, event: { kind: "wake" } });
    const line = deliveryLine(program, [entry(`Worker cart is done: ${"x".repeat(60)}`), entry("Worker search is blocked"), entry("Worker pay is done")], undefined);
    expect(line).toContain("Worker cart is done");
    expect(line).toContain("and 2 more");
    expect(line).not.toContain("3 messages");
    fs.rmSync(program, { recursive: true, force: true });
  });
});

describe("typing queued lines into a pane", () => {
  it("runs to the end: a line that reaches no pane waits again in the queue", async () => {
    const { typeQueuedLines } = await import("./ask.js");
    const { enqueueMessage, queueNames } = await import("./messages.js");
    const program = fs.mkdtempSync(path.join(os.tmpdir(), "type-queued-"));
    enqueueMessage(program, "u-1", "From the user: hej", "hej", "m-1", { event: { kind: "message", from: "user" } });
    const names = queueNames(program, "u-1", ".txt");
    expect(names).toHaveLength(1);
    expect(typeQueuedLines(program, "u-1", { paneID: "%999999" }, names, undefined)).toBe(false);
    expect(queueNames(program, "u-1", ".txt")).toEqual(names);
    fs.rmSync(program, { recursive: true, force: true });
  });
});

describe("the note beside a delivered line", () => {
  it("says each message's kind, a wake's summary and the screener's verdict, and no one's words", async () => {
    const { turnCause } = await import("../turn-usage.js");
    const program = fs.mkdtempSync(path.join(os.tmpdir(), "line-note-"));
    const note = { summary: 'Thread a posted: "secret words"', text: "Thread a posted: secret words", event: { kind: "thread", thread: "a", from: "worker:a" }, screened: "wake" };
    const wake = { summary: "Worker b is blocked", text: "Worker b is blocked: secret", event: { kind: "wake", thread: "b" } };
    const line = deliveryLine(program, [note, wake]);
    const file = parseEnvelopeLine(line)!.file!;
    const beside = fs.readFileSync(`${file}.json`, "utf8");
    expect(JSON.parse(beside)).toEqual({ entries: [{ kind: "thread", from: "worker:a", words: "data", screened: "wake" }, { kind: "wake", from: "agents", words: "data", summary: "Worker b is blocked" }] });
    expect(beside).not.toContain("secret");
    expect(turnCause(line)).toBe("blocked");
    expect(turnCause(deliveryLine(program, [note]))).toBe("note-woke");
    fs.rmSync(program, { recursive: true, force: true });
  });
});
