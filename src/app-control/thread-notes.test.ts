// The coordinator knows what goes on in its threads (Peter, 2026-12-08): notes that ride with its
// next line or go in by themselves once due, and a digest of its open threads when its context lost
// them. Names here are made up.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { enqueueRider, moveQueued, QUESTION_NOTE_DUE_MS, RESTED_NOTE_DELAY_MS, RIDER_SUFFIX, settleScreened, startsRestedCoordinator, THREAD_NOTE_DUE_MS, THREADS_NOW, deliveryLine, withThreadTitles, enqueueThreadEvent, enqueueThreadNote, enqueueThreadsNow, promoteDueRiders, queueNames, readQueued } from "./messages.js";
import { recordUserQuestion, writeQuestion } from "./questions.js";
import { appendEntry, appendRun, recordDir } from "./record.js";
import { restingThreadsLine, settledThreadsLine, threadsDigest, wholeCheckLine } from "./threads.js";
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
    // The post and the user's message there are only for knowing; the question is not.
    expect(notes.map((note) => note.held)).toEqual([true, undefined, true]);
    expect(notes[0].text).toContain('only "·"');
    // Not yet due: they wait, and keep a supervisor.
    expect(promoteDueRiders(program, COORDINATOR, now + 1000)).toEqual({ promoted: 0, waiting: 3, screen: [] });
    // The question is due first and goes in; the others ride with it.
    expect(promoteDueRiders(program, COORDINATOR, now + QUESTION_NOTE_DUE_MS)).toMatchObject({ promoted: 1, waiting: 2, screen: [] });
    expect(queued(program, ".txt").map((note) => note.event.thread)).toEqual(["menu-copy"]);
    // Due, the two notes for knowing are not let in: they are to be screened first.
    const due = promoteDueRiders(program, COORDINATOR, now + THREAD_NOTE_DUE_MS);
    expect(due).toMatchObject({ promoted: 0, waiting: 2 });
    expect(due.screen).toHaveLength(2);
    expect(queued(program, RIDER_SUFFIX)).toHaveLength(2);
  });

  it("says what the coordinator still asks in the project chat when the user writes in a thread, or a thread asks", () => {
    const program = newProgram();
    appendEntry(recordDir(program), { kind: "post", text: "It is nvm. Shall I load it only when it is used?" });
    enqueueThreadEvent(program, COORDINATOR, "shell-start", "user", "Yes");
    enqueueThreadNote(program, COORDINATOR, "shell-start", "question", "Load nvm on use?");
    enqueueThreadNote(program, COORDINATOR, "shell-start", "post", "Done.");
    const notes = queued(program, RIDER_SUFFIX).sort((a, b) => a.summary.localeCompare(b.summary));
    // For the screening, which a thread's question does not go through.
    expect(notes.map((note) => note.stillAsks)).toEqual([undefined, undefined, "Shall I load it only when it is used?"]);
    expect(notes[0].text).toContain("If the thread asks the same, take your question away: agents edit");
    expect(notes[2].text).toContain("If their words there answer it, take your question away: agents edit");
    // What the line itself shows stays as it was.
    expect(notes[2].summary).toBe('Worker shell-start got a message from the user: "Yes"');
    // Answered in the chat too: nothing stands there.
    appendEntry(recordDir(program), { kind: "message", from: "user", text: "Yes, do", via: "app" });
    enqueueThreadEvent(program, COORDINATOR, "shell-start", "user", "And fish");
    expect(queued(program, RIDER_SUFFIX).find((note) => note.summary.includes("And fish"))).not.toHaveProperty("stillAsks");
  });

  it("is screened once due: wake goes in and starts a rested coordinator, hold waits for its next line, none goes in as before", () => {
    const program = newProgram();
    const now = 5_000_000;
    const names = () => queueNames(program, COORDINATOR, RIDER_SUFFIX);
    enqueueThreadNote(program, COORDINATOR, "lamp-fix", "post", "Klart.", now);
    const [held] = names();
    expect(settleScreened(program, COORDINATOR, [held], "hold")).toBe(1);
    const kept = readQueued(path.join(program, ".queue", COORDINATOR, held));
    expect(kept).toMatchObject({ held: true, screened: "hold" });
    expect(kept.due).toBeUndefined();
    // Held: never in by itself, and it starts no rested coordinator however long it waits.
    expect(promoteDueRiders(program, COORDINATOR, now + 24 * 3600e3)).toMatchObject({ promoted: 0, waiting: 0, screen: [] });
    expect(startsRestedCoordinator(kept, now + 24 * 3600e3)).toBe(false);
    fs.rmSync(path.join(program, ".queue", COORDINATOR, held));

    enqueueThreadNote(program, COORDINATOR, "menu-copy", "post", "Jag gör om lamp-fix arbete.", now);
    const [woke] = names();
    expect(settleScreened(program, COORDINATOR, [woke], "wake")).toBe(1);
    const line = queued(program, ".txt")[0];
    expect(line).toMatchObject({ screened: "wake" });
    expect(startsRestedCoordinator(line, now)).toBe(true);

    // No screening (none here, or it failed): in now, and a rested one starts as before.
    const other = newProgram();
    enqueueThreadNote(other, COORDINATOR, "lamp-fix", "post", "Klart.", now);
    const [plain] = queueNames(other, COORDINATOR, RIDER_SUFFIX);
    settleScreened(other, COORDINATOR, [plain], undefined);
    const unscreened = queueNames(other, COORDINATOR, ".txt").map((name) => readQueued(path.join(other, ".queue", COORDINATOR, name)))[0];
    expect(unscreened).toMatchObject({ screened: "unscreened", due: now + THREAD_NOTE_DUE_MS });
    expect(startsRestedCoordinator(unscreened, now + THREAD_NOTE_DUE_MS + RESTED_NOTE_DELAY_MS)).toBe(true);
    // A note gone meanwhile (it went in with a line) is not settled.
    expect(settleScreened(other, COORDINATOR, ["gone.info"], "wake")).toBe(0);
  });

  it("starts a rested coordinator for a question once it waited, for a report or the user's words at once, and not for a note still to be screened", () => {
    const now = 5_000_000;
    const question = { event: { kind: "thread", thread: "menu-copy" }, due: now };
    expect(startsRestedCoordinator(question, now + RESTED_NOTE_DELAY_MS - 1)).toBe(false);
    expect(startsRestedCoordinator(question, now + RESTED_NOTE_DELAY_MS)).toBe(true);
    expect(startsRestedCoordinator({ event: { kind: "thread" }, due: now, held: true }, now + 3600e3)).toBe(false);
    expect(startsRestedCoordinator({ event: { kind: "wake", thread: "lamp-fix" } }, now)).toBe(true);
    expect(startsRestedCoordinator({ event: { kind: "message", from: "user" } }, now)).toBe(true);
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

describe("what waited for an agent that starts", () => {
  it("is with it before its first line goes in, notes too, but not what was of the run before", () => {
    const program = newProgram();
    enqueueRider(program, "coordinator", "Threads can also run on Laptop", "Laptop can run threads now");
    enqueueThreadsNow(program, "coordinator", "Open threads now\n- a: idle");
    moveQueued(program, "coordinator", COORDINATOR);
    expect(queued(program, RIDER_SUFFIX).map((note) => note.summary)).toEqual(["Laptop can run threads now"]);
  });
});

describe("the threads' digest", () => {
  it("says where each open thread stands, grouped as the user sees them, and leaves resolved ones out", () => {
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
    const old = thread("old-work", "Gammalt arbete");
    appendEntry(old, { kind: "resolved" }, new Date("2026-12-01T08:00:00Z"));
    // Done, as its worker reported and nothing woke it since: done on Threads, not idle.
    const done = thread("icon-swap", "Byt appikonen");
    appendEntry(done, { kind: "turn", run: "r-icon-swap", phase: "start" }, new Date("2026-12-01T08:30:00Z"));
    appendEntry(done, { kind: "post", text: "Ikonen är bytt." }, new Date("2026-12-01T08:40:00Z"));
    appendEntry(done, { kind: "turn", run: "r-icon-swap", phase: "end", outcome: "ok" }, new Date("2026-12-01T08:40:01Z"));
    fs.writeFileSync(path.join(done, "report.json"), JSON.stringify({ task: "icon-swap", state: "done", line: "Ikonen är bytt.", updatedAt: "2026-12-01T08:41:00.000Z" }));
    // A question for the coordinator it has not answered.
    const asking = thread("db-move", "Flytta databasen");
    appendEntry(asking, { kind: "message", from: "user", text: "Flytta den" }, new Date("2026-12-01T07:00:00Z"));
    writeQuestion(program, { id: "m-ask1", task: "db-move", from: "w-1", to: "c-1", text: "Vilken region?", askedAt: "2026-12-01T07:10:00.000Z", state: "open" });
    // The coordinator's own question to the user, still open.
    fs.mkdirSync(recordDir(program), { recursive: true });
    appendEntry(recordDir(program), { kind: "card", card: "q-own", ask: "question", text: "Ska vi släppa i kväll?" }, new Date("2026-12-01T10:30:00Z"));
    const digest = threadsDigest(program);
    const lines = digest.split("\n").slice(1);
    expect(lines).toEqual([
      "Waiting on the user:",
      '- menu-copy "Byt text på menyknappen": asks the user: "Ska knappen heta Spara eller Klar?"',
      "Asking you:",
      `- db-move "Flytta databasen": asks you: "Vilken region?" (answer: agents send "<answer>" --to db-move --reply-to m-ask1)`,
      "Done, still open (resolve each that waits on nothing; a question or a choice in its last post waits on the user):",
      '- icon-swap "Byt appikonen": Ikonen är bytt; last post 2026-12-01 08:40',
      "Idle:",
      '- lamp-fix "Laga lampan som blinkar": Väntar på release; last post 2026-12-01 09:10',
      'Your own question to the user, not answered yet: "Ska vi släppa i kväll?"',
    ]);
    expect(digest).toContain("Before you start a thread");
    expect(digest).toContain("by its title");
    // A coordinator starting fresh is given it; a thread is not.
    expect(freshPrompt(program, undefined)).toContain(lines[1]);
    expect(freshPrompt(program, "lamp-fix")).not.toContain("Open threads now");
  });

  it("is nothing when no thread is open", () => {
    expect(threadsDigest(newProgram())).toBeUndefined();
  });
});

describe("threads named in the CLI's lines", () => {
  it("carry their title the first time, so the coordinator can name them as the user sees them", () => {
    const program = newProgram();
    fs.mkdirSync(path.join(program, "tasks", "lamp-fix"), { recursive: true });
    fs.writeFileSync(path.join(program, "tasks", "lamp-fix", "task.json"), JSON.stringify({ title: "Laga lampan som blinkar" }));
    expect(withThreadTitles(program, "Worker lamp-fix is done: fixed. Worker lamp-fix's report: x. Worker no-title asks you."))
      .toBe('Worker lamp-fix ("Laga lampan som blinkar") is done: fixed. Worker lamp-fix\'s report: x. Worker no-title asks you.');
  });

  it("leave the user's own words as they are", () => {
    const program = newProgram();
    fs.mkdirSync(path.join(program, "tasks", "lamp-fix"), { recursive: true });
    fs.writeFileSync(path.join(program, "tasks", "lamp-fix", "task.json"), JSON.stringify({ title: "Laga lampan som blinkar" }));
    const line = deliveryLine(program, [
      { text: "Thread lamp-fix posted: klart", summary: "Thread lamp-fix posted", event: { kind: "thread", from: "worker:lamp-fix" } },
      { text: "Worker lamp-fix ska vänta", summary: "Worker lamp-fix ska vänta", event: { kind: "message", from: "user" } },
    ]);
    const file = /read (\S+)<\/agents-event>/.exec(line)?.[1] ?? "";
    const body = fs.readFileSync(file, "utf8");
    expect(body).toContain('Thread lamp-fix ("Laga lampan som blinkar") posted: klart');
    expect(body).toContain("Worker lamp-fix ska vänta");
    expect(body).not.toContain('lamp-fix ("Laga lampan som blinkar") ska');
  });
});

describe("the threads at rest a done wake names", () => {
  const program = () => {
    const root = newProgram();
    const thread = (task: string, title: string, last: "start" | "end" | undefined, said?: string, meta: object = {}) => {
      const dir = recordDir(root, task);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ title, createdAt: "2026-12-01T10:00:00.000Z", ...meta }));
      appendRun(dir, { id: `r-${task}`, agent: "claude", start: "fresh", startedAt: new Date().toISOString() });
      if (last) appendEntry(dir, { kind: "turn", run: `r-${task}`, phase: "start" });
      if (said) appendEntry(dir, { kind: "report", text: said });
      if (last === "end") appendEntry(dir, { kind: "turn", run: `r-${task}`, phase: "end", outcome: "ok" });
      return dir;
    };
    return { root, thread };
  };

  it("names one that ended its turn waiting for the done thread's work", () => {
    const { root, thread } = program();
    thread("colour-table", "Add the colour table", "end", "Colours are in");
    thread("legend", "Draw the legend", "end", "Written, waiting for colours.js");
    const line = restingThreadsLine(root, "colour-table");
    expect(line).toContain('- legend "Draw the legend", last said: "Written, waiting for colours.js"');
    expect(line).toContain("send --to <task>");
    expect(line).not.toContain("- colour-table");
  });

  it("leaves out threads that work, are done, have not begun, wait on an answer or are another worker's", () => {
    const { root, thread } = program();
    thread("colour-table", "Add the colour table", "end");
    thread("axis", "Draw the axis", "start");
    thread("new-one", "Just started", undefined);
    const done = thread("labels", "Write the labels", "end", "Labels are in");
    fs.writeFileSync(path.join(done, "report.json"), JSON.stringify({ task: "labels", state: "done", line: "Labels are in", updatedAt: new Date().toISOString() }));
    const asks = thread("theme", "Pick the theme", "end");
    appendEntry(asks, { kind: "card", card: "q-1", ask: "question", text: "Light or dark?" });
    thread("export", "Export the chart", "end");
    writeQuestion(root, { id: "m-ask1", task: "export", from: "w-1", to: "c-1", text: "PNG or SVG?", askedAt: new Date().toISOString(), state: "open" });
    thread("axis-font", "Measure the font", "end", "Waiting", { parentTask: "axis" });
    thread("old", "Old work", "end", "Waiting", { resolved: "2026-12-01T12:00:00.000Z" });
    expect(restingThreadsLine(root, "colour-table")).toBeUndefined();
  });

  it("names a blocked one, and at most five", () => {
    const { root, thread } = program();
    thread("colour-table", "Add the colour table", "end");
    for (let index = 0; index < 7; index += 1) thread(`part-${index}`, `Part ${index}`, "end", "Waiting");
    const blocked = thread("legend", "Draw the legend", "end", "Waiting for colours.js");
    fs.writeFileSync(path.join(blocked, "report.json"), JSON.stringify({ task: "legend", state: "blocked", line: "Waiting for colours.js", updatedAt: new Date().toISOString() }));
    const line = restingThreadsLine(root, "colour-table") ?? "";
    expect(line).toContain("- legend ");
    expect(line.split("\n").filter((row) => row.startsWith("- "))).toHaveLength(5);
    expect(line).toContain("(and 3 more: agents status --overview)");
  });

  const HOUR = 60 * 60 * 1000;
  const finish = (dir: string, line: string) => fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify({ state: "done", line, updatedAt: new Date().toISOString(), history: [{ at: new Date().toISOString(), state: "done", line }] }));

  it("asks the coordinator to hold a done thread against the whole project, not a worker about its sub-worker", () => {
    const { root, thread } = program();
    thread("labels", "Write the labels", "end", "Labels are in");
    const line = wholeCheckLine(root, "labels") ?? "";
    expect(line).toContain("the user's latest decisions, the project's rules, the other threads' work");
    expect(line).toContain("send --to labels ");
    expect(line).toContain("Otherwise send it nothing.");
    thread("label-colours", "Colour the labels", "end", "In", { parentTask: "labels" });
    expect(wholeCheckLine(root, "label-colours")).toBeUndefined();
  });

  it("names the threads done earlier that are still open, with the way to resolve them", () => {
    const { root, thread } = program();
    finish(thread("colour-table", "Add the colour table", "end", "Colours are in"), "Colours are in");
    finish(thread("labels", "Write the labels", "end", "Labels are in"), "Labels are in");
    thread("legend", "Draw the legend", "end", "Waiting for colours.js");
    const asks = thread("theme", "Pick the theme", "end");
    finish(asks, "Two themes ready");
    appendEntry(asks, { kind: "card", card: "q-1", ask: "question", text: "Light or dark?" });
    finish(thread("old", "Old work", "end", "Old", { resolved: "2026-12-01T12:00:00.000Z" }), "Old");
    // Done just now: it is in its coordinator's hands already.
    expect(settledThreadsLine(root, "colour-table")).toBeUndefined();
    const line = settledThreadsLine(root, "colour-table", Date.now() + 2 * HOUR) ?? "";
    expect(line.split("\n").filter((row) => row.startsWith("- "))).toHaveLength(1);
    expect(line).toMatch(/- labels "Write the labels", \d{4}-\d\d-\d\d: Labels are in/);
    expect(line).toContain("resolve <task>...");
    expect(line).toContain("unpushed work");
  });

  it("says how a last post ends where the report leaves out what the thread waits on", () => {
    const { root, thread } = program();
    const about = "The lamp page is built and shows every lamp with its colour, its rhythm and when it was last checked, and a new lamp only needs a line in the list. ".repeat(2);
    const lamps = thread("lamps", "Build the lamp page", "end");
    finish(lamps, "Lamp page built, tests pass");
    appendEntry(lamps, { kind: "post", text: `${about}The old page is still there. Should I take it away, or do you want to keep it?` });
    const count = thread("count", "Count the lamps", "end", "Counted: 41");
    appendEntry(count, { kind: "post", text: `${about}Tell me which list you want them in.` });
    appendEntry(count, { kind: "report", text: "Counted: 41" });
    const labels = thread("labels", "Write the labels", "end");
    finish(labels, "Labels are in");
    appendEntry(labels, { kind: "post", text: "Labels are in." });
    const later = Date.now() + 2 * HOUR;
    const settled = settledThreadsLine(root, "colour-table", later) ?? "";
    expect(settled).toMatch(/- lamps .*its last post ends: "….*Should I take it away, or do you want to keep it\?"/);
    expect(settled.split("\n").find((row) => row.startsWith("- labels"))).not.toContain("last post ends");
    expect(restingThreadsLine(root, "colour-table")).toMatch(/- count .*its last post ends: "….*Tell me which list you want them in\."/);
    expect(threadsDigest(root)).toMatch(/- lamps .*Should I take it away, or do you want to keep it\?"/);
  });

  it("names at most eight done ones, and says how many more", () => {
    const { root, thread } = program();
    for (let index = 0; index < 11; index += 1) finish(thread(`part-${index}`, `Part ${index}`, "end", "In"), "In");
    const line = settledThreadsLine(root, "colour-table", Date.now() + 2 * HOUR) ?? "";
    expect(line.split("\n").filter((row) => row.startsWith("- "))).toHaveLength(8);
    expect(line).toContain("(and 3 more: agents status --overview)");
  });
});
