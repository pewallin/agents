import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enqueueMessage, queueNames, readQueued } from "./messages.js";
import { reviveSupervisor } from "./supervisor-control.js";
import { GOAL_AGAIN_MS, dropGoal, dropSent, giveGoal, giveGoalAgain, keepGoal, keepSent, linesAreIn, keptGoal, lineMark, noteGoalRefused, requeue, sentLines, sessionHas, showsMark, takenState } from "./taken.js";

const none = () => undefined;

describe("a line that was given to an agent", () => {
  let program: string;
  beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "taken-")); });
  afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

  it("is taken once its agent works, not when its host has it", () => {
    const sent = { at: 1000, paneID: "%999999", promptId: "p1", queued: [] };
    const host = (state: string) => ({ status: "working", prompt: () => ({ state }), sessionFile: none });
    expect(takenState(sent, host("sent"))).toBe("waiting");
    expect(takenState(sent, host("taken"))).toBe("taken");
    expect(takenState(sent, host("failed"))).toBe("refused");
  });

  it("goes by the agent's own signs where no host says", () => {
    const sent = { at: 1000, paneID: "%999999", queued: [] };
    expect(takenState(sent, { status: "working", sessionFile: none })).toBe("taken");
    expect(takenState(sent, { status: "attention", sessionFile: none })).toBe("unknown");
    expect(takenState(sent, { status: "idle", sessionFile: none })).toBe("waiting");
    expect(takenState(sent, { status: undefined, sessionFile: none })).toBe("unknown");
    // A turn no tick saw.
    const file = path.join(program, "transcript.jsonl");
    fs.writeFileSync(file, "{}");
    expect(takenState(sent, { status: "idle", sessionFile: () => ({ file }) })).toBe("taken");
  });

  it("typed into a TUI that was only starting is sent again, whatever its first hook and spinner say", () => {
    const mark = "20261201T080434-ab12.md";
    const line = `<agents-event kind="start">Coordinator of k - read /p/messages/${mark}</agents-event>`;
    expect(lineMark(line)).toBe(mark);
    // However the TUI wraps and frames it.
    expect(showsMark("│ read /p/messages/20261201T08 │\n│   0434-ab12.md │", mark)).toBe(true);
    const sent = { at: 100_000, paneID: "%999999", queued: [], mark, fresh: true };
    const splash = { status: "working", hook: undefined, screen: "Welcome to Kiro\n›  ask a question", sessionFile: none };
    expect(takenState(sent, { ...splash, now: 103_000 })).toBe("waiting");
    expect(takenState(sent, { ...splash, now: 107_000 })).toBe("refused");
    expect(takenState(sent, { ...splash, status: undefined, now: 107_000 })).toBe("refused");
    // Its hooks say it works, it stands in the conversation, or its session has it.
    expect(takenState(sent, { ...splash, hook: "working", now: 107_000 })).toBe("taken");
    expect(takenState(sent, { ...splash, screen: line, now: 107_000 })).toBe("taken");
    expect(takenState({ ...sent, seen: true }, { ...splash, now: 107_000 })).toBe("taken");
    const file = path.join(program, "session.jsonl");
    fs.writeFileSync(file, "{}");
    expect(takenState(sent, { ...splash, status: "idle", sessionFile: () => ({ file }), now: 107_000 })).toBe("refused");
    fs.writeFileSync(file, JSON.stringify({ text: line }));
    expect(takenState(sent, { ...splash, status: "idle", sessionFile: () => ({ file }), now: 107_000 })).toBe("taken");
  });

  it("is not taken by a question that came before the session, and goes back when its host is gone", () => {
    const quiet = path.join(program, "old.jsonl");
    fs.writeFileSync(quiet, "{}");
    fs.utimesSync(quiet, 1, 1);
    const sent = { at: 100_000, paneID: "%999999", promptId: "p1", queued: [] };
    const trust = { status: "attention", prompt: none, sessionFile: () => ({ file: quiet }) };
    expect(takenState(sent, { ...trust, now: 105_000 })).toBe("waiting");
    expect(takenState(sent, { ...trust, now: 120_000 })).toBe("refused");
    // A permission inside the turn the line began.
    fs.utimesSync(quiet, 110, 110);
    expect(takenState(sent, { ...trust, now: 120_000 })).toBe("taken");
  });

  it("New Project's goal is kept until an agent begins on that very message", () => {
    expect(keptGoal(program)).toBeUndefined();
    keepGoal(program, { text: "Build a page with today's date", messageId: "m1" });
    expect(dropGoal(program, ["m0", undefined])).toBe(false);
    expect(keptGoal(program)).toMatchObject({ text: "Build a page with today's date", messageId: "m1" });
    expect(dropGoal(program, ["m0", "m1"])).toBe(true);
    expect(keptGoal(program)).toBeUndefined();
  });

  it("gives the goal again to an agent started anew, or one that refused it, and to no other", () => {
    const now = 1_000_000;
    const record = { paneID: "%1", uuid: "c", panePid: 10 };
    const queue = () => queueNames(program, "c", ".txt").map((name) => readQueued(path.join(program, ".queue", "c", name))?.summary);
    const take = () => { for (const name of queueNames(program, "c", ".txt")) fs.rmSync(path.join(program, ".queue", "c", name)); };
    giveGoal(program, record, { text: "Fix the cart", start: { text: "You coordinate", summary: "Coordinator of Cart" } }, now);
    expect(queue()).toEqual(["Coordinator of Cart", "Fix the cart"]);
    // It waits in the queue; then it was typed in, and the agent may have it.
    expect(giveGoalAgain(program, { ...record, panePid: 11 }, now)).toBe(false);
    take();
    expect(giveGoalAgain(program, record, now + 3_600_000)).toBe(false);
    // Its agent left without having begun, and another one runs in the pane.
    expect(giveGoalAgain(program, { ...record, panePid: 11 }, now + 5_000)).toBe(true);
    expect(queue()).toEqual(["Coordinator of Cart", "Fix the cart"]);
    take();
    // Its host said it got nothing.
    noteGoalRefused(program, [keptGoal(program)!.messageId]);
    expect(giveGoalAgain(program, { ...record, panePid: 11 }, now + 10_000)).toBe(false);
    expect(giveGoalAgain(program, { ...record, panePid: 11 }, now + 5_000 + GOAL_AGAIN_MS)).toBe(true);
    take();
    dropGoal(program, [keptGoal(program)!.messageId]);
    expect(giveGoalAgain(program, { ...record, panePid: 12 }, now)).toBe(false);
  });

  it("was had by an agent that went when its session has it, which its run names where no hook did", () => {
    const mark = "20261201T080434-ab12.md";
    const file = path.join(program, "session.jsonl");
    fs.writeFileSync(file, JSON.stringify({ text: `read /p/messages/${mark}` }));
    const sent = { at: 1000, paneID: "%999999", queued: [], mark };
    const run = { agent: "kiro-cli", session: "s-1" };
    const find = (agent: string, id: string) => agent === "kiro-cli" && id === "s-1" ? file : undefined;
    expect(sessionHas(sent, undefined, () => ({ agent: "kiro-cli", sessionId: "s-1", file }), find)).toBe(true);
    expect(sessionHas(sent, run, none, find)).toBe(true);
    expect(sessionHas({ ...sent, mark: "20261201T080434-ffff.md" }, run, none, find)).toBe(false);
    expect(sessionHas(sent, { agent: "kiro-cli" }, none, find)).toBe(false);
  });

  it("is waited for by what is steered after it, while a process that lives still gives it", async () => {
    expect(await linesAreIn(program, "u1")).toBe(true);
    const giving = { paneID: "%1", queued: [{ name: "1-m-1.txt", entry: { id: "m-1", summary: "One", text: "One" } }] };
    const { file, at } = keepSent(program, "u1", { ...giving, typist: process.pid });
    expect(await linesAreIn(program, "u1", 150)).toBe(false);
    expect(await linesAreIn(program, "u2", 150)).toBe(true);
    setTimeout(() => keepSent(program, "u1", giving, at, file), 150);
    expect(await linesAreIn(program, "u1", 5_000)).toBe(true);
    // Whoever gave it is gone: it is the supervisor's to settle, and holds nothing up.
    keepSent(program, "u1", { ...giving, typist: 2 ** 30 }, at, file);
    expect(await linesAreIn(program, "u1", 150)).toBe(true);
  });

  it("goes back as it was queued when refused, three times at most", () => {
    const id = enqueueMessage(program, "u1", "Do it", "Do it");
    const take = () => {
      const [name] = queueNames(program, "u1", ".txt");
      const file = path.join(program, ".queue", "u1", name);
      const entry = readQueued(file);
      fs.rmSync(file);
      keepSent(program, "u1", { paneID: "%1", promptId: "p", queued: [{ name, entry, tries: entry.tries }] });
      return sentLines(program)[0];
    };
    for (const tries of [1, 2]) {
      const line = take();
      expect(requeue(program, "u1", line.sent)).toEqual([]);
      dropSent(line.file);
      const [name] = queueNames(program, "u1", ".txt");
      expect(readQueued(path.join(program, ".queue", "u1", name))).toMatchObject({ id, text: "Do it", tries });
    }
    const last = take();
    // One that came meanwhile and went in with it goes back all the same.
    const other = { name: "9-m-new.txt", entry: { id: "m-new", summary: "New", text: "New" } };
    expect(requeue(program, "u1", { ...last.sent, queued: [...last.sent.queued, other] })).toEqual([expect.objectContaining({ entry: expect.objectContaining({ id }) })]);
    expect(queueNames(program, "u1", ".txt")).toEqual(["9-m-new.txt"]);
    // An agent that went refused nothing: all of it goes back.
    expect(requeue(program, "u1", last.sent, { always: true })).toEqual([]);
    expect(queueNames(program, "u1", ".txt")).toHaveLength(2);
    dropSent(last.file);
    expect(sentLines(program)).toEqual([]);
  });
});

describe("a supervisor that died", () => {
  let program: string;
  beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "revive-")); fs.mkdirSync(path.join(program, ".run")); });
  afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

  it("is left alone when it ended by itself, or beats", () => {
    expect(reviveSupervisor(program)).toBe(false);
    fs.writeFileSync(path.join(program, ".run", "supervisor.pid"), "999999\n");
    fs.writeFileSync(path.join(program, ".run", "supervisor.json"), JSON.stringify({ pid: 999999, beatAt: Date.now() }));
    expect(reviveSupervisor(program)).toBe(false);
  });
});
