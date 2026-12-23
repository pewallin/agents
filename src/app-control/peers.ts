// Messages between the threads of a project, and between projects of this computer (Peter,
// 2026-12-23: as Claude's projects talk to each other). A thread asks or tells another thread, or
// another project, itself; in another project the coordinator is always the one it reaches.
//
//   agents project look <project>                       what it is about and its open threads; no turn
//   agents ask "<question>" --to <task> | --project <project>
//   agents send "<text>" --to <task> | --project <project>
//   agents send "<answer>" --reply-to <question id>     finds whoever asked, in any project
//
// The rules:
//   - It is an agent's text to whoever reads it, signed by the CLI with the sender's own name; never
//     the coordinator's words, nor the user's.
//   - The user's own words go along with --forward: copied from the sender's record, in an envelope of
//     their own that says where they said them. They ask for what they say, and settle nothing the
//     receiver asked: a card or a permission there closes only through the user's own act.
//   - A question, its answer and the user's words wake; anything else rides along with the
//     receiver's next turn.
//   - After ASKS_WITHOUT_USER questions between the same two without a word from the user, no more go.
//   - A resolved thread stays resolved: its report answers.
//   - Both pages say it: the sender's a `sent` entry, the receiver's a `message` with its exchange.
//   - The sender's coordinator hears of it as a note, which starts no turn.
//   - A project set to keep to itself (program.json otherProjects "off") takes and sends none; what it
//     asked, or was asked, before that may still be answered.
import fs from "node:fs";
import path from "node:path";
import { requestID } from "./app-socket.js";
import { ASK_DEFAULT_TIMEOUT_MS, ASK_MAX_TIMEOUT_MS, ASK_TIMEOUT_STATUS } from "./ask-limits.js";
import { effectiveSettings, otherProjects } from "./agent-settings.js";
import { sharedCLIPath } from "./briefs.js";
import { newMessageID, readMessageRecord, writeMessageRecord } from "./delivery.js";
import { ANSWERS_THAT_WAKE, ASKS_WITHOUT_USER, asksWithoutUser, claimWait, dropExchange, readExchange, takeWait, waitOnExchange, writeExchange, type Exchange, type PeerEnd } from "./exchanges.js";
import { forwardedMessage, forwardText } from "./forward.js";
import { COORDINATOR_ADDRESS, inHome, recordAddress } from "./home.js";
import { shellQuote } from "./launch.js";
import { enqueueMessage, enqueuePeerNote, enqueueRider, threadTitle } from "./messages.js";
import { fail } from "./output.js";
import { sleep } from "./placement.js";
import { oneLine } from "./processes.js";
import { coordinationPaneRecords, ensurePaneUUID, ownCoordinationRecord, programMeta, programName, programsRoot, readJSON, taskPaths } from "./program.js";
import { appendEntry, isThreadDir, liveEntries, readRecord, recordDir, type ForwardedMessage } from "./record.js";
import { deliverToRecord } from "./record-send.js";
import { runnerOf } from "./runner-threads.js";
import { ensureSupervisor } from "./supervisor-control.js";
import { threadsDigest } from "./threads.js";
import { sentFromText } from "./sent-from.js";
import type { CommandParams, MessageEvent, PaneRecord, PassedOn, TaskMeta } from "./types.js";
import { parseDuration } from "./watch.js";

// ---------------------------------------------------------------- who

const across = (from: PeerEnd, to: PeerEnd) => from.program !== to.program;
const sameEnd = (a: PeerEnd, b: PeerEnd) => a.program === b.program && (a.task ?? "") === (b.task ?? "");
const isCoordinatorAndItsThread = (from: PeerEnd, to: PeerEnd) => !across(from, to) && (!from.task || !to.task);

/** A thread's title as the user knows it, else its task. */
const titleOf = ({ program, task }: PeerEnd) => (task ? threadTitle(program, task) ?? task : "");

/** What the page of `reader` calls an end: a thread by its title, another project by its name. */
function nameFor(end: PeerEnd, reader: PeerEnd) {
  if (!across(end, reader)) return end.task ? titleOf(end) : "coordinator";
  return end.task ? `${titleOf(end)} in ${programName(end.program)}` : programName(end.program);
}

