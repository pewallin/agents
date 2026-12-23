// Whether an agent took a line it was given (Peter, 2026-12-01: "lita på att agenter mottagit
// meddelanden (börjat jobba)"). Typing it, or a host having it, says nothing: the agent may be hung,
// may refuse it, or may have left it in its prompt. A delivered line is kept, in
// <program>/.run/sent/<uuid>/, until its agent works; one the host says it refused goes back into the
// queue; one nobody can tell about is told of, never sent twice: it may have arrived.

import fs from "node:fs";
import path from "node:path";
import { AT_PROMPT_STATES } from "./processes.js";
import { agentSessionFile, findSessionFile, readAgentStateForPane } from "./agent-state.js";
import { hostGet } from "./approvals.js";
import { enqueueMessage, queueNames, readQueued } from "./messages.js";
import { shellQuote } from "./launch.js";
import { sharedCLIPath } from "./briefs.js";
import { processAlive } from "./supervisor-control.js";
import { readJSON, writeFileAtomic } from "./program.js";
import type { RunLine } from "./record.js";
import type { PaneRecord, QueuedMessage } from "./types.js";

// How long an agent has to begin on a line (AGENTS_APP_TAKEN_MS in tests).
export function takenMs() {
  const ms = Number(process.env.AGENTS_APP_TAKEN_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : 2 * 60 * 1000;
}

// The longest a CLI types one line, or waits for a host to take it (promptHosted).
export const TYPING_MS = 60 * 1000;

// How long a host that does not answer may be on its way back (a newer one takes over its pane).
const HOST_GONE_MS = 15 * 1000;

// How many times a line the host says its agent refused is sent again.
export const MAX_TRIES = 3;

/** What was given to an agent, until it works on it: which prompt or typed line, and the queue
 *  files it came from. */
export interface SentLine {
  at: number;
  paneID: string;
  /** Its host's id for the prompt; none for a typed line. */
  promptId?: string;
  /** The message file a typed line names (lineMark). */
  mark?: string;
  /** The agent had not shown itself yet. */
  fresh?: boolean;
  /** Enter was pressed once more for it. */
  entered?: boolean;
  /** Its mark was seen on the pane's screen. */
  seen?: boolean;
  queued: Array<{ name: string; entry: QueuedMessage; tries?: number }>;
  /** The process that types it, until it has: one that died there left it unknown whether it came in. */
  typist?: number;
}

/** What is known of an agent when a line's fate is asked. */
interface AgentSigns {
  status?: string;
  hook?: string;
  screen?: string;
  sessionFile?: (paneID: string) => { file?: string } | undefined;
  prompt?: (paneID: string, route: string) => any;
  now?: number;
}

/** New Project's goal as .run/goal.json keeps it. */
export interface KeptGoal {
  at: number;
  text: string;
  start?: { text: string; summary: string };
  messageId?: string;
  panePid?: number;
  /** Its agent's host said it did not take it. */
  refused?: boolean;
}

function sentDirectory(program: string, uuid: string) {
  return path.join(program, ".run", "sent", uuid);
}

// Keeps what was just given to an agent. `queued` are the queue files' names and contents.
// `file`: written over, once it was typed.
export function keepSent(program: string, uuid: string, { paneID, promptId, queued, mark, fresh, typist }: Omit<SentLine, "at">, now = Date.now(), file = path.join(sentDirectory(program, uuid), `${now}-${process.pid}.json`)) {
  writeFileAtomic(file, `${JSON.stringify({ at: now, paneID, promptId, queued, mark, fresh, typist })}\n`);
  return { file, at: now };
}

// What waits to be taken, by agent: [{ uuid, file, sent }].
export function sentLines(program: string) {
  const root = path.join(program, ".run", "sent");
  let uuids: string[] = [];
  try {
    uuids = fs.readdirSync(root);
  } catch {
    return [];
  }
  return uuids.flatMap(uuid => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(root, uuid)).filter(name => name.endsWith(".json")).sort();
    } catch {
      return [];
    }
    return names.map(name => ({ uuid, file: path.join(root, uuid, name), sent: readJSON<SentLine | undefined>(path.join(root, uuid, name), undefined) }));
  });
}

export function dropSent(file: string) {
  fs.rmSync(file, { force: true });
  try {
    fs.rmdirSync(path.dirname(file));
  } catch {
    // More wait for that agent.
  }
}

/** Waits for the lines being given to an agent this moment to be in: the host of one that starts
 *  takes them once its agent is awake, and what is steered meanwhile went past them. False when
 *  they are not in by then. */
