// `agents project delete <task|coordinator> --program <dir> --entry <id>`, `--undo <id>` and `--purge <id>`
// (Delete From Here, Peter 2026-12-11): the user wrote to the wrong agent. Their message and
// everything after it go from the thread's page and from what its agent knows: its turn stops, its
// subagent rests, and its session goes on in a copy cut just before that message (session-cut.ts).
// An agent that cannot be cut so (Copilot, Kiro, OpenCode) starts afresh at its next message, told
// the record without what was deleted. What it did meanwhile (files, posts, threads it started)
// stays done. Undo takes the cut back while nothing has happened since. From the app only.
import fs from "node:fs";
import path from "node:path";
import { requestID } from "./app-socket.js";
import { fail } from "./output.js";
import { programMeta } from "./program.js";
import { requireUserAct } from "./user-act.js";
import { restSubagent, runningSubagent } from "./home.js";
import { CONVERSATION_FILE, appendEntry, cutIndexes, liveEntries, readRecord, readRuns, recordDir, standingCuts, undoableCut, updateRun, withRecordLock, type CutCount, type RecordEntry } from "./record.js";
import { dropQueued } from "./messages.js";
import { purgeThreadSpan } from "./conversation.js";
import { stopRecord } from "./record-send.js";
import { askRunner, refuseElsewhere, runnerOf } from "./runner-threads.js";
import { cutSession } from "../session-cut.js";

type RecordMessage = Extract<RecordEntry, { kind: "message" }>;
type TurnEntry = Extract<RecordEntry, { kind: "turn" }>;

/** How long a turn that was asked to stop has to end before its subagent rests anyway. */
const STOP_WAIT_MS = 10_000;

/** An entry that may hold words of the user's. */
type UsersEntry = Extract<RecordEntry, { kind: "message" | "answer" }>;

/** Whether an entry is one Delete From Here starts at: the user's message (or a coordinator's
 *  message to a thread, which carries theirs), or their answer in words. */
function deletable(entry: RecordEntry | undefined): entry is UsersEntry {
  const said = entry && ((entry as UsersEntry).text || (entry as UsersEntry).files?.length);
  return Boolean(said) && entry !== undefined && ((entry.kind === "message" && (entry.from === "user" || entry.from === "coordinator")) || entry.kind === "answer");
}

/** What the cut takes, counted for the line the page shows in its place. */
export function cutCount(range: RecordEntry[]): CutCount {
  const said = { messages: 0, relayed: 0, posts: 0 };
  for (const entry of range) {
    if ((entry.kind === "message" && entry.from === "user") || (entry.kind === "answer" && (entry.text || entry.files?.length))) said.messages += 1;
    else if (entry.kind === "message") said.relayed += 1;
    else if (entry.kind === "post") said.posts += 1;
  }
  return said;
}

/** What finds the message's prompt in its agent's session (session-cut.ts). */
export function needleOf(entry: UsersEntry, range: RecordEntry[]) {
  if (entry.kind !== "message") return { text: entry.text ?? "" };
  const needle = { id: entry.id, text: entry.text ?? "" };
  // A coordinator's line (from before it was queued under its entry's id) says only that the
  // coordinator wrote: the nth such line from the end.
  if (entry.from === "coordinator" && !entry.forwarded?.length) {
    return { ...needle, fromCoordinator: range.filter((candidate) => candidate.kind === "message" && candidate.from === "coordinator").length };
  }
  return needle;
}

/** Takes the lines of `ids` that still wait in any agent's queue of the project: what never went in
 *  needs no cut. Answers the ids that did wait. */
export function dropFromQueues(program: string, ids: Set<string> | string[]) {
  const dropped = new Set<string>();
  let targets: string[] = [];
  try { targets = fs.readdirSync(path.join(program, ".queue")); } catch { return dropped; }
  for (const uuid of targets) {
    for (const id of ids) {
      const dir = path.join(program, ".queue", uuid);
      let names: string[] = [];
      try { names = fs.readdirSync(dir).filter((name) => name.endsWith(`-${id}.txt`)); } catch { continue; }
      if (names.length) dropped.add(id);
      dropQueued(program, uuid, id);
    }
  }
  return dropped;
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Stops the record's turn if one runs, waits a moment for it to end, and rests its subagent. */
async function quiet(program: string, task: string | undefined, { stop = stopRecord, rest = restSubagent, running = runningSubagent, wait = STOP_WAIT_MS } = {}) {
  const dir = recordDir(program, task || undefined);
  const now = running(program, task);
  if (!now) return;
  const last = readRecord(dir).filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === now.run).at(-1);
  if (last?.phase === "start") {
    stop(program, task);
    const until = Date.now() + wait;
    while (Date.now() < until) {
      const latest = readRecord(dir).filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === now.run).at(-1);
      if (latest?.phase === "end") break;
      await sleep(250);
    }
  }
  rest(program, task, "you deleted from a message");
}