/** An end as the CLI's own line to an agent names it (a thread's title is added there). */
function calledFor(end: PeerEnd, reader: PeerEnd) {
  if (!across(end, reader)) return end.task ? `Thread ${end.task}` : "Your coordinator";
  return end.task ? `The thread "${titleOf(end)}" of the project ${programName(end.program)}` : `The project ${programName(end.program)}`;
}

/** `from` of the envelope: made here, from the sender's own pane. */
function envelopeFrom(end: PeerEnd, reader: PeerEnd) {
  if (!across(end, reader)) return end.task ? `worker:${end.task}` : "coordinator";
  return `project:${programName(end.program)}${end.task ? `/${end.task}` : ""}`;
}

function endOf(own: PaneRecord, commandName: string): PeerEnd {
  if (!own.program || (own.role !== "coordinator" && !own.task)) fail(2, "noProgram", `${commandName}: this pane is no project's coordinator or thread; nothing was sent.`);
  if (programMeta(own.program)?.runsFor) fail(2, "runsElsewhere", `${commandName}: this thread runs on another computer than its project, and reaches its coordinator alone (--to parent); nothing was sent.`);
  return { program: own.program, ...(own.role === "coordinator" ? {} : { task: own.task }) };
}

function tasksOf(program: string) {
  try { return fs.readdirSync(path.join(program, "tasks")).filter((task) => isThreadDir(recordDir(program, task))); } catch { return []; }
}

const resolvedOf = (program: string, task: string) => readJSON<TaskMeta>(taskPaths(program, task).meta, {})?.resolved;

/** The thread of `program` a name names: its task, its title, or the one open task it begins. */
export function findThread(program: string, name: string): string | undefined {
  const tasks = tasksOf(program);
  if (tasks.includes(name)) return name;
  const wanted = name.trim().toLowerCase();
  const titled = tasks.filter((task) => threadTitle(program, task)?.toLowerCase() === wanted);
  if (titled.length === 1) return titled[0];
  const begun = tasks.filter((task) => task.toLowerCase().startsWith(wanted) && !resolvedOf(program, task));
  return begun.length === 1 ? begun[0] : undefined;
}

const isOff = (program: string) => otherProjects(program) === "off";

/** The projects of this computer, by what is asked of them here: a folder with a program.json. */
function projects() {
  let names: string[] = [];
  try { names = fs.readdirSync(programsRoot()); } catch { return []; }
  return names.map((name) => path.join(programsRoot(), name)).filter((program) => programMeta(program)?.folder);
}

/** The project `name` names, by its name or its folder's under the projects folder; refused where
 *  it is none, more than one, or not to be reached. */
export function findProject(name: string, own?: string): string {
  const wanted = String(name).trim().toLowerCase();
  const all = projects();
  const named = all.filter((program) => programName(program).toLowerCase() === wanted);
  const byFolder = all.filter((program) => path.basename(program).toLowerCase() === wanted);
  const found = named.length === 1 ? named : byFolder.length === 1 ? byFolder : named;
  if (found.length > 1) fail(2, "projectAmbiguous", `More than one project is named '${name}'; nothing was sent. Name its folder instead: ${found.map((program) => path.basename(program)).join(", ")}.`, { matches: found.map((program) => path.basename(program)) });
  if (!found.length) {
    const reachable = all.filter((program) => program !== own && !programMeta(program)?.archived && !isOff(program)).map(programName).sort();
    fail(2, "projectUnavailable", `No project is named '${name}'; nothing was sent.${reachable.length ? ` Projects: ${reachable.join(", ")}.` : " There is no other project to reach."}`);
  }
  return found[0];
}

/** Why a project cannot be reached from `own`, in words that go after its name; undefined when it can. */
function unreachable(program: string, own: string | undefined): { code: string; why: string } | undefined {
  if (own && isOff(own)) return { code: "otherProjectsOff", why: "this project's messages with other projects are off" };
  if (isOff(program)) return { code: "otherProjectsOff", why: "its messages with other projects are off" };
  if (programMeta(program)?.archived) return { code: "projectArchived", why: "it is archived" };
  return undefined;
}

// ---------------------------------------------------------------- what goes

type Kind = "question" | "answer" | "message";

interface Going {
  id: string;
  as: Kind;
  /** The question's id, which every message about it carries. */
  exchange: string;
  text: string;
  forwarded: ForwardedMessage[];
  /** The whole of what the receiving agent reads, but the user's words, which go apart. */
  line: string;
  summary: string;
  wakes: boolean;
}

