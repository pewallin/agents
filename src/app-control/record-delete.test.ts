import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendEntry, appendRun, liveEntries, readRecord, readRuns, recordDir, standingCuts, undoableCut } from "./record.js";
import { cutCount, deleteFrom, needleOf, purgeCut, undoDelete } from "./record-delete.js";
import { enqueueMessage } from "./messages.js";
import { freshPrompt } from "./record-send.js";

let program: string;
beforeEach(() => { program = fs.mkdtempSync(path.join(os.tmpdir(), "record-delete-")); });
afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); vi.restoreAllMocks(); });

const quieten = async () => {};

function thread(task = "beryl-1") {
  const dir = recordDir(program, task);
  fs.mkdirSync(dir, { recursive: true });
  appendRun(dir, { id: "run-1", agent: "claude", session: "s-old", start: "fresh", startedAt: "2026-12-11T10:00:00.000Z" });
  const first = appendEntry(dir, { kind: "message", from: "user", text: "Bygg exporten", via: "page" });
  appendEntry(dir, { kind: "post", run: "run-1", text: "Klart." });
  const wrong = appendEntry(dir, { kind: "message", from: "user", text: "Fel tråd: byt färg på knappen", via: "page", cid: "c-9" });
  appendEntry(dir, { kind: "turn", run: "run-1", phase: "start" });
  appendEntry(dir, { kind: "post", run: "run-1", text: "Jag byter färg." });
  appendEntry(dir, { kind: "started", task: "product-hub-2", title: "Byt knappfärg" });
  appendEntry(dir, { kind: "turn", run: "run-1", phase: "end", outcome: "ok" });
  return { dir, first, wrong };
}

describe("the record after Delete From Here", () => {
  it("leaves out the cut range but keeps its line, and a restored cut leaves nothing out", () => {
    const { dir, wrong } = thread();
    const cut = appendEntry(dir, { kind: "deleted", from: wrong.id, how: "none", said: { messages: 1, relayed: 0, posts: 1 } });
    expect(liveEntries(readRecord(dir)).map((entry) => entry.kind)).toEqual(["message", "post", "deleted"]);
    expect(standingCuts(readRecord(dir))).toHaveLength(1);
    expect(undoableCut(readRecord(dir))?.id).toBe(cut.id);
    appendEntry(dir, { kind: "restored", deleted: cut.id });
    expect(standingCuts(readRecord(dir))).toHaveLength(0);
    expect(liveEntries(readRecord(dir)).map((entry) => entry.kind)).toEqual(["message", "post", "message", "turn", "post", "started", "turn"]);
  });

  it("keeps the end of a turn that began before the cut", () => {
    const { dir } = thread();
    appendEntry(dir, { kind: "turn", run: "run-1", phase: "start" });
    const steered = appendEntry(dir, { kind: "message", from: "user", text: "Fel", via: "page", steer: true });
    appendEntry(dir, { kind: "post", run: "run-1", text: "Ok" });
    appendEntry(dir, { kind: "turn", run: "run-1", phase: "end", outcome: "stopped" });
    appendEntry(dir, { kind: "deleted", from: steered.id, how: "none", said: { messages: 1, relayed: 0, posts: 1 } });
    expect(liveEntries(readRecord(dir)).slice(-3).map((entry) => `${entry.kind}${"phase" in entry ? `:${entry.phase}` : ""}`)).toEqual(["turn:start", "turn:end", "deleted"]);
  });

  it("can no longer be undone once a message came or a turn began", () => {
    const { dir, wrong } = thread();
    appendEntry(dir, { kind: "deleted", from: wrong.id, how: "none", said: { messages: 1, relayed: 0, posts: 1 } });
    appendEntry(dir, { kind: "message", from: "user", text: "Nästa", via: "page" });
    expect(undoableCut(readRecord(dir))).toBeUndefined();
    // The cut still stands.
    expect(liveEntries(readRecord(dir)).map((entry) => entry.kind)).toEqual(["message", "post", "deleted", "message"]);
  });

  it("is not told again to a fresh session", () => {
    const { dir, wrong } = thread();
    appendEntry(dir, { kind: "deleted", from: wrong.id, how: "fresh", said: { messages: 1, relayed: 0, posts: 1 } });
    const prompt = freshPrompt(program, "beryl-1");
    expect(prompt).toContain("Bygg exporten");
    expect(prompt).not.toContain("byt färg");
    expect(prompt).not.toContain("Jag byter färg");
  });
});