/** Delete From Here: the cut, recorded. Answers the `deleted` entry. */
export async function deleteFrom(program: string, task: string | undefined, entryID: string, { cut = cutSession, quieten = quiet } = {}) {
  const dir = recordDir(program, task || undefined);
  if (task && !fs.existsSync(dir)) fail(2, "unknownThread", `No thread '${task}' in ${program}.`);
  const live = liveEntries(readRecord(dir));
  const at = live.findIndex((entry) => entry.id === entryID || ("cid" in entry && entry.cid && entry.cid === entryID));
  const entry = live[at];
  if (!deletable(entry)) fail(2, "notDeletable", "Only a message, or an answer in words, can be deleted from.");
  const range = live.slice(at).filter((candidate) => candidate.kind !== "deleted");
  // A line that still waited never reached its agent: it, and the lines queued after it, only leave
  // the queue. The turn that runs goes on, and what it writes stays.
  const messageIDs = range.filter((candidate) => candidate.kind === "message").map((candidate) => candidate.id);
  const dropped = dropFromQueues(program, messageIDs);
  if (entry.kind === "message" && dropped.has(entry.id)) {
    const only = range.filter((candidate) => dropped.has(candidate.id));
    return appendEntry(dir, { kind: "deleted", from: entry.id, said: cutCount(only), how: "none", only: only.map((candidate) => candidate.id), why: "it had not reached its agent" });
  }
  await quieten(program, task);
  const said = cutCount(range);
  const started = range.filter((candidate) => candidate.kind === "started").map((candidate) => candidate.title || candidate.task);
  const base = { kind: "deleted" as const, from: entry.id, said, ...(started.length ? { started } : {}) };
  const run = readRuns(dir).find((candidate) => candidate.session);
  if (!run) return appendEntry(dir, { ...base, how: "none", why: "its agent had no session yet" });
  const cwd = programMeta(program)?.folder || undefined;
  const result = await cut(run.agent, run.session!, cwd, needleOf(entry, range));
  if ("session" in result && result.session) {
    updateRun(dir, run.id, { session: result.session });
    return appendEntry(dir, { ...base, how: "fork", run: run.id, session: run.session, fork: result.session });
  }
  // It cannot forget one message: its next start is a fresh session, told the record without it.
  updateRun(dir, run.id, { freshNext: true });
  return appendEntry(dir, { ...base, how: "fresh", run: run.id, session: run.session, why: (result as { why: string }).why });
}

/** Undo: the cut taken back while nothing has happened since. Answers the `restored` entry. */
export function undoDelete(program: string, task: string | undefined, deletedID: string, { rest = restSubagent } = {}) {
  const dir = recordDir(program, task || undefined);
  const cut = undoableCut(readRecord(dir));
  if (!cut || cut.id !== deletedID) fail(2, "notUndoable", "That can no longer be undone: the thread has gone on since.");
  rest(program, task, "you took a delete back");
  if (cut.run) {
    if (cut.fork && cut.session) {
      for (const run of readRuns(dir)) if (run.session === cut.fork) updateRun(dir, run.id, { session: cut.session });
    } else if (cut.how === "fresh") {
      updateRun(dir, cut.run, { freshNext: false });
    }
  }
  return appendEntry(dir, { kind: "restored", deleted: cut.id });
}

/** Purge (Peter, 2026-12-11, beside Undo on a cut's line): what the cut took leaves the record
 *  file for good and its line leaves the page; Undo can no longer take it back. The `deleted` entry
 *  stays (it holds no words) with a `purged` one after it, so the stream and readers that go on
 *  from an entry keep their place. The agent's own session files are its history and stay. */