/** What the record holds of the user's words and the agent's together. */
const wholeOf = (from: PeerEnd, to: PeerEnd, text: string, forwarded: ForwardedMessage[]) => (forwarded.length
  ? forwardText(forwarded, text, { from: placeOf(from, to), adds: `${nameFor(from, to)} adds` })
  : text);

/** Where the user said the words that `from` passes on, as `to` reads it. */
function placeOf(from: PeerEnd, to: PeerEnd) {
  if (across(from, to)) return `the project ${programName(from.program)}`;
  return from.task ? `the thread "${titleOf(from)}"` : "the project chat";
}

const saidIn = (from: PeerEnd, to: PeerEnd, forwarded: ForwardedMessage[]): PassedOn[] => forwarded.map((message) => ({
  id: message.id, at: message.at, in: across(from, to) ? programName(from.program) : from.task ?? "project chat",
  ...(message.sentFrom ? { sentFrom: sentFromText(message.sentFrom) } : {}),
  text: [message.text, ...(message.files ?? []).map((file) => `@${file}`)].filter(Boolean).join("\n"),
}));

const hasRecord = (dir: string) => ["conversation.jsonl", "runs.jsonl"].some((file) => fs.existsSync(path.join(dir, file)));

/** The pane whose agent runs an end now. */
function paneOf(end: PeerEnd, records = coordinationPaneRecords()) {
  return records.find((record) => !record.dead && record.program === end.program && (end.task ? record.task === end.task && record.role !== "coordinator" : record.role === "coordinator"));
}

/** Gives the receiver a message: into its queue first, then on its page. Answers why it did not go. */
async function give(from: PeerEnd, to: PeerEnd, sender: string, going: Going): Promise<string | undefined> {
  const { id, as, exchange, forwarded, line, summary, wakes } = going;
  const dir = recordDir(to.program, to.task);
  const who = nameFor(from, to);
  const about = { exchange, as, ...(across(from, to) ? { project: programName(from.program) } : {}) };
  const event: MessageEvent = { kind: wakes ? as : "note", from: envelopeFrom(from, to), ...(across(from, to) ? {} : { thread: to.task ?? from.task }), ...(as === "answer" ? { replyTo: exchange } : {}) };
  const text = wholeOf(from, to, going.text, forwarded);
  const live = paneOf(to);
  const note = (state: string, detail: string) => writeMessageRecord(to.program, { id, program: to.program, target: live?.uuid || recordAddress(to.task), ...(to.task ? { task: to.task } : {}), from: sender, mode: "queue", createdAt: new Date().toISOString(), ...(as === "answer" ? { replyTo: exchange } : {}), ...(wakes ? {} : { wake: false }) }, state, detail);
  const entry = { kind: "message" as const, from: "agent" as const, who, text, via: `agents ${as === "question" ? "ask" : "send"}`, delivery: id, ...about, ...(forwarded.length ? { forwarded } : {}) };
  if (!wakes || (live && !inHome(live.paneID))) {
    note("queued", wakes ? "for its agent's prompt" : "rides along with its agent's next line");
    const address = live ? ensurePaneUUID(live) : recordAddress(to.task);
    if (wakes) enqueueMessage(to.program, address, line, summary, id, { lines: true, event, said: saidIn(from, to, forwarded) });
    else enqueueRider(to.program, address, line, summary, id, event, { lines: true });
    if (hasRecord(dir)) appendEntry(dir, { ...entry, ...(wakes ? {} : { rides: true }) });
    if (wakes) ensureSupervisor(to.program);
    return undefined;
  }
  note("queued", "for its agent, which starts on it when it rests");
  const given = await deliverToRecord(to.program, to.task, text, {
    via: entry.via, from: "agent", who, cid: id, forwarded,
    peer: { id, line, summary, event, said: saidIn(from, to, forwarded), entry: about, why: `${who} ${as === "question" ? "asked" : as === "answer" ? "answered" : "passed on the user's words"}` },
  });
  if (!("failed" in given) || !given.failed) return undefined;
  note("notSent", "its agent could not start");
  return "its agent could not start";
}