describe("Delete From Here", () => {
  it("cuts the session before the message and goes on in the copy; Undo goes back", async () => {
    const { dir, wrong } = thread();
    const cut = vi.fn(async () => ({ session: "s-new" }));
    const deleted = await deleteFrom(program, "beryl-1", "c-9", { cut, quieten });
    expect(cut).toHaveBeenCalledWith("claude", "s-old", undefined, { id: wrong.id, text: wrong.text });
    expect(deleted).toMatchObject({ kind: "deleted", from: wrong.id, how: "fork", run: "run-1", session: "s-old", fork: "s-new", said: { messages: 1, relayed: 0, posts: 1 }, started: ["Byt knappfärg"] });
    expect(readRuns(dir)[0].session).toBe("s-new");
    const rest = vi.fn();
    const restored = undoDelete(program, "beryl-1", deleted.id, { rest });
    expect(rest).toHaveBeenCalled();
    expect(restored).toMatchObject({ kind: "restored", deleted: deleted.id });
    expect(readRuns(dir)[0].session).toBe("s-old");
    expect(liveEntries(readRecord(dir)).filter((entry) => entry.kind === "message")).toHaveLength(2);
  });

  it("starts the agent fresh when its session cannot be cut, and Undo takes that back", async () => {
    const { dir } = thread();
    const deleted = await deleteFrom(program, "beryl-1", "c-9", { cut: async () => ({ why: "Copilot cannot forget one message in its session" }), quieten });
    expect(deleted).toMatchObject({ how: "fresh", why: "Copilot cannot forget one message in its session" });
    expect(readRuns(dir)[0]).toMatchObject({ session: "s-old", freshNext: true });
    undoDelete(program, "beryl-1", deleted.id, { rest: () => false });
    expect(readRuns(dir)[0].freshNext).toBe(false);
  });

  it("only takes a message that never reached its agent out of the queue", async () => {
    const { dir } = thread();
    const late = appendEntry(dir, { kind: "message", from: "user", text: "Väntar fortfarande", via: "page" });
    enqueueMessage(program, "uuid-1", "From the user:\nVäntar fortfarande", "Väntar fortfarande", late.id, { lines: true, event: { kind: "message", from: "user" } });
    const cut = vi.fn();
    const deleted = await deleteFrom(program, "beryl-1", late.id, { cut, quieten });
    expect(cut).not.toHaveBeenCalled();
    expect(deleted).toMatchObject({ how: "none", said: { messages: 1, relayed: 0, posts: 0 } });
    expect(fs.readdirSync(path.join(program, ".queue", "uuid-1"))).toEqual([]);
  });

  it("leaves the turn that runs alone when the deleted line still waits in the queue", async () => {
    const { dir } = thread();
    const asked = appendEntry(dir, { kind: "message", from: "user", text: "Skriv en dikt", via: "page" });
    appendEntry(dir, { kind: "turn", run: "run-1", phase: "start" });
    const late = appendEntry(dir, { kind: "message", from: "user", text: "Och en till", via: "page" });
    enqueueMessage(program, "uuid-1", "From the user:\nOch en till", "Och en till", late.id, { lines: true, event: { kind: "message", from: "user" } });
    const post = appendEntry(dir, { kind: "post", run: "run-1", text: "En dikt." });
    const quiet = vi.fn(async () => {});
    const cut = vi.fn();
    const deleted = await deleteFrom(program, "beryl-1", late.id, { cut, quieten: quiet });
    expect(quiet).not.toHaveBeenCalled();
    expect(cut).not.toHaveBeenCalled();
    expect(deleted).toMatchObject({ how: "none", only: [late.id], said: { messages: 1, relayed: 0, posts: 0 } });
    // Only the line goes: the turn and what it writes stay, also after the delete.
    const after = appendEntry(dir, { kind: "post", run: "run-1", text: "Klar med dikten." });
    const ids = liveEntries(readRecord(dir)).map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining([asked.id, post.id, after.id]));
    expect(ids).not.toContain(late.id);
    // It has left the queue: there is nothing to take back.
    expect(undoableCut(readRecord(dir))).toBeUndefined();
  });

  it("refuses an agent's post, and an Undo after the thread went on", async () => {
    const { dir } = thread();
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const post = readRecord(dir).find((entry) => entry.kind === "post")!;
    await expect(deleteFrom(program, "beryl-1", post.id, { cut: vi.fn(), quieten })).rejects.toThrow("exit 2");
    const deleted = await deleteFrom(program, "beryl-1", "c-9", { cut: async () => ({ session: "s-new" }), quieten });
    appendEntry(dir, { kind: "turn", run: "run-1", phase: "start" });
    expect(() => undoDelete(program, "beryl-1", deleted.id, { rest: () => false })).toThrow("exit 2");
    expect(exit).toHaveBeenCalledWith(2);
  });
});

describe("what a cut counts and looks for", () => {
  it("counts the user's messages, others' messages and posts", () => {
    const at = "2026-12-11T10:00:00.000Z";
    expect(cutCount([
      { id: "m1", at, kind: "message", from: "user", text: "a" },
      { id: "m2", at, kind: "message", from: "coordinator", text: "b" },
      { id: "p1", at, kind: "post", text: "c" },
      { id: "a1", at, kind: "answer", card: "q1", text: "ja" },
      { id: "a2", at, kind: "answer", card: "q2" },
    ])).toEqual({ messages: 2, relayed: 1, posts: 1 });
  });

  it("finds a coordinator's message by its id, or as the nth of its lines from the end", () => {
    const at = "2026-12-11T10:00:00.000Z";
    const message = { id: "m1", at, kind: "message" as const, from: "coordinator" as const, text: "Gör x" };
    expect(needleOf(message, [message, { id: "m2", at, kind: "message", from: "coordinator", text: "Gör y" }])).toEqual({ id: "m1", text: "Gör x", fromCoordinator: 2 });
    expect(needleOf({ id: "a1", at, kind: "answer", card: "q", text: "ja" }, [])).toEqual({ text: "ja" });
  });
});

