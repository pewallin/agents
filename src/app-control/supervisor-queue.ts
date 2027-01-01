// The queues the supervisor empties (supervisor.ts), once a tick: what waits for an agent goes into
// its prompt once it stands there, to the subagent that runs its record now, or to nobody.

import { TMuxUnanswered } from "../tmux-server.js";
import fs from "node:fs";
import path from "node:path";
import { settleStaleClaims, typeQueuedLines } from "./ask.js";
import { deliveryHold, noteDelivery, updateMessageRecord } from "./delivery.js";
import { COORDINATOR_ADDRESS, handsOver, recordAddress, recordOfAddress } from "./home.js";
import { answersNow, deliveryReminder, isOfOneRun, promoteDueRiders, queueNames, readQueued, RIDER_SUFFIX, startsRestedCoordinator, usersTurn, type WaitingLine } from "./messages.js";
import { screenNotes } from "./note-screening.js";
import { programMeta } from "./program.js";
import { readRecord, readRuns, recordDir, recordState } from "./record.js";
import { subagentFor } from "./record-send.js";
import { holdsForLimit } from "./resume.js";
import { hostsSession } from "./spawn-support.js";
import { MAX_TRIES } from "./taken.js";
import { appInputState, userIsWriting } from "./user-input.js";
import { supervisorLog, type SupervisorTick } from "./supervisor-tick.js";
import type { CodedError, PaneRecord } from "./types.js";

/** An agent's queue: its address, and its pane while it has one. */
export interface QueueTarget { uuid: string; record: PaneRecord | undefined }

/** The agent a record's settings name, by its task (none for the coordinator). */
type AgentOf = (task?: string) => string | undefined;

/** The addresses with something in their queue. */
export function queuedAddresses(program: string) {
  try {
    return fs.readdirSync(queueOf(program)).filter(name => !name.startsWith("."));
  } catch {
    return [];
  }
}

/** Gives every queue what can go in now. How many lines still wait for their time or their agent. */
export async function emptyQueues(tick: SupervisorTick, targets: QueueTarget[], agentOf: AgentOf) {
  let pending = 0;
  for (const target of targets) pending += await emptyQueue(tick, target, agentOf);
  return pending;
}

function queueOf(program: string, uuid = "") {
  return path.join(program, ".queue", uuid);
}

async function emptyQueue(tick: SupervisorTick, target: QueueTarget, agentOf: AgentOf) {
  const { program, now } = tick;
  const { uuid, record } = target;
  // This computer runs threads for a project kept on another (docs/runner.md): its coordinator is
  // there, and what waits for it here is the runner's to send, also when that is not running now.
  if (uuid === COORDINATOR_ADDRESS && programMeta(program)?.runsFor) return 0;
  settleStaleClaims(program, uuid);
  // Notes whose time came go in by themselves; one waiting for its time keeps this supervisor.
  const riders = promoteDueRiders(program, uuid, now);
  if (riders.screen.length > 0) screenNotes(program, uuid, riders.screen, { log: supervisorLog });
  const messages = queueNames(program, uuid, ".txt");
  // For a record, whichever of its subagents runs: the coordinator's address, or a subagent of
  // the coordinator or a thread that rested, ended, went, or hands over to another agent (its
  // record's settings name another, followSettings). Moved to the one that runs; one starts for
  // the user's or the coordinator's words (the coordinator's, for anything but lines it only
  // takes note of). Before, a thread's were dropped as undelivered: the user's answer to a card
  // was lost when its agent went.
  const owner = !record || record.dead || handsOver(program, uuid) ? recordOfAddress(program, uuid) : undefined;
  if (owner && fs.existsSync(path.join(recordDir(program, owner.task), "conversation.jsonl"))) {
    return riders.waiting + passOn(tick, target, owner.task, messages, agentOf);
  }
  if (!record || record.dead) {
    if (messages.length > 0) {
      setAside(program, uuid, messages, "its agent's pane is gone");
      supervisorLog(`dropped ${messages.length} message(s) for missing pane ${uuid}`);
      return riders.waiting;
    }
    setAside(program, uuid, queueNames(program, uuid, RIDER_SUFFIX), "its agent's pane is gone");
  }
  if (!record || messages.length === 0) {
    // Only an empty directory: a promote may be typing claimed lines from it.
    try {
      fs.rmdirSync(queueOf(program, uuid));
    } catch {
      // Not empty, or gone.
    }
    return riders.waiting;
  }
  return riders.waiting + await typeIntoPrompt(tick, uuid, record, messages, agentOf);
}

/** Another supervisor (one starting while this one ends) may have moved a line first. */
function moveLine(from: string, to: string) {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as CodedError)?.code !== "ENOENT") throw error;
  }
}

/** Lines nobody is there to take: kept aside, and their records say why. */
function setAside(program: string, uuid: string, names: string[], why: string) {
  const aside = queueOf(program, ".undelivered");
  if (names.length > 0) fs.mkdirSync(aside, { recursive: true });
  for (const name of names) {
    const file = path.join(queueOf(program, uuid), name);
    updateMessageRecord(program, readQueued(file)?.id, "undelivered", why);
    moveLine(file, path.join(aside, `${uuid}-${name}`));
  }
}

/** Whether a thread was resolved, or its agent closed: a watch it left behind starts none again. */
function isOver(program: string, task: string) {
  const dir = recordDir(program, task);
  const runs = readRuns(dir);
  return Boolean(runs[0]?.closed) || recordState(readRecord(dir), runs) === "resolved";
}

