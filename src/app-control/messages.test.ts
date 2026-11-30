import { describe, expect, it } from "vitest";
import { parseEnvelopeLine } from "../agent-envelope.js";
import { deliveryLine, readQueued, threadEvent } from "./messages.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("a message in a coordinator's thread", () => {
  it("says who wrote what in the line itself, its first 200 characters", () => {
    const long = "x".repeat(300);
    const user = threadEvent("/p", "wi01-dts", "user", `Kan du ta med Safari också? ${long}`);
    expect(user.summary.startsWith('Worker wi01-dts got a message from the user: "Kan du ta med Safari också? ')).toBe(true);
    expect(user.summary.length).toBeLessThanOrEqual(260);
    expect(user.event).toEqual({ kind: "thread", thread: "wi01-dts", from: "agents" });
    expect(user.text).toContain("agents session-log --task wi01-dts --program /p --json");
    const reply = threadEvent("/p", "wi01-dts", "worker", "Klart, Safari är med.");
    expect(reply.summary).toBe('Worker wi01-dts answered the user: "Klart, Safari är med."');
    expect(reply.event.from).toBe("worker:wi01-dts");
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