describe("Purge", () => {
  it("takes what a cut took out of the record file for good, its copied files too, and its line", async () => {
    const { dir, first } = thread();
    const copy = path.join(dir, "files", "k1-ab12", "skiss.png");
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, "png");
    const wrong = appendEntry(dir, { kind: "message", from: "user", text: "Hemligt till fel agent", via: "page", files: [copy] });
    appendEntry(dir, { kind: "post", run: "run-1", text: "Svar på det hemliga" });
    const deleted = await deleteFrom(program, "beryl-1", wrong.id, { cut: async () => ({ session: "s-new" }), quieten });
    const purged = purgeCut(program, "beryl-1", deleted.id);
    expect(purged).toMatchObject({ kind: "purged", deleted: deleted.id });
    const text = fs.readFileSync(path.join(dir, "conversation.jsonl"), "utf8");
    expect(text).not.toContain("Hemligt");
    expect(text).not.toContain("Svar på det hemliga");
    expect(text).toContain("Bygg exporten");
    expect(fs.existsSync(copy)).toBe(false);
    expect(fs.existsSync(path.dirname(copy))).toBe(false);
    // Nothing is left to show or take back; what came before stays.
    const live = liveEntries(readRecord(dir));
    expect(live.some((entry) => entry.kind === "deleted" || entry.kind === "purged")).toBe(false);
    expect(live[0].id).toBe(first.id);
    expect(undoableCut(readRecord(dir))).toBeUndefined();
  });

  it("also takes the coordinator's delivered lines and its conversation over the cut, but nothing kept", async () => {
    const dir = recordDir(program, undefined);
    fs.mkdirSync(dir, { recursive: true });
    appendRun(dir, { id: "run-1", agent: "claude", session: "s-old", start: "fresh", startedAt: "2026-12-11T10:00:00.000Z" });
    const kept = appendEntry(dir, { kind: "message", from: "user", text: "Bygg exporten", via: "app" }, new Date("2026-12-11T10:00:00.000Z"));
    const wrong = appendEntry(dir, { kind: "message", from: "user", text: "Hemligt till fel agent", via: "app" }, new Date("2026-12-11T10:05:00.000Z"));
    appendEntry(dir, { kind: "post", text: "Svar på det hemliga" }, new Date("2026-12-11T10:05:30.000Z"));
    const messages = path.join(program, "messages");
    fs.mkdirSync(messages, { recursive: true });
    const line = (id: string, text: string) => `<agents-event kind="message" id="${id}" from="user" words="verbatim">\n${text}\n</agents-event>\n\n<agents-event kind="note" from="agents">\n(Reminder)\n</agents-event>\n`;
    fs.writeFileSync(path.join(messages, "a.md"), line(kept.id, "Bygg exporten"));
    fs.writeFileSync(path.join(messages, "b.md"), line(wrong.id, "Hemligt till fel agent"));
    fs.writeFileSync(path.join(messages, "c.md"), `${line(kept.id, "Bygg exporten")}${line(wrong.id, "Hemligt till fel agent")}`);
    const reply = path.join(program, "replies", "t-2.md");
    fs.mkdirSync(path.dirname(reply), { recursive: true });
    fs.writeFileSync(reply, "Svar på det hemliga");
    fs.writeFileSync(path.join(program, "thread.jsonl"), [
      { kind: "turn", id: "t-1", at: "2026-12-11T10:00:30.000Z", startedAt: "2026-12-11T10:00:01.000Z", wokeBy: "Bygg exporten", reply: "Klart." },
      { kind: "turn", id: "t-2", at: "2026-12-11T10:05:40.000Z", startedAt: "2026-12-11T10:05:01.000Z", wokeBy: "Hemligt till fel agent", replyFile: reply },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const deleted = await deleteFrom(program, undefined, wrong.id, { cut: async () => ({ session: "s-new" }), quieten });
    purgeCut(program, undefined, deleted.id);
    expect(fs.readdirSync(messages).sort()).toEqual(["a.md", "c.md"]);
    const conversation = fs.readFileSync(path.join(program, "thread.jsonl"), "utf8");
    expect(conversation).toContain("Bygg exporten");
    expect(conversation).not.toContain("Hemligt");
    expect(fs.existsSync(reply)).toBe(false);
  });

  it("refuses a cut that was taken back", async () => {
    thread();
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const deleted = await deleteFrom(program, "beryl-1", "c-9", { cut: async () => ({ session: "s-new" }), quieten });
    undoDelete(program, "beryl-1", deleted.id, { rest: () => false });
    expect(() => purgeCut(program, "beryl-1", deleted.id)).toThrow("exit 2");
    expect(exit).toHaveBeenCalledWith(2);
  });
});