export async function linesAreIn(program: string, uuid: string, waitMs = 20_000) {
  const givenNow = () => queueNames(program, uuid, ".sending").length > 0
    || sentLines(program).some(line => line.uuid === uuid && line.sent?.typist !== undefined && processAlive(line.sent.typist));
  for (const deadline = Date.now() + waitMs; givenNow();) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return true;
}

// Puts lines back as they were queued, each with how often it was tried. Answers those that were
// tried enough and stay out, each by its own count: a new message that went in with one refused
// before does not go with it. `always`: all go back (their agent went, and refused nothing).
export function requeue(program: string, uuid: string, sent: SentLine, { always = false } = {}): SentLine["queued"] {
  const given = sent.queued.map(item => ({ ...item, tries: (Number(item.tries) || 0) + 1 }));
  for (const { name, entry, tries } of given.filter(item => always || item.tries < MAX_TRIES)) {
    writeFileAtomic(path.join(program, ".queue", uuid, name), `${JSON.stringify({ ...entry, tries })}\n`);
    fs.rmSync(path.join(program, ".queue", uuid, `${name}.sending`), { force: true });
  }
  return always ? [] : given.filter(item => item.tries >= MAX_TRIES);
}

// The name of the file a line points at: in the line itself, and nowhere else.
export function lineMark(line: string) {
  return String(line || "").match(/\d{8}T\d{6}-[0-9a-f]{4}\.md/)?.[0];
}

// Whether a line's mark is on a screen, however the TUI wraps, indents and frames what was typed.
export function showsMark(text: string | undefined, mark: string | undefined) {
  return Boolean(mark) && String(text || "").replace(/[\s│┃║|╭╮╰╯]+/g, "").includes(mark as string);
}

function holdsMark(file: string | undefined, mark: string | undefined) {
  try {
    return Boolean(file && mark) && fs.readFileSync(file as string, "utf8").includes(mark as string);
  } catch {
    return false;
  }
}

/** Whether the session of an agent that is gone has the line: it got it, whatever became of it. The
 *  next agent goes on in that session, and would get the message twice. `run`: its run in the record,
 *  which names the session of one in Chat, whose hooks may never have said it. */
export function sessionHas(sent: SentLine, run?: Pick<RunLine, "agent" | "session">, sessionFile = agentSessionFile, findFile = findSessionFile) {
  return holdsMark(sessionFile(sent.paneID, sent.at)?.file, sent.mark)
    || holdsMark(run?.agent && run.session ? findFile(run.agent, run.session) : undefined, sent.mark);
}

// How long after a line was typed it must show somewhere, if it came in at all.
export const VANISHED_MS = 6 * 1000;

// Where a line stands: "taken", "refused" (the agent did not get it: its host says so, or it is
// nowhere), "waiting", or "unknown": nothing this agent has says when it works. `status` is the agent's
// state, its screen's included; `hook` only what its hooks say; `screen` what its pane shows now.
// A line given to an agent that had not shown itself yet (`fresh`: no hook, no session) may have gone
// to a TUI that was only starting: its first hook, or a spinner on its screen, is then no turn.
export function takenState(sent: SentLine, { status, hook, screen, sessionFile = agentSessionFile, prompt = hostGet, now = Date.now() }: AgentSigns = {}) {
  if (sent.promptId) {
    const answer = prompt(sent.paneID, `/api/prompt?id=${encodeURIComponent(sent.promptId)}`);
    if (answer?.state === "taken") return "taken";
    if (answer?.state === "failed") return "refused";
    if (answer?.state === "sent") return "waiting";
    // A host that no longer knows it (another process): the agent's own signs say.
  }
  const shown = sent.seen || showsMark(screen, sent.mark);
  const at = { hook: (Number(readAgentStateForPane(sent.paneID)?.ts) || 0) * 1000, written: 0 };
  let file;
  try {
    file = sessionFile(sent.paneID)?.file;
    at.written = file ? fs.statSync(file).mtimeMs : 0;
  } catch {
    at.written = 0;
  }
  // Its session has it.
  if (holdsMark(file, sent.mark)) return "taken";
  // Whoever typed it died there, and it shows nowhere: what the agent does is not of it.
  if (sent.typist && !shown) return screen !== undefined && now - sent.at >= VANISHED_MS ? "refused" : "waiting";
  // At work: it began.
  const asks = status === "attention" || status === "question";
  const works = (state: string | undefined) => Boolean(state) && state !== "attention" && state !== "question" && !AT_PROMPT_STATES.has(state as string);
  if (works(sent.fresh && !shown ? hook : status)) return "taken";
  // A turn shorter than a tick: its hooks reported, or its session was written to, since. Hooks count
  // in whole seconds. One that waits on the user began only if it did something since: a question
  // before its session (whether it trusts the folder) says nothing.
  if ((!sent.fresh || shown) && Math.max(at.hook, at.written) >= sent.at + 1000) return "taken";
  // The host that had it is gone, and nothing has moved since: it never came to the agent.
  if (sent.promptId) return now - sent.at >= HOST_GONE_MS ? "refused" : "waiting";
  // Typed while the TUI was starting, and it shows nowhere: the TUI threw it away.
  if (sent.fresh && !shown && screen !== undefined && sent.mark) return now - sent.at >= VANISHED_MS && !asks ? "refused" : "waiting";
  return (status === undefined || asks) && !at.hook && !at.written ? "unknown" : "waiting";
}