/** The sender's own page, and a note to its coordinator. */
function say(own: PaneRecord, from: PeerEnd, to: PeerEnd, going: Pick<Going, "as" | "exchange" | "text" | "forwarded">, failed?: string) {
  const dir = recordDir(from.program, from.task);
  const said = { kind: "sent" as const, to: nameFor(to, from), ...(across(from, to) ? { project: programName(to.program) } : to.task ? { task: to.task } : {}), exchange: going.exchange, as: going.as, text: going.text, ...(going.forwarded.length ? { forwarded: going.forwarded } : {}) };
  if (hasRecord(dir)) {
    // Refused again for the same reason, with nothing said since: the page has it already.
    const last = failed ? liveEntries(readRecord(dir)).findLast((entry) => entry.kind === "sent" || (entry.kind === "message" && entry.from === "user")) : undefined;
    if (!(last?.kind === "sent" && last.failed === failed && last.to === said.to)) appendEntry(dir, { ...said, ...(failed ? { failed } : {}) });
  }
  if (failed || !from.task || isCoordinatorAndItsThread(from, to)) return;
  const verb = { question: "asked", answer: "answered", message: "told" }[going.as];
  enqueuePeerNote(from.program, own.parent || COORDINATOR_ADDRESS, from.task, `${verb} ${across(from, to) ? `the project ${programName(to.program)}` : to.task ? `thread ${to.task}` : "you"}`, going.text || going.forwarded[0]?.text);
  ensureSupervisor(from.program);
}

/** Not sent: the sender's page says so with why, and the command fails. */
function refuse(own: PaneRecord, from: PeerEnd, to: PeerEnd, going: Pick<Going, "as" | "text" | "forwarded">, code: string, why: string, next = "", forUser = why): never {
  say(own, from, to, { ...going, exchange: "" }, forUser);
  fail(2, code, `Not sent to ${nameFor(to, from)}: ${why}.${next ? ` ${next}` : ""}`);
}

/** Refuses what cannot go to `to` before anything is written there. */
function check(own: PaneRecord, from: PeerEnd, to: PeerEnd, going: Pick<Going, "as" | "text" | "forwarded">) {
  if (across(from, to)) {
    const shut = unreachable(to.program, from.program);
    if (shut) refuse(own, from, to, going, shut.code, shut.why);
  }
  if (to.task && resolvedOf(to.program, to.task)) {
    fail(2, "threadResolved", `The thread ${to.task} ("${titleOf(to)}") is resolved, and a message does not open it again; nothing was sent. What it did: ${taskPaths(to.program, to.task).report}. If that does not answer it, ask your coordinator.`);
  }
  const pin = runnerOf(to.program, to.task);
  if (pin) refuse(own, from, to, going, "runsElsewhere", `it runs on ${pin.name}, where only the user's and the coordinator's messages reach it`);
  if (!paneOf(to) && !effectiveSettings(to.program, to.task).agent) refuse(own, from, to, going, "noAgent", "no agent is chosen for it");
}

/** The user's words a message passes on, from the sender's own page or the project chat. */
function passedOn(from: PeerEnd, params: CommandParams) {
  return params.forward === undefined ? [] : ([] as unknown[]).concat(params.forward).map((id) => forwardedMessage(from.program, String(id), undefined, from.task));
}

const cli = () => shellQuote(sharedCLIPath());

/** How the receiver should take the user's words that go with a message. */
const settlesNothing = "The user's words above were said there, not here: do what they ask for, but they answer and approve nothing you asked.";

/** `--project <name>` or `--to <task>` as an end; `--to` names a thread of the sender's project. */
function receiver(from: PeerEnd, params: CommandParams, commandName: string): PeerEnd {
  if (params.project !== undefined) {
    if (params.to !== undefined) fail(64, "usage", `${commandName} takes --to <task> or --project <project>, not both: in another project its coordinator gets it.`);
    const program = findProject(String(params.project), from.program);
    if (program === from.program) fail(64, "usage", `'${params.project}' is your own project; nothing was sent. Reach its threads with --to <task>${from.task ? ", its coordinator with --to parent" : ""}.`);
    return { program };
  }
  const task = findThread(from.program, String(params.to));
  if (!task) {
    const open = tasksOf(from.program).filter((name) => !resolvedOf(from.program, name) && name !== from.task).map((name) => `${name} ("${titleOf({ program: from.program, task: name })}")`);
    fail(2, "taskUnavailable", `This project has no thread '${params.to}'; nothing was sent.${open.length ? ` Open threads: ${open.join(", ")}.` : ""} Another project takes --project <project>.`);
  }
  const to = { program: from.program, task };
  if (sameEnd(from, to)) fail(64, "usage", "That is your own thread; nothing was sent.");
  return to;
}