/** A record's lines go to the subagent that runs it now. How many wait here for one. */
function passOn({ program, now }: SupervisorTick, { uuid, record }: QueueTarget, task: string | undefined, messages: string[], agentOf: AgentOf) {
  const dir = queueOf(program, uuid);
  const entries = [...messages, ...queueNames(program, uuid, RIDER_SUFFIX)].map(name => ({ name, entry: readQueued(path.join(dir, name)) }));
  const stale = ({ entry }: WaitingLine) => !entry || isOfOneRun(entry);
  for (const item of entries.filter(stale)) fs.rmSync(path.join(dir, item.name), { force: true });
  const moving = entries.filter(item => !stale(item));
  if (moving.length === 0) return 0;
  // Its agent is out of usage: what agents sent it waits in its queue until it goes on by itself.
  if (!moving.some(({ entry }) => entry!.event?.from === "user") && holdsForLimit(program, task, agentOf(task), now)) return 0;
  // What its agent asked to be told starts it again: it ended its turn on that reminder or watch,
  // and was told nothing once it had rested (2026-12-23).
  // One whose agent went each time it was given it starts no more: it waits for the next that does.
  const triedEnough = ({ entry }: WaitingLine) => (entry!.tries ?? 0) >= MAX_TRIES;
  const starts = task ? ({ entry }: WaitingLine) => ["message", "answer", "question"].includes(entry!.event?.kind as string) || answersNow(entry, now) || (Boolean(entry!.starts) && !isOver(program, task)) : ({ entry }: WaitingLine) => startsRestedCoordinator(entry, now);
  let target: string | undefined;
  try {
    target = subagentFor(program, task, { start: moving.some(item => starts(item) && !triedEnough(item)) });
  } catch (error) {
    // Whether its agent runs cannot be told now: all of it waits, and the supervisor with it.
    if (!(error instanceof TMuxUnanswered)) throw error;
    return moving.length;
  }
  if (target && target !== uuid) {
    fs.mkdirSync(queueOf(program, target), { recursive: true });
    for (const { name } of moving) moveLine(path.join(dir, name), path.join(queueOf(program, target), name));
    supervisorLog(`moved ${moving.length} line(s) for ${task || "the coordinator"} to ${target}`);
    return 0;
  }
  if (target) {
    // It hands over once its turn ends: what waits goes to the one after it.
    noteDelivery(program, uuid, record?.paneID as string, { queued: moving.length, waiting: "its agent hands over to another once its turn ends" }, now);
    return moving.length;
  }
  // Threads' notes wait for a coordinator to start for them: this supervisor waits too.
  if (!task) return moving.filter(({ entry }) => entry!.due && !entry!.held).length;
  // What a command that was killed left for the thread's next agent, or was tried enough, stays
  // for it. The rest is over with the agent it was for.
  if (uuid === recordAddress(task)) return 0;
  // What another agent told it (a rider) waits for its next turn, whichever agent has it.
  const kept = moving.filter(item => item.name.endsWith(RIDER_SUFFIX) || (starts(item) && triedEnough(item)));
  if (kept.length > 0) fs.mkdirSync(queueOf(program, recordAddress(task)), { recursive: true });
  for (const { name } of kept) moveLine(path.join(dir, name), path.join(queueOf(program, recordAddress(task)), name));
  setAside(program, uuid, moving.filter(item => !kept.includes(item)).map(({ name }) => name), "nothing runs its thread to take it");
  return 0;
}

/** Types what waits into an idle agent whose screen has been still for a few seconds. How many still wait. */
async function typeIntoPrompt({ program, now, panes, statusOf }: SupervisorTick, uuid: string, record: PaneRecord, messages: string[], agentOf: AgentOf) {
  const entryOf = (name: string) => readQueued(path.join(queueOf(program, uuid), name));
  const note = (waiting: string) => noteDelivery(program, uuid, record.paneID, { queued: messages.length, waiting }, now);
  const pane = panes.get(record.paneID) || {};
  const home = recordOfAddress(program, uuid);
  const users = messages.some(name => entryOf(name)?.event?.from === "user");
  if (home && !users && holdsForLimit(program, home.task, agentOf(home.task), now)) {
    note("its agent is out of usage: it waits until the limit opens again");
    return 0;
  }
  let waiting = deliveryHold(record, statusOf(record.paneID), pane, now, { hosted: hostsSession(record.paneID), users });
  if (!waiting) {
    const input = await appInputState(record.paneID);
    if (userIsWriting(input)) waiting = `the user ${input.mayHaveDraft ? "has an unsent draft" : "is typing"} in pane ${record.paneID}`;
  }
  if (waiting) {
    note(waiting);
    return messages.length;
  }
  // The user's words take a turn of their own: what waits from agents goes in once it ends.
  const turn = usersTurn(messages.map(name => ({ name, entry: entryOf(name) })));
  // Whether only the user's own words go in (a thread's reply field): the turn they start is
  // the user's, and the worker's answer goes to its coordinator as a line of the thread.
  const byUser = turn.every(name => entryOf(name)?.event?.from === "user");
  // Claimed one by one: a promote typing them in itself may have taken some.
  if (!typeQueuedLines(program, uuid, record, turn, deliveryReminder(record))) return messages.length;
  pane.deliveredAt = now;
  const left = messages.length - turn.length;
  noteDelivery(program, uuid, record.paneID, { queued: left, delivered: turn.length, byUser }, now);
  return left;
}
