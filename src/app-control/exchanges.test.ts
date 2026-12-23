import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asksWithoutUser, claimWait, readExchange, takeWait, waitOnExchange, writeExchange, type PeerEnd } from "./exchanges.js";
import { mcpArguments } from "./mcp.js";
import { appendEntry, recordDir } from "./record.js";

let root: string, shop: string, hub: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "exchanges-"));
  [shop, hub] = ["shop", "hub"].map((name) => path.join(root, name));
  for (const dir of [shop, hub, ...["a", "b", "c"].map((task) => path.join(shop, "tasks", task))]) fs.mkdirSync(dir, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const long = "2026-01-01T00:00:00.000Z";
let count = 0;
const ask = (from: PeerEnd, to: PeerEnd, at = long) => writeExchange({ id: `m-${count += 1}`, at, from, to, text: "?" });

describe("how many questions two have asked without the user", () => {
  it("counts two threads as themselves, whoever asked, and not their other questions", () => {
    const [a, b, c] = ["a", "b", "c"].map((task) => ({ program: shop, task }));
    ask(a, b); ask(b, a); ask(a, c); ask({ program: shop }, a);
    expect(asksWithoutUser(a, b)).toBe(2);
    expect(asksWithoutUser(b, a)).toBe(2);
    expect(asksWithoutUser(c, b)).toBe(0);
  });

  it("counts two projects as wholes, whichever of their threads asks", () => {
    ask({ program: shop, task: "a" }, { program: hub }); ask({ program: shop, task: "b" }, { program: hub }); ask({ program: hub }, { program: shop });
    expect(asksWithoutUser({ program: shop }, { program: hub })).toBe(3);
  });

  it("starts again when the user writes to either, and not when an agent does or a card closes", () => {
    const a = { program: shop, task: "a" }, b = { program: shop, task: "b" };
    for (const _ of [1, 2, 3]) ask(a, b);
    appendEntry(recordDir(shop, "a"), { kind: "message", from: "coordinator", text: "Go on" });
    appendEntry(recordDir(shop, "a"), { kind: "answer", card: "q", choice: "closed" });
    appendEntry(recordDir(shop, "c"), { kind: "message", from: "user", text: "Elsewhere" });
    expect(asksWithoutUser(a, b)).toBe(3);
    appendEntry(recordDir(shop, "b"), { kind: "message", from: "user", text: "Go on" });
    expect(asksWithoutUser(a, b)).toBe(0);
  });
});

describe("an ask that waits", () => {
  it("is handed one answer: whoever takes the wait first has it", () => {
    const exchange = ask({ program: shop }, { program: hub });
    expect(readExchange(hub, exchange.id)).toEqual(exchange);
    expect(claimWait(exchange)).toBe(false);
    waitOnExchange(exchange, Date.now() + 10_000);
    expect(claimWait(exchange)).toBe(true);
    expect(claimWait(exchange)).toBe(false);
    expect(takeWait(exchange)).toBeUndefined();
    // One whose time is out gets nothing: the answer goes to the prompt.
    waitOnExchange(exchange, Date.now() - 1);
    expect(claimWait(exchange)).toBe(false);
  });
});

describe("the MCP tools", () => {
  it("ask and tell other threads and projects, and the coordinator without either", () => {
    expect(mcpArguments("ask", { question: "Which?" })).toEqual({ argv: ["ask", "Which?", "--to", "parent"] });
    expect(mcpArguments("ask", { question: "Which?", to: "fix-the-cart" })).toEqual({ argv: ["ask", "Which?", "--to", "fix-the-cart"] });
    expect(mcpArguments("ask", { question: "Which?", project: "Product hub", forward: ["last"], timeout_seconds: 5 }).argv)
      .toEqual(expect.arrayContaining(["ask", "Which?", "--project", "Product hub", "--forward", "last"]));
    expect(mcpArguments("send", { text: "FYI" })).toEqual({ argv: ["send", "FYI", "--to", "parent"] });
    expect(mcpArguments("send", { text: "FYI", project: "Product hub" })).toEqual({ argv: ["send", "FYI", "--project", "Product hub"] });
    expect(mcpArguments("send", { text: "Yes", reply_to: "m-1" })).toEqual({ argv: ["send", "Yes", "--reply-to", "m-1"] });
  });
});
