import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queueNames, readQueued, RIDER_SUFFIX } from "./messages.js";
import { isEmoji, react, REACTION_HOLD_MS } from "./react.js";
import { appendEntry, asksInWords, reactionsOf, readRecord, recordDir } from "./record.js";

let program: string;
let supervised: number;
const AGENT = "agent-1";
beforeEach(() => {
  program = fs.mkdtempSync(path.join(os.tmpdir(), "react-"));
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Docs site" }));
  supervised = 0;
});
afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

const post = (text: string) => appendEntry(recordDir(program), { kind: "post", text }).id;
const does = (id: string, emoji?: string, more = {}) => react(program, undefined, id, emoji, { supervise: () => { supervised += 1; }, address: () => AGENT, now: 1000, ...more });
const waiting = () => queueNames(program, AGENT, RIDER_SUFFIX).map((name) => readQueued(path.join(program, ".queue", AGENT, name))!);
/** Its agent got what waited. */
const taken = () => { for (const name of queueNames(program, AGENT, RIDER_SUFFIX)) fs.rmSync(path.join(program, ".queue", AGENT, name)); };

describe("a reaction to a post", () => {
  it("rides with the next line when nothing was asked, and starts nobody", () => {
    const id = post("The pictures are in the **guide** now.");
    expect(does(id, "❤️")).toMatchObject({ told: "next" });
    expect(waiting()).toMatchObject([{ summary: '❤️ on "The pictures are in the guide now."', event: { kind: "reaction", from: "user", words: "verbatim", replyTo: id } }]);
    expect(waiting()[0].due).toBeUndefined();
    expect(supervised).toBe(0);
    // 👍 on what asked nothing is a remark too.
    expect(does(post("All suites are green."), "👍")).toMatchObject({ told: "next" });
  });

  it("answers a post that asked in words: 👍 and 👎 start its agent in a moment, and the question no longer stands", () => {
    const id = post("The guide is done. Should I add the shortcuts too?");
    expect(does(id, "🎉")).toMatchObject({ told: "next" });
    expect(asksInWords(readRecord(recordDir(program)))).toBeDefined();
    expect(does(id, "👍")).toMatchObject({ told: "soon" });
    expect(waiting()).toMatchObject([{ summary: '👍 on "The guide is done. Should I add the shortcuts too?"', due: 1000 + REACTION_HOLD_MS }]);
    expect(supervised).toBe(1);
    expect(asksInWords(readRecord(recordDir(program)))).toBeUndefined();
  });

  it("is as if it never was when it is taken back before its agent got it, and told when it did", () => {
    const id = post("Should I add the shortcuts too?");
    does(id, "👍");
    expect(does(id)).toEqual({ reaction: expect.any(String) });
    expect(waiting()).toEqual([]);
    expect(reactionsOf(readRecord(recordDir(program))).get(id)?.emoji).toBeUndefined();
    expect(asksInWords(readRecord(recordDir(program)))).toBeDefined();
    does(id, "👍");
    taken();
    expect(does(id, "👎")).toMatchObject({ told: "soon" });
    expect(waiting()).toMatchObject([{ summary: '👎 (was 👍) on "Should I add the shortcuts too?"' }]);
    taken();
    expect(does(id)).toMatchObject({ told: "soon" });
    expect(waiting()).toMatchObject([{ summary: 'The user took back 👎 on "Should I add the shortcuts too?"', due: 1000 + REACTION_HOLD_MS }]);
  });

  it("answers nothing once the user has written after the question", () => {
    const id = post("Should I add the shortcuts too?");
    appendEntry(recordDir(program), { kind: "message", from: "user", text: "Yes" });
    expect(does(id, "👍")).toMatchObject({ told: "next" });
  });

  it("does nothing twice, and takes one emoji under a post that is there", () => {
    const id = post("Done.");
    does(id, "👍", { cid: "s1" });
    expect(does(id, "❤️", { cid: "s1" })).toEqual({ already: true });
    expect(does(id, "👍")).toEqual({ already: true });
    expect(waiting()).toHaveLength(1);
    expect(["👍", "❤️", "👍🏽", "👩‍💻", "🇸🇪", "1️⃣"].every(isEmoji)).toBe(true);
    expect(["ok", "👍👍", "", "1", "--off", "a"].some(isEmoji)).toBe(false);
  });
});