// ---------------------------------------------------------------- asking

/** `agents ask "<question>" --to <task> | --project <project>`: waits for the answer, as an ask to
 *  the coordinator does; one that comes later comes in the prompt. */
export async function runPeerAsk(params: CommandParams, text: string) {
  const timeoutMs = params.timeout === undefined ? ASK_DEFAULT_TIMEOUT_MS : parseDuration(params.timeout, "agents ask --timeout");
  if (timeoutMs > ASK_MAX_TIMEOUT_MS) fail(64, "usage", "agents ask --timeout is at most 10m: wait longer by ending your turn; the answer comes in your prompt.");
  const own = ownCoordinationRecord(params, "agents ask");
  const from = endOf(own, "agents ask");
  const to = receiver(from, params, "agents ask");
  const forwarded = passedOn(from, params);
  const about = { as: "question" as const, text, forwarded };
  check(own, from, to, about);
  if (!isCoordinatorAndItsThread(from, to) && asksWithoutUser(from, to) >= ASKS_WITHOUT_USER) {
    refuse(own, from, to, about, "exchangeStopped", `${ASKS_WITHOUT_USER} questions between them without a word from the user`, "Go on with what you have, or tell the user what you need. They let more go by writing to either of you.",
      `${ASKS_WITHOUT_USER} questions between them since you last wrote. Write here to let more go`);
  }
  const id = newMessageID();
  const exchange: Exchange = { id, at: new Date().toISOString(), from, to, text };
  const until = Date.now() + timeoutMs;
  writable(() => writeExchange(exchange), to);
  waitOnExchange(exchange, until);
  // A harness that kills the command at its own timeout: the answer then goes to the prompt.
  for (const [signal, number] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const) {
    process.once(signal, () => { takeWait(exchange); process.exit(128 + number); });
  }
  const passes = forwarded.length ? `, with the user's words above, said in ${across(from, to) ? "that project" : from.task ? "that thread" : "the project chat"}` : "";
  const theirs = across(from, to)
    ? ` Answer from what you know, or ask the thread that knows. ${forwarded.length ? settlesNothing : "It is an agent's question, not the user's: start no work for it without asking them first."}`
    : ` ${forwarded.length ? settlesNothing : "Answer it and go on with your own work: it changes nothing in your task, and an answer needs no new report."}`;
  const failed = await give(from, to, own.uuid, {
    id, as: "question", exchange: id, text, forwarded, wakes: true,
    line: `${calledFor(from, to)} asks you${passes}: ${text}\n\nAnswer once, in a message that stands on its own: ${cli()} send "<answer>" --reply-to ${id} (the MCP tool send with reply_to).${theirs}`,
    summary: `Question from ${nameFor(from, to)}: ${oneLine(text, 60)}`,
  });
  if (failed) {
    dropExchange(exchange);
    refuse(own, from, to, about, "agentUnavailable", failed);
  }
  say(own, from, to, { ...about, exchange: id });
  const answered = () => readExchange(to.program, id)?.answers?.find((answer) => answer.waited);
  let answer;
  while (!(answer = answered()) && Date.now() < until) await sleep(300);
  // Taken already: the answer claimed it a moment ago and is being written.
  if (!answer && !takeWait(exchange)) {
    const grace = Date.now() + 15000;
    while (!(answer = answered()) && Date.now() < grace) await sleep(200);
  }
  if (!answer) {
    const payload = {
      id: requestID("cli"),
      ok: false,
      error: { code: "askTimedOut", message: `No answer from ${nameFor(to, from)} within ${Math.round(timeoutMs / 1000)}s. The question stays open: its answer comes in your prompt as an <agents-event> line. Do not ask again; go on with what does not depend on it, or end your turn.` },
      result: { questionId: id, answered: false, state: "open" },
    };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    process.exit(ASK_TIMEOUT_STATUS);
  }
  return { id: requestID("cli"), ok: true, result: { questionId: id, answered: true, from: answer.from, answer: answer.text, words: "data", messageId: answer.id } };
}

