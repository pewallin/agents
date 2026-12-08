// The coordinator knows what goes on in its threads (Peter, 2026-12-08): notes that ride with its
// next line or go in by themselves once due, and a digest of its open threads when its context lost
// them. Names here are made up.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { QUESTION_NOTE_DUE_MS, RIDER_SUFFIX, THREAD_NOTE_DUE_MS, THREADS_NOW, enqueueThreadEvent, enqueueThreadNote, enqueueThreadsNow, promoteDueRiders, queueNames, readQueued } from "./messages.js";
import { recordUserQuestion } from "./questions.js";
import { appendEntry, appendRun, recordDir } from "./record.js";
import { threadsDigest } from "./threads.js";
import { freshPrompt } from "./record-send.js";

const COORDINATOR = "22222222-2222-4222-8222-222222222222";

function newProgram() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "thread-notes-"));
}

function queued(program: string, suffix: string) {
  return queueNames(program, COORDINATOR, suffix).map((name) => readQueued(path.join(program, ".queue", COORDINATOR, name)));
}

describe("a thread's note for its coordinator", () => {
  it("rides with the coordinator's next line, and goes in by itself once due", () => {
    const program = newProgram();
    const now = 1_000_000;
    enqueueThreadEvent(program, COORDINATOR, "lamp-fix", "user", "Kan du ta Safari också?", now);
    enqueueThreadNote(program, COORDINATOR, "lamp-fix", "post", "Klart: lampan blinkar inte längre.", now);
    enqueueThreadNote(program, COORDINATOR, "menu-copy", "question", "Ska knappen heta Spara eller Klar?", now);
    expect(queued(program, ".txt")).toEqual([]);
    // Written in the same millisecond: in no order of their own.
    const notes = queued(program, RIDER_SUFFIX).sort((a, b) => a.summary.localeCompare(b.summary));
    expect(notes.map((note) => note.summary)).toEqual([
      'Thread lamp-fix posted: "Klart: lampan blinkar inte längre."',
      'Thread menu-copy asked the user: "Ska knappen heta Spara eller Klar?"',
      'Worker lamp-fix got a message from the user: "Kan du ta Safari också?"',
    ]);
    expect(notes.map((note) => note.due)).toEqual([now + THREAD_NOTE_DUE_MS, now + QUESTION_NOTE_DUE_MS, now + THREAD_NOTE_DUE_MS]);
    expect(notes[0].event).toMatchObject({ kind: "thread", thread: "lamp-fix", from: "worker:lamp-fix" });
    expect(notes[0].text).toContain("quiet");
    // Not yet due: they wait, and keep a supervisor.
    expect(promoteDueRiders(program, COORDINATOR, now + 1000)).toEqual({ promoted: 0, waiting: 3 });
    // The question is due first; the others ride with it.
    expect(promoteDueRiders(program, COORDINATOR, now + QUESTION_NOTE_DUE_MS)).toEqual({ promoted: 1, waiting: 2 });
    expect(queued(program, ".txt").map((note) => note.event.thread)).toEqual(["menu-copy"]);
    expect(promoteDueRiders(program, COORDINATOR, now + THREAD_NOTE_DUE_MS)).toEqual({ promoted: 2, waiting: 0 });
    expect(queued(program, RIDER_SUFFIX)).toEqual([]);
  });

  it("is written for a thread's question to the user", () => {
    const program = newProgram();
    recordUserQuestion(program, { task: "menu-copy", uuid: "11111111-1111-4111-8111-111111111111", parent: COORDINATOR, paneID: "%1" }, "Spara eller Klar?");
    expect(queued(program, RIDER_SUFFIX).map((note) => note.summary)).toEqual(['Thread menu-copy asked the user: "Spara eller Klar?"']);
  });

  it("a newer digest of the threads takes the place of one still waiting", () => {
    const program = newProgram();
    enqueueThreadsNow(program, COORDINATOR, "Open threads now\n- a: idle");
    enqueueThreadsNow(program, COORDINATOR, "Open threads now\n- a: working");
    const digests = queued(program, RIDER_SUFFIX);
    expect(digests.map((note) => note.summary)).toEqual([THREADS_NOW]);
    expect(digests[0].text).toBe("Open threads now\n- a: working");
    expect(digests[0].due).toBeUndefined();
  });
});

describe("the threads' digest", () => {
  it("says where each open thread stands, one line each, and leaves resolved ones out", () => {
    const program = newProgram();
    const thread = (task: string, title: string) => {
      const dir = recordDir(program, task);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ title, createdAt: "2026-12-01T10:00:00.000Z" }));
      appendRun(dir, { id: `r-${task}`, agent: "claude", start: "fresh", startedAt: "2026-12-01T10:00:00.000Z" });
      return dir;
    };
    const asks = thread("menu-copy", "Byt text på menyknappen");
    appendEntry(asks, { kind: "message", from: "user", text: "Byt texten" }, new Date("2026-12-01T10:00:00Z"));
    appendEntry(asks, { kind: "card", card: "q-1", ask: "question", text: "Ska knappen heta Spara eller Klar?" }, new Date("2026-12-01T10:05:00Z"));
    const posted = thread("lamp-fix", "Laga lampan som blinkar");
    appendEntry(posted, { kind: "message", from: "user", text: "Lampan blinkar" }, new Date("2026-12-01T09:00:00Z"));
    appendEntry(posted, { kind: "turn", run: "r-lamp-fix", phase: "start" }, new Date("2026-12-01T09:00:01Z"));
    appendEntry(posted, { kind: "post", text: "Klart: lampan blinkar inte längre.", status: "Väntar på release" }, new Date("2026-12-01T09:10:00Z"));
    appendEntry(posted, { kind: "turn", run: "r-lamp-fix", phase: "end", outcome: "ok" }, new Date("2026-12-01T09:10:01Z"));
    const done = thread("old-work", "Gammalt arbete");
    appendEntry(done, { kind: "resolved" }, new Date("2026-12-01T08:00:00Z"));
    const digest = threadsDigest(program);
    const lines = digest.split("\n").slice(1);
    expect(lines).toEqual([
      '- menu-copy "Byt text på menyknappen": needs-you; asks the user: "Ska knappen heta Spara eller Klar?"',
      '- lamp-fix "Laga lampan som blinkar": idle; Väntar på release; last post 2026-12-01 09:10',
    ]);
    expect(digest).toContain("Before you start a thread");
    // A coordinator starting fresh is given it; a thread is not.
    expect(freshPrompt(program, undefined)).toContain(lines[0]);
    expect(freshPrompt(program, "lamp-fix")).not.toContain("Open threads now");
  });

  it("is nothing when no thread is open", () => {
    expect(threadsDigest(newProgram())).toBeUndefined();
  });
});