// New Project's goal, kept until a coordinator has begun on it (Peter, 2026-12-01): the agent may
// never start, its pane may close with the line in its queue, and nobody else knows what it said.
function goalFile(program: string) {
  return path.join(program, ".run", "goal.json");
}

export function keepGoal(program: string, { text, start, messageId, panePid, at = Date.now() }: Omit<KeptGoal, "at"> & { at?: number }) {
  writeFileAtomic(goalFile(program), `${JSON.stringify({ at, text, start, messageId, panePid })}\n`);
}

// Gives a coordinator the goal, after its start message when that came with it.
export function giveGoal(program: string, record: PaneRecord, { text, start }: Pick<KeptGoal, "text" | "start">, now = Date.now()) {
  if (start) enqueueMessage(program, record.uuid, start.text, start.summary, undefined, { lines: true, event: { kind: "start" }, at: now });
  // After the start, whichever millisecond it is: the two go in together, as the user's message.
  const messageId = enqueueMessage(program, record.uuid, `From the user: ${text}`, text, undefined, { lines: true, event: { kind: "message", from: "user" }, at: now + 1 });
  keepGoal(program, { text, start, messageId, panePid: record.panePid, at: now });
  return messageId;
}

// Whether the goal is on its way to an agent: in its queue, or given to it and not yet begun on.
export function goalOnItsWay(program: string, uuid: string, goal: KeptGoal) {
  return queueNames(program, uuid, ".txt").some(name => readQueued(path.join(program, ".queue", uuid, name))?.id === goal.messageId)
    || queueNames(program, uuid, ".sending").length > 0
    || sentLines(program).some(line => line.uuid === uuid && line.sent?.queued?.some(item => item.entry?.id === goal.messageId));
}

// Gives the goal again where nobody began on it: to the agent started anew in the coordinator's pane
// (it left at a question, or crashed), and after a minute where the host said it refused it. Never
// to an agent that may have it.
export const GOAL_AGAIN_MS = 60 * 1000;
export function giveGoalAgain(program: string, record: PaneRecord, now = Date.now()) {
  const goal = keptGoal(program);
  if (!goal || !record?.uuid || goalOnItsWay(program, record.uuid, goal)) return false;
  if (goal.panePid === record.panePid && !(goal.refused && now - goal.at >= GOAL_AGAIN_MS)) return false;
  giveGoal(program, record, goal, now);
  return true;
}

// That the host said no agent got it.
export function noteGoalRefused(program: string, ids: Array<string | undefined>) {
  const goal = keptGoal(program);
  if (goal && ids.includes(goal.messageId as string)) writeFileAtomic(goalFile(program), `${JSON.stringify({ ...goal, refused: true })}\n`);
}

export function keptGoal(program: string) {
  const goal = readJSON<KeptGoal | undefined>(goalFile(program), undefined);
  return goal && typeof goal.text === "string" && goal.text ? goal : undefined;
}

// `ids`: the messages an agent began on.
export function dropGoal(program: string, ids: Array<string | undefined>) {
  const goal = keptGoal(program);
  if (!goal || !ids.includes(goal.messageId as string)) return false;
  fs.rmSync(goalFile(program), { force: true });
  return true;
}

// What its sender's coordinator is told of a worker that did not begin on a line.
export function notTakenLine(task: string, refused: boolean) {
  const cli = shellQuote(sharedCLIPath());
  const why = refused ? "its agent refused it three times" : "nothing shows that its agent began on it; it may have arrived, so it was not sent again";
  return `Worker ${task} has not taken a message: ${why}. Do not count on it having been read. Look at ${cli} status --json: if the worker works, leave it; if it does not, ${cli} respawn ${task} --replace --why "It took no messages" starts it again on its brief and report, and you send the message again. Tell the user in one sentence.`;
}

// What the user is told when it is the coordinator that did not: nobody else can.
export const COORDINATOR_NOT_TAKEN = "The coordinator has not started on a message from its threads. Open the project to see why.";
