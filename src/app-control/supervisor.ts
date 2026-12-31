// A program's supervisor: one process per program that looks at its agents every two seconds. The loop,
// what it reads and what it keeps; its steps are in the supervisor-*.ts beside it.

import { askServer, TMuxUnanswered, type TMuxAnswer } from "../tmux-server.js";
import fs from "node:fs";
import path from "node:path";
import { effectiveStatus, paneContent, type WatchedScreen } from "./delivery.js";
import { enqueueMessage, queueNames, RIDER_SUFFIX } from "./messages.js";
import { fail } from "./output.js";
import { runTMux } from "./panes.js";
import { sleep } from "./placement.js";
import { AT_PROMPT_STATES, paneRunsAgent } from "./processes.js";
import { coordinationPaneRecords, readJSON, writeFileAtomic } from "./program.js";
import { readAgentStateForPane } from "./agent-state.js";
import { hostsSession, isWorkerRecord } from "./spawn-support.js";
import { followOffers } from "./steer.js";
import { recordCoordinatorSession } from "./threads.js";
import { agentStatuses, cliVersion, ensureSupervisor, readFileOr, runningSupervisor, supervisorBeatFile } from "./supervisor-control.js";
import { emptyQueues, queuedAddresses, type QueueTarget } from "./supervisor-queue.js";
import { followSentLines } from "./supervisor-sent.js";
import { followWorkers } from "./supervisor-workers.js";
import { supervisorLog, type SupervisorTick } from "./supervisor-tick.js";
import { deliveredAt } from "./user-input.js";
import { processWatches, readWatches } from "./watch.js";
import { dropStaleNotify, settleTerminalNotify } from "./notify.js";
import { wakeForQuietThreads } from "./quiet-threads.js";
import { homeTick, recordAddress } from "./home.js";
import { subagentFor } from "./record-send.js";
import { resumeTick } from "./resume.js";
import { effectiveSettings } from "./agent-settings.js";
import { BACKGROUND_SUMMARY, RESUME_SUMMARY } from "../turn-usage.js";
import { savedWorkerField } from "./stalled.js";
import { pendingTurnNotify } from "./conversation.js";
import { giveGoalAgain, keptGoal, sentLines } from "./taken.js";
import type { CommandOf, PaneRecord, TrackedWorker } from "./types.js";

// The supervisor looks once every TICK_MS.
export const TICK_MS = 2000;
// It ends after this many ticks in a row with nothing to look after, or without an answer from tmux.
const IDLE_TICKS = 10;
const UNREACHABLE_TICKS = 150;

// How often the supervisor looks for quiet threads (P8): they are quiet for days, so seldom.
export const QUIET_CHECK_MS = 10 * 60 * 1000;

/** What a supervisor keeps between its ticks. */
interface Supervision {
  program: string;
  /** The tmux server its panes are on, by pid. */
  server: string | undefined;
  workers: Map<string, TrackedWorker>;
  panes: Map<string, WatchedScreen>;
  /** What workers.json holds, as it was last written. */
  savedState: string;
  quietCheckedAt: number;
}