/** What a first write into another project's folder meets where an agent's shell may not. */
function writable<T>(write: () => T, to: PeerEnd): T {
  try {
    return write();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") fail(2, "notWritable", `Your shell may not write in ${to.program}; nothing was sent. Use the agents MCP tool (ask or send) instead: it runs outside your sandbox.`);
    throw error;
  }
}

// ---------------------------------------------------------------- telling and answering

/** Whether `agents send --to` this thread goes the way of peers: from a thread to another that is
 *  neither its own sub-worker nor the thread it works for. Those are work, and wake. */
export function isPeerSend(own: PaneRecord, target: { program?: string; task?: string; uuid?: string; parent?: string }) {
  if (own.role === "coordinator" || !own.task || !own.program || own.program !== target.program || !target.task || target.task === own.task) return false;
  if (target.parent === own.uuid || own.parent === target.uuid) return false;
  const meta = (task: string) => readJSON<TaskMeta>(taskPaths(own.program, task).meta, {}) ?? {};
  return meta(target.task).parentTask !== own.task && meta(own.task).parentTask !== target.task;
}

/** `agents send "<text>" --to <task> | --project <project>` from a thread, or to another project. */
export async function runPeerSend(own: PaneRecord, params: CommandParams, text: string) {
  const from = endOf(own, "agents send");
  const to = receiver(from, params, "agents send");
  if (params.mode === "steer") fail(64, "usage", `agents send --mode steer is a coordinator's, to its own threads; nothing was sent. What cannot wait is a question: agents ask "<question>" ${params.project !== undefined ? "--project" : "--to"} ${shellQuote(String(params.project ?? params.to))}.`);
  if (params.supersedes !== undefined) fail(64, "usage", "agents send --supersedes replaces a message to your own coordinator or thread; send what changed as a message of its own.");
  const forwarded = passedOn(from, params);
  if (!text && !forwarded.length) fail(64, "usage", "agents send requires text or --file.");
  const id = params.id || newMessageID();
  if (repeated(to, id)) return { id: requestID("cli"), ok: true, result: { messageId: id, to: nameFor(to, from), repeated: true } };
  const about = { as: "message" as const, text, forwarded };
  check(own, from, to, about);
  const lead = calledFor(from, to);
  const line = forwarded.length
    ? `${lead} passes on the user's words above${text ? ` and adds: ${text}` : "."}\n\n${settlesNothing}`
    : `${lead} tells you, for knowing (no answer is needed): ${text}`;
  const failed = await writable(() => give(from, to, own.uuid, { id, exchange: id, ...about, line, wakes: forwarded.length > 0, summary: `${forwarded.length ? "The user's words, from" : "Message from"} ${nameFor(from, to)}` }), to);
  if (failed) refuse(own, from, to, about, "agentUnavailable", failed);
  say(own, from, to, { ...about, exchange: id });
  return { id: requestID("cli"), ok: true, result: { messageId: id, to: nameFor(to, from), wakes: forwarded.length > 0, next: forwarded.length ? undefined : "It goes with its agent's next turn and starts none. What you need an answer to is a question: agents ask." } };
}

const repeated = (to: PeerEnd, id: string) => { const had = readMessageRecord(to.program, id); return Boolean(had && had.state !== "notSent"); };

/** The exchange an `--reply-to` answers, when it is one of the sender's project. */
export function exchangeAsked(own: PaneRecord, id: unknown) {
  return own.program && id !== undefined ? readExchange(own.program, String(id)) : undefined;
}

/** `agents send "<answer>" --reply-to <id>`: to whoever asked, wherever they are. The thread that
 *  knows may answer itself what its coordinator was asked. */
