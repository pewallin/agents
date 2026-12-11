import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cutPi, cutSession, promptIndex } from "./session-cut.js";

describe("finding the prompt that brought a message", () => {
  const prompts = [
    '<agents-event kind="start">Your start</agents-event>',
    '<agents-event kind="message" id="m-1" from="user">Bygg   exporten</agents-event>',
    "From your coordinator:\nGör x",
    '<agents-event kind="message" id="m-2" from="user">Fel tråd ‹b></agents-event>',
    '<agents-event kind="message" from="coordinator">Message from the coordinator</agents-event>',
  ];
  it("by its id, then its words, then the nth coordinator line from the end", () => {
    expect(promptIndex(prompts, { id: "m-2" })).toBe(3);
    expect(promptIndex(prompts, { id: "m-9", text: "Bygg\nexporten" })).toBe(1);
    expect(promptIndex(prompts, { text: "Fel tråd <b>" })).toBe(3);
    expect(promptIndex(prompts, { fromCoordinator: 1 })).toBe(4);
    expect(promptIndex(prompts, { fromCoordinator: 2 })).toBe(2);
    expect(promptIndex(prompts, { id: "m-9", text: "inget" })).toBe(-1);
  });

  it("says why for an agent that cannot cut one message", async () => {
    expect(await cutSession("copilot", "s", undefined, { id: "m-1" })).toEqual({ why: "Copilot cannot forget one message in its session" });
  });
});

describe("a cut Pi session", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cut-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const now = new Date("2026-12-11T11:00:00.000Z");
  const user = (id: string, parentId: string | null, text: string) => ({ type: "message", id, parentId, timestamp: "t", message: { role: "user", content: [{ type: "text", text }] } });
  const answer = (id: string, parentId: string, text: string) => ({ type: "message", id, parentId, timestamp: "t", message: { role: "assistant", content: [{ type: "text", text }] } });

  function session(entries: object[]): string {
    const file = path.join(dir, "2026-12-11T10-00-00-000Z_s1.jsonl");
    fs.writeFileSync(file, [{ type: "session", version: 3, id: "s1", timestamp: "t", cwd: "/w" }, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return file;
  }

  it("is a new file with the active branch up to the entry before the prompt", () => {
    const file = session([
      user("a", null, '<agents-event id="m-1">Bygg</agents-event>'),
      answer("b", "a", "Klart"),
      // An abandoned branch from b, then the active one.
      user("x", "b", "gammal gren"),
      user("c", "b", '<agents-event id="m-2">Fel tråd</agents-event>'),
      answer("d", "c", "Jag byter färg"),
    ]);
    const result = cutPi("s1", { id: "m-2" }, () => file, now);
    expect("session" in result).toBe(true);
    const id = (result as { session: string }).session;
    const copy = fs.readdirSync(dir).find((name) => name.endsWith(`_${id}.jsonl`))!;
    const lines = fs.readFileSync(path.join(dir, copy), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({ type: "session", id, parentSession: file, cwd: "/w" });
    expect(lines.slice(1).map((entry) => entry.id)).toEqual(["a", "b"]);
    // The old session is left as it was.
    expect(fs.readFileSync(file, "utf8").split("\n").filter(Boolean)).toHaveLength(6);
  });

  it("says why when the message is its first prompt or is not there", () => {
    const file = session([user("a", null, '<agents-event id="m-1">Bygg</agents-event>'), answer("b", "a", "Klart")]);
    expect(cutPi("s1", { id: "m-1" }, () => file, now)).toEqual({ why: "the message was the first thing its session got" });
    expect(cutPi("s1", { id: "m-7" }, () => file, now)).toEqual({ why: "the message was not found in its session" });
  });
});