export async function runSupervisor(command: CommandOf<"agent-supervise">) {
  const program = command.params.program;
  if (!program) fail(64, "usage", "agents supervise requires --program.");
  fs.mkdirSync(path.join(program, ".run"), { recursive: true });
  const pidFile = path.join(program, ".run", "supervisor.pid");
  if (runningSupervisor(program)) return;
  // Started from inside an agent's sandbox (Codex's denies the tmux socket), it would see no pane
  // and keep a supervisor that can, started by the next command outside it, from running.
  if (!hasServerToWatch()) {
    supervisorLog(`cannot reach tmux; not supervising ${program}`);
    return;
  }
  fs.writeFileSync(pidFile, `${process.pid}\n`);
  const beat = () => writeFileAtomic(supervisorBeatFile(program), `${JSON.stringify({ pid: process.pid, version: cliVersion(), beatAt: Date.now() })}\n`);
  beat();
  supervisorLog(`supervising ${program}`);

  const supervision = resumeSupervision(program);
  let idleTicks = 0;
  let unreachableTicks = 0;
  for (;;) {
    if (Number(readFileOr(pidFile, "").trim()) !== process.pid) {
      supervisorLog("another supervisor took over; exiting");
      return;
    }
    beat();
    const queued = queuedNames(program);
    // Without an answer from tmux no pane is known gone or new: nothing is decided this tick.
    const records = reachPanes(supervision);
    if (!records) {
      // A server that runs and does not answer is waited for as long as it takes: messages wait for it.
      if (tooBusy(askServer(["display-message", "-p", "#{pid}"]))) {
        await sleep(TICK_MS);
        continue;
      }
      unreachableTicks += 1;
      if (unreachableTicks === 1) supervisorLog("cannot reach tmux; waiting");
      if (unreachableTicks >= UNREACHABLE_TICKS) {
        supervisorLog("tmux gone for 5 minutes; exiting");
        fs.rmSync(pidFile, { force: true });
        return;
      }
    } else {
      unreachableTicks = 0;
      idleTicks = await superviseOnce(supervision, records, beat) ? 0 : idleTicks + 1;
      if (idleTicks >= IDLE_TICKS) {
        supervisorLog("no workers, watches or queued lines; exiting");
        endUnlessNew(program, pidFile, { queued, panes: records.map(record => record.uuid) });
        return;
      }
    }
    await sleep(TICK_MS);
  }
}

/** What waits for the supervisor by name: every queued line and note, and every watch. */
function queuedNames(program: string) {
  return [
    ...queuedAddresses(program).flatMap(uuid => [".txt", RIDER_SUFFIX].flatMap(suffix => queueNames(program, uuid, suffix)).map(name => `${uuid}/${name}`)),
    ...readWatches(program).map(watch => watch.id),
  ];
}

/** Ends a supervisor with nothing left to look after. What came while it took its last look saw it
 *  run, and started no other: such a line waited for the next command. So its pid file goes first,
 *  and a supervisor is started for what its last look (`seen`) did not have. */
export function endUnlessNew(program: string, pidFile: string, seen: { queued: string[]; panes: string[] }, start = ensureSupervisor) {
  if (Number(readFileOr(pidFile, "").trim()) !== process.pid) return;
  fs.rmSync(pidFile, { force: true });
  const came = queuedNames(program).some(name => !seen.queued.includes(name))
    || coordinationPaneRecords().some(record => record.program === program && !seen.panes.includes(record.uuid));
  if (!came) return;
  supervisorLog("something came as it ended; another supervisor takes it");
  start(program);
}

/** One tick. Whether anything is left to look after. It beats between its steps: on a busy computer
 *  each takes a while, and one that is only slow is not stuck. */
async function superviseOnce(supervision: Supervision, records: PaneRecord[], beat: () => void) {
  const { program } = supervision;
  const agentOf = (task?: string) => String(effectiveSettings(program, task).agent || "").trim().split(/\s+/)[0] || undefined;
  const { tick, targets } = lookAround(supervision, records);
  // What each thread's running subagent does: its answers, silences, questions and turns.
  await followWorkers(tick);
  beat();
  if (tick.now - supervision.quietCheckedAt >= QUIET_CHECK_MS) {
    supervision.quietCheckedAt = tick.now;
    wakeForQuiet(tick);
  }
  saveKnown(supervision, tick);
  beat();
  // What was given to agents: taken once they work on it, put back where refused, told of otherwise.
  const given = await followSentLines(tick);
  beat();
  // Queued lines go into idle agents whose screen has been still for a few seconds.
  const pending = await emptyQueues(tick, targets, agentOf);
  beat();
  const goalWaits = giveKeptGoal(tick);
  const offered = followOffers(program, records);
  beat();
  const homeRunning = tendHome(tick);
  beat();
  const resuming = resumeStopped(tick, agentOf);
  const watching = processWatches(program);
  // A notify mark waits for its coordinator's turn to end.
  if (dropStaleNotify(program, tick.now)) supervisorLog("a notify mark no turn took is dropped");
  const notifying = Boolean(pendingTurnNotify(program)) && liveCoordinators(program, records).length > 0;
  return tick.programWorkers.length > 0 || [given, pending, offered, homeRunning, watching].some(count => count !== 0) || goalWaits || resuming || notifying;
}

