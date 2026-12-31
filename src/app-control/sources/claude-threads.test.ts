import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { messagesOf, takeThreads, type CopiedThread } from "./claude-threads.js";

let program: string;
beforeEach(() => {
  program = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-threads-")));
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop" }));
});
afterEach(() => fs.rmSync(program, { recursive: true, force: true }));

const said = (n: number, who: "user" | "claude", text: string, time = `2026-12-24T10:00:0${n}Z`) => `=== cmsg_m${n} | ${time} | ${who}\n${text}\n`;
const thread = (text: string, more: Partial<CopiedThread> = {}): CopiedThread => ({ id: "cmsg_root", title: "Fix the cart", sha256: `h${text.length}`, text, ...more });
const lines = (task: string) => fs.readFileSync(path.join(program, "tasks", task, "conversation.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const shown = (task: string) => lines(task).filter((line) => line.kind !== "turn").map((line) => [line.kind, line.text]);
const none = { added: [], updated: [], continuedHere: [], unreadable: [] };
const first = said(1, "user", "Fix the cart\n\nIt is empty") + said(2, "claude", "Done.\n\n```sh\n=== not a head\n```");

it("makes a resolved thread, with a question and the user's choice in words", () => {
  const ask = JSON.stringify({ kind: "activity", tool: "ask_decision", decision: { question: "Release it?", options: [{ label: "Yes", consequence: "Now." }, { label: "No" }], recommended: 0, reason: "It is tested." } });
  const text = first + said(3, "claude", ask) + said(4, "claude", "{\"kind\":\"status\",\"text\":\"Working\"}") + said(5, "user", JSON.stringify({ kind: "activity", tool: "decide", decision_id: "cmsg_m3", option_index: 0 }));
  expect(takeThreads(program, [thread(text, { resolvedAt: "2026-12-24T12:00:00Z" })])).toEqual({ ...none, added: ["fix-the-cart"] });
  expect(shown("fix-the-cart")).toEqual([
    ["message", "Fix the cart\n\nIt is empty"], ["post", "Done.\n\n```sh\n=== not a head\n```"],
    ["post", "Release it?\n\n- **Yes** (recommended): Now.\n- **No**\n\nIt is tested."], ["message", "Yes"], ["resolved", undefined],
  ]);
  expect(lines("fix-the-cart").filter((line) => line.kind === "turn")).toHaveLength(2);
  expect(JSON.parse(fs.readFileSync(path.join(program, "tasks/fix-the-cart/task.json"), "utf8"))).toEqual({ task: "fix-the-cart", createdAt: "2026-12-24T10:00:01.000Z", title: "Fix the cart", resolved: "2026-12-24T12:00:00.000Z" });
  expect(fs.readdirSync(path.join(program, ".run")).filter((name) => name.startsWith("thread-"))).toEqual([]);
});

it("adds what is new to a thread that came before, and nothing twice", () => {
  takeThreads(program, [thread(first)]);
  expect(takeThreads(program, [thread(first)])).toEqual(none);
  // The first import knew its threads by the brief alone, and had parts of seconds.
  fs.rmSync(path.join(program, "sources.json"));
  const file = path.join(program, "tasks/fix-the-cart/conversation.jsonl");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("10:00:02.000Z", "10:00:02.700Z"));
  const more = thread(first + said(3, "user", "And the price") + said(4, "claude", "Done too."));
  expect(takeThreads(program, [more])).toEqual({ ...none, updated: ["fix-the-cart"] });
  expect(shown("fix-the-cart").map(([kind]) => kind)).toEqual(["message", "post", "message", "post", "resolved"]);
  expect(lines("fix-the-cart").filter((line) => line.kind === "turn")).toHaveLength(4);
  expect(takeThreads(program, [more])).toEqual(none);
  // A copy that holds only what came after the first import.
  expect(takeThreads(program, [thread(said(5, "user", "Thanks"))])).toEqual({ ...none, updated: ["fix-the-cart"] });
  expect(shown("fix-the-cart")).toHaveLength(6);
});

it("leaves a thread that went on here, and one the user took away", () => {
  takeThreads(program, [thread(first)]);
  const dir = path.join(program, "tasks/fix-the-cart");
  fs.writeFileSync(path.join(dir, "runs.jsonl"), "{}\n");
  const before = fs.readFileSync(path.join(dir, "conversation.jsonl"), "utf8");
  const more = thread(first + said(3, "user", "More"));
  expect(takeThreads(program, [more])).toEqual({ ...none, continuedHere: ["fix-the-cart"] });
  expect(fs.readFileSync(path.join(dir, "conversation.jsonl"), "utf8")).toBe(before);
  fs.rmSync(dir, { recursive: true });
  expect(takeThreads(program, [more])).toEqual(none);
  expect(fs.existsSync(dir)).toBe(false);
});

it("names two threads apart, takes secrets out, and says which copy cannot be read", () => {
  const other = { ...thread(said(1, "user", "API_KEY=abcdef123456")), id: "cmsg_two" };
  expect(takeThreads(program, [thread(first), other, { ...thread("no head"), id: "cmsg_bad" }, { ...thread(first), id: "cmsg_cut", text: undefined }]))
    .toEqual({ ...none, added: ["fix-the-cart", "fix-the-cart-2"], unreadable: ["cmsg_bad", "cmsg_cut"] });
  expect(JSON.stringify(lines("fix-the-cart-2"))).not.toContain("abcdef");
  expect(messagesOf(said(1, "user", "x", "yesterday"))).toBeUndefined();
});
