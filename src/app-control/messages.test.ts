import { describe, expect, it } from "vitest";
import { parseEnvelopeLine } from "../agent-envelope.js";
import { deliveryLine, readQueued, threadEvent, usersTurn, wakeLine, wakeSummary } from "./messages.js";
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

  it("leaves lines from agents alone together", () => {
    expect(usersTurn([note("1-a"), note("3-b")])).toEqual(["1-a", "3-b"]);
  });
});

describe("a wake line", () => {
  it("says that the agent died in its turn, not that it stopped", () => {
    expect(wakeSummary("cart", "ended")).toBe("Worker cart's agent ended in its turn");
    const line = wakeLine("/p", "cart", "stopped", "Half way", undefined, { ended: true });
    expect(line).toMatch(/ended in the middle of it/);
    expect(line).toMatch(/agents'? send --to cart/);
    expect(line).not.toMatch(/stopped without a report/);
  });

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