/** Whether a tmux server runs that this process may reach, answering now or not. */
export function hasServerToWatch() {
  const answer = askServer(["display-message", "-p", "#{pid}"]);
  return answer.kind === "ok" || tooBusy(answer);
}

function tooBusy(answer: TMuxAnswer) {
  return answer.kind === "unanswered" && answer.error.busy;
}

function tmuxServer() {
  return runTMux(["display-message", "-p", "#{pid}"]);
}

function runFile(program: string, name: string) {
  return path.join(program, ".run", name);
}

// What the supervisor knows of each worker outlives the supervisor (a new version or a stuck one
// replaces it): one that started afresh took a turn under way for new work, and the end of that
// turn for a stop. Another tmux server (a restart, a restore) starts afresh: its panes are new.
function resumeSupervision(program: string): Supervision {
  const saved = readJSON<{ server?: string; workers?: Record<string, TrackedWorker> }>(runFile(program, "workers.json"), {});
  const server = tmuxServer();
  return { program, server, workers: new Map(saved.server === server ? Object.entries(saved.workers || {}) : []), panes: new Map(), savedState: "", quietCheckedAt: 0 };
}

/** Every agent's pane, or nothing while tmux does not answer. */
function reachPanes(supervision: Supervision) {
  const server = tmuxServer();
  const records = server === undefined ? undefined : coordinationPaneRecords({ strict: true });
  if (records && server !== supervision.server) {
    supervisorLog(`tmux server ${server} replaces ${supervision.server}; tracking its workers afresh`);
    supervision.server = server;
    supervision.workers.clear();
    supervision.panes.clear();
  }
  return records;
}

function liveCoordinators(program: string, records: PaneRecord[]) {
  return records.filter(record => record.program === program && record.role === "coordinator" && !record.dead);
}

/** What the agents do and show now: the workers, whoever a line waits for, and the coordinators. */
function lookAround({ program, workers, panes }: Supervision, records: PaneRecord[]) {
  const programWorkers = records.filter(record => record.program === program && isWorkerRecord(record));
  const targets: QueueTarget[] = queuedAddresses(program).map(uuid => ({ uuid, record: records.find(record => record.uuid === uuid) }));
  const watched = [...new Set([
    ...programWorkers.map(record => record.paneID),
    ...targets.map(target => target.record?.paneID),
    ...sentLines(program).map(line => records.find(record => record.uuid === line.uuid)?.paneID),
  ])].filter((paneID): paneID is string => Boolean(paneID));
  // The program's coordinators are asked about too, for the sessions that lead it.
  const coordinators = liveCoordinators(program, records);
  const unwatched = coordinators.filter(record => !watched.includes(record.paneID));
  const statuses = agentStatuses([...watched, ...unwatched.map(record => record.paneID)]);
  const now = Date.now();
  for (const record of unwatched) {
    const status = statuses.get(record.paneID);
    if (status?.sessionId && status.agent) {
      recordCoordinatorSession(program, { via: "changed", agent: status.agent, session: status.sessionId, uuid: record.uuid });
    }
  }
  // A turn the coordinator marked to notify, where no view host takes it with the turn (R7).
  for (const record of coordinators) {
    if (settleTerminalNotify(program, record, AT_PROMPT_STATES.has(statuses.get(record.paneID)?.status), now)) {
      supervisorLog(`the coordinator in ${record.paneID} notifies the user of its turn`);
    }
  }
  for (const paneID of watched) {
    const { text, hash } = paneContent(paneID);
    const previous = panes.get(paneID) || {};
    panes.set(paneID, { text, hash, stableTicks: hash && hash === previous.hash ? (previous.stableTicks || 0) + 1 : 0, deliveredAt: previous.deliveredAt || 0, begunAt: previous.begunAt });
  }
  const statusOf = (paneID: string) => effectiveStatus(statuses.get(paneID)?.status, panes.get(paneID), { hosted: () => hostsSession(paneID) });
  // What each task's coordinator was last told of (a silence, a start that never began): kept
  // across tmux servers too, so nothing is told twice.
  const notified = readJSON<Record<string, any>>(runFile(program, "notified.json"), {});
  const tick: SupervisorTick = { program, now, records, programWorkers, statuses, statusOf, panes, workers, notified, notifiedChanged: false };
  return { tick, targets };
}