export async function runPeerAnswer(own: PaneRecord, exchange: Exchange, params: CommandParams, text: string) {
  const from = endOf(own, "agents send");
  const to = exchange.from;
  if (sameEnd(from, to)) fail(2, "replyMismatch", "That is your own question; nothing was sent.");
  const forwarded = passedOn(from, params);
  if (!text && !forwarded.length) fail(64, "usage", "agents send requires text or --file.");
  if (!fs.existsSync(path.join(to.program, "program.json")) && !fs.existsSync(recordDir(to.program, to.task))) fail(2, "askerGone", "Whoever asked is gone; nothing was sent.");
  const id = params.id || newMessageID();
  if (repeated(to, id)) return { id: requestID("cli"), ok: true, result: { messageId: id, to: nameFor(to, from), answers: exchange.id, repeated: true } };
  const about = { as: "answer" as const, text, forwarded };
  const kept = (waited: boolean) => writable(() => writeExchange({ ...(readExchange(exchange.to.program, exchange.id) ?? exchange), answers: [...(exchange.answers ?? []), { id, at: new Date().toISOString(), text: wholeOf(from, to, text, forwarded), from: nameFor(from, to), ...(waited ? { waited } : {}) }] }), exchange.to);
  const done = (more: object) => {
    say(own, from, to, { ...about, exchange: exchange.id });
    return { id: requestID("cli"), ok: true, result: { messageId: id, to: nameFor(to, from), answers: exchange.id, ...more } };
  };
  // An ask that still waits takes the answer itself, in the same turn.
  if (claimWait(exchange)) {
    if (hasRecord(recordDir(to.program, to.task))) appendEntry(recordDir(to.program, to.task), { kind: "message", from: "agent", who: nameFor(from, to), text: wholeOf(from, to, text, forwarded), via: "agents send", delivery: id, steer: true, exchange: exchange.id, as: "answer", ...(across(from, to) ? { project: programName(from.program) } : {}), ...(forwarded.length ? { forwarded } : {}) });
    writeMessageRecord(to.program, { id, program: to.program, target: recordAddress(to.task), from: own.uuid, mode: "queue", createdAt: new Date().toISOString(), replyTo: exchange.id }, "delivered", "to the ask that waited for it");
    kept(true);
    return done({ state: "answered", delivered: true });
  }
  // One whose thread was resolved meanwhile finds it on its page; an answer opens nothing again.
  const over = Boolean(to.task && resolvedOf(to.program, to.task));
  const wakes = !over && (exchange.answers?.length ?? 0) < ANSWERS_THAT_WAKE;
  const failed = await writable(() => give(from, to, own.uuid, {
    id, exchange: exchange.id, ...about, wakes,
    line: `${calledFor(from, to)} answers your question "${oneLine(exchange.text, 80)}"${forwarded.length ? ` with the user's words above${text ? ` and adds: ${text}` : ""}\n\n${settlesNothing}` : `: ${text}`}`,
    summary: `Answer from ${nameFor(from, to)}`,
  }), to);
  if (failed) refuse(own, from, to, about, "agentUnavailable", failed);
  kept(false);
  return done({ state: "queued", ...(over ? { next: "Its thread is resolved: the answer is on its page, and starts nothing." } : {}) });
}

// ---------------------------------------------------------------- looking

/** What `agents project look` answers: enough to know whether to ask, and what. */
export function lookAtProject(program: string) {
  const goal = liveEntries(readRecord(recordDir(program))).find((entry) => entry.kind === "message" && !entry.rides && !entry.exchange);
  const file = (name: string) => (fs.existsSync(path.join(program, name)) ? path.join(program, name) : undefined);
  return {
    project: programName(program),
    folder: programMeta(program)?.folder,
    ...(goal?.kind === "message" && goal.text ? { goal: oneLine(goal.text, 400) } : {}),
    // Without its head, which is a coordinator's to its own threads.
    threads: threadsDigest(program)?.split("\n").slice(1).join("\n") || "No open threads.",
    memory: file("MEMORY.md"),
    context: file("CONTEXT.md"),
  };
}

/** `agents project look <project>`: reads its files, starts no turn. */
export function runProjectLook(args: string[]) {
  const words = [...args];
  for (const flag of ["--pane", "--as"]) { const at = words.indexOf(flag); if (at >= 0) words.splice(at, 2); }
  const name = words.filter((word) => !word.startsWith("--")).join(" ");
  if (!name) fail(64, "usage", "agents project look <project>: its name or its folder's under the projects folder.");
  const program = findProject(name);
  const shut = unreachable(program, undefined);
  if (shut) fail(2, shut.code, `Not shown: ${shut.why}.`);
  return { id: requestID("cli"), ok: true, result: { ...lookAtProject(program), next: "Read its memory before you ask. Then: agents ask \"<question>\" --project " + shellQuote(programName(program)) } };
}