export function purgeCut(program: string, task: string | undefined, deletedID: string) {
  const dir = recordDir(program, task || undefined);
  const file = path.join(dir, CONVERSATION_FILE);
  const removed = withRecordLock(dir, () => {
    const raw = fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim());
    const parsed = raw.map((line) => { try { return JSON.parse(line); } catch { return undefined; } });
    // Indexes of whole entries, as readRecord has them, mapped to their lines.
    const lineOf: number[] = [];
    const entries: RecordEntry[] = [];
    parsed.forEach((entry, line) => { if (entry && typeof entry.id === "string" && typeof entry.kind === "string") { lineOf.push(line); entries.push(entry); } });
    const cut = standingCuts(entries).find((candidate) => candidate.entry.id === deletedID);
    if (!cut) return undefined;
    const indexes = cutIndexes(entries, cut);
    const gone = new Set(indexes.map((index) => lineOf[index]));
    const kept = raw.filter((_, line) => !gone.has(line));
    const temporary = `${file}.${process.pid}.purge`;
    fs.writeFileSync(temporary, `${kept.join("\n")}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
    // The copies of files those entries carried (attachFiles: <record>/files/<stamp>/<name>) go too.
    const own = path.join(dir, "files") + path.sep;
    const copies = indexes.flatMap((index) => [...((entries[index] as RecordMessage).files ?? []), ...((entries[index] as RecordMessage).forwarded ?? []).flatMap((message) => message.files ?? [])]);
    for (const copy of copies.map((name) => path.resolve(String(name))).filter((name) => name.startsWith(own))) {
      fs.rmSync(copy, { force: true });
      try { fs.rmdirSync(path.dirname(copy)); } catch { /* still holds other files */ }
    }
    // Where else its words were written: the lines its messages were delivered in, and for a
    // coordinator the conversation its pane shows (thread.jsonl), over the cut's span.
    const ids = new Set(indexes.map((index) => entries[index].id));
    purgeDeliveries(program, ids);
    if (!task && !cut.entry.only) purgeThreadSpan(program, entries[cut.from].at, entries[cut.at].at);
    return gone.size;
  });
  if (removed === undefined) fail(2, "notPurgeable", "That delete was taken back or purged already.");
  return appendEntry(dir, { kind: "purged", deleted: deletedID });
}

/** The delivery files (<program>/messages/*.md, messages.ts deliveryLine) that hold only messages of
 *  `ids`: a file that also holds a message still kept stays. */
export function purgeDeliveries(program: string, ids: Set<string>) {
  const dir = path.join(program, "messages");
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".md")); } catch { return; }
  for (const name of names) {
    const file = path.join(dir, name);
    let text = "";
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    const named = [...text.matchAll(/<agents-event [^>]*\bid="([^"]+)"/g)].map((match) => match[1]);
    if (named.length && named.every((id) => ids.has(id))) { fs.rmSync(file, { force: true }); fs.rmSync(`${file}.json`, { force: true }); }
  }
}

/** `agents project delete <task|coordinator> --program <dir> (--entry <id> | --undo <id> | --purge <id>)`. */
export async function runRecordDelete(args: string[]) {
  const words = [...args];
  const flag = (name: string) => { const at = words.indexOf(`--${name}`); if (at < 0) return undefined; const value = words[at + 1]; words.splice(at, 2); return value; };
  const program = flag("program");
  const entry = flag("entry");
  const undo = flag("undo");
  const purge = flag("purge");
  const [record] = words.filter((word) => !word.startsWith("--"));
  if (!program || !record || [entry, undo, purge].filter(Boolean).length !== 1) fail(64, "usage", "agents project delete <task|coordinator> --program <dir> (--entry <id> | --undo <id> | --purge <id>)");
  await requireUserAct();
  const dir = path.resolve(program);
  const task = record === "coordinator" ? undefined : record;
  const pin = runnerOf(dir, task);
  if (pin && purge) refuseElsewhere(dir, task, "what was deleted cannot be purged there yet.");
  if (pin) return { id: requestID("cli"), ok: true, result: await askRunner(dir, record, pin, undo ? { action: "undelete", deleted: undo } : { action: "delete", entry }) };
  const result = purge ? purgeCut(dir, task, purge) : undo ? undoDelete(dir, task, undo) : await deleteFrom(dir, task, entry!);
  return { id: requestID("cli"), ok: true, result };
}