/** Threads quiet for two days: their coordinator is woken once to resolve those that are over (P8). */
function wakeForQuiet(tick: SupervisorTick) {
  const { program, now, records, notified, statusOf } = tick;
  const told = wakeForQuietThreads(program, records, {
    now,
    notified,
    statusOf,
    isWorker: isWorkerRecord,
    // A line that reached its worker, or its agent's own hooks, are activity too.
    deliveredAt: (forProgram, uuid) => {
      const record = uuid && records.find(candidate => candidate.uuid === uuid);
      const hookAt = record ? (Number(readAgentStateForPane(record.paneID)?.ts) || 0) * 1000 : 0;
      return Math.max(deliveredAt(forProgram, uuid), hookAt);
    },
  });
  if (told.length === 0) return;
  tick.notifiedChanged = true;
  supervisorLog(`quiet for ${told.length === 1 ? "two days or more" : "days"}: ${told.join(", ")}; its coordinator may resolve them`);
}

/** Writes what the next supervisor needs, where it changed. */
function saveKnown(supervision: Supervision, { program, notified, notifiedChanged }: SupervisorTick) {
  if (notifiedChanged) writeFileAtomic(runFile(program, "notified.json"), `${JSON.stringify(notified, null, 2)}\n`);
  const state = JSON.stringify({ server: supervision.server, workers: Object.fromEntries(supervision.workers) }, savedWorkerField);
  if (state === supervision.savedState) return;
  writeFileAtomic(runFile(program, "workers.json"), `${state}\n`);
  supervision.savedState = state;
}

/** New Project's goal, while no agent has begun on it and the coordinator's pane is there. Whether it waits. */
function giveKeptGoal({ program, now, records }: SupervisorTick) {
  const lead = records.find(record => record.program === program && record.role === "coordinator" && !record.task);
  if (!lead || !keptGoal(program)) return false;
  if (!lead.dead && paneRunsAgent(lead).ok && giveGoalAgain(program, lead, now)) {
    supervisorLog(`gave the goal again to the coordinator in ${lead.paneID}: no agent had begun on it`);
  }
  return true;
}

/** The record's subagent, started when none runs; where tmux cannot say whether one does, the
 *  record's own queue, which the one that runs (or starts) takes over. */
function subagentOrQueue(program: string, task: string | undefined, why: string) {
  try {
    return subagentFor(program, task, { start: true, why });
  } catch (error) {
    if (!(error instanceof TMuxUnanswered)) throw error;
    return recordAddress(task);
  }
}

/** The agents' home: rest, reminders, a subagent that died mid-turn. How many run there. */
function tendHome({ program, now, statuses }: SupervisorTick) {
  return homeTick(program, (uuid: string, text: string) => enqueueMessage(program, uuid, text, "Reminder", undefined, { event: { kind: "note", own: true } }), now, statuses,
    (uuid: string, text: string, summary: string, task: string) => enqueueMessage(program, uuid, text, summary, undefined, { event: { kind: "wake", thread: task } }),
    undefined,
    (task: string | undefined, line: string) => {
      const uuid = subagentOrQueue(program, task, "it took over a turn the agent before it did not finish");
      if (uuid) enqueueMessage(program, uuid, line, "A turn to take over", undefined, { event: { kind: "message", from: "user", thread: task || undefined } });
    },
    (task: string | undefined, line: string) => {
      const uuid = subagentOrQueue(program, task, "its background command was stopped");
      if (uuid) enqueueMessage(program, uuid, line, `${BACKGROUND_SUMMARY} was stopped`, undefined, { starts: true, event: { kind: "note", own: true } });
    });
}

/** Those whose agent stopped on something that passes go on by themselves once it has. Whether one still waits. */
function resumeStopped({ program, now }: SupervisorTick, agentOf: (task?: string) => string | undefined) {
  return resumeTick(program, {
    agentOf,
    now,
    log: supervisorLog,
    resume: (task, line) => {
      const uuid = subagentOrQueue(program, task, "it went on by itself");
      if (uuid) enqueueMessage(program, uuid, line, RESUME_SUMMARY, undefined, { starts: true, event: { kind: "note", own: true } });
      return Boolean(uuid);
    },
  }).stay;
}
