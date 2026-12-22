// A program's supervisor: delivering messages and watching agents.

import fs from "node:fs";
import path from "node:path";
import { requestID, sendRequest, socketPath, tokenPath } from "./app-socket.js";
import { settleStaleClaims, typeQueuedLines } from "./ask.js";
import { deliveryFile, deliveryHold, effectiveStatus, HOOK_STATES, noteDelivery, paneContent, screenState, updateMessageRecord, type DeliveryNote, type WatchedScreen } from "./delivery.js";
import { RIDER_SUFFIX, startsRestedCoordinator, THREADS_NOW, deliveryReminder, promoteDueRiders, enqueueMessage, queueNames, readQueued, usersTurn, wakeSummary, type WaitingLine } from "./messages.js";
import { fail } from "./output.js";
import { localPaneRef, runTMux, setPaneOption } from "./panes.js";
import { sleep } from "./placement.js";
import { AT_PROMPT_STATES, paneRunsAgent } from "./processes.js";
import { coordinationPaneRecords, notifyApp, readJSON, writeFileAtomic } from "./program.js";
import { readAgentStateForPane } from "./agent-state.js";
import { acpHostMetadataPath, acpHostPromptPath, acpHostRuntimeTempDir } from "../acp-host-paths.js";
import { hostsSession, isWorkerRecord } from "./spawn-support.js";
import { followOffers } from "./steer.js";
import { screenNotes } from "./note-screening.js";
import { recordCoordinatorSession } from "./threads.js";
import { agentStatuses, cliVersion, readFileOr, runningSupervisor, supervisorBeatFile } from "./supervisor-control.js";
import { followWorkers } from "./supervisor-workers.js";
import type { SupervisorTick } from "./supervisor-tick.js";
import { processWatches } from "./watch.js";
import { dropStaleNotify, settleTerminalNotify } from "./notify.js";
import { wakeForQuietThreads } from "./quiet-threads.js";
import { handsOver, homeTick, recordOfAddress } from "./home.js";
import { recordDir } from "./record.js";
import { subagentFor } from "./record-send.js";
import { holdsForLimit, resumeTick } from "./resume.js";
import { effectiveSettings } from "./agent-settings.js";
import { RESUME_SUMMARY } from "../turn-usage.js";
import { savedWorkerField } from "./stalled.js";
import { NOTIFY_OPTION, notifyOptionValue, pendingTurnNotify } from "./conversation.js";
import { COORDINATOR_NOT_TAKEN, dropGoal, dropSent, giveGoalAgain, keptGoal, noteGoalRefused, notTakenLine, requeue, sentLines, showsMark, takenMs, takenState } from "./taken.js";
import type { CodedError, CommandOf, CommandParams, PaneRecord, TrackedWorker } from "./types.js";

// When a line still in a prompt gets its Enter once more.
export const ENTER_AGAIN_MS = 8000;

// How often the supervisor looks for quiet threads (P8): they are quiet for days, so seldom.
export const QUIET_CHECK_MS = 10 * 60 * 1000;

// Typing into a prompt the user is writing in would mix the line into their draft and send both.
// The app knows when the user last typed into a pane and whether that may still sit unsent.
export const USER_QUIET_MS = 8000;
export const DRAFT_HOLD_MS = 10 * 60 * 1000;

// An app-control request whose failure changes nothing: no app, an older app, or a slow one
// answer undefined.
export async function appRequestIfRunning(method: string, params: CommandParams) {
  const currentSocketPath = socketPath();
  if (!fs.existsSync(currentSocketPath)) return undefined;
  try {
    const token = process.env.AGENTS_APP_TOKEN || fs.readFileSync(tokenPath(), "utf8").trim();
    const line = await Promise.race([
      sendRequest(currentSocketPath, { id: requestID("cli"), method, params: { ...params, token } }),
      sleep(3000).then(() => { throw new Error("timed out"); }),
    ]);
    const response = JSON.parse(line);
    return response.ok === false ? undefined : (response.result ?? {});
  } catch {
    return undefined;
  }
}

// Without an answer the screen check alone decides.
export function appInputState(paneID: string) {
  return appRequestIfRunning("surface.input_state", { pane: localPaneRef(paneID) });
}

/** What the app knows of the user's typing in a pane. */
interface AppInput { secondsSinceInput?: number; mayHaveDraft?: boolean }

export function userIsWriting(input: AppInput | undefined) {
  if (typeof input?.secondsSinceInput !== "number") return false;
  const quietMs = input.secondsSinceInput * 1000;
  return quietMs < USER_QUIET_MS || (input.mayHaveDraft === true && quietMs < DRAFT_HOLD_MS);
}

export function supervisorLog(message: string) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

// The supervisor looks once every TICK_MS.
export const TICK_MS = 2000;
// When lines last reached the agent with this @agents_uuid.
export function deliveredAt(program: string, uuid: string) {
  if (!uuid) return 0;
  return Date.parse(readJSON<Partial<DeliveryNote>>(deliveryFile(program, uuid), {}).deliveredAt || "") || 0;
}

// When the user's own words last went in alone (a thread's reply field), as the last delivery.
export function userDeliveredAt(program: string, uuid: string) {
  if (!uuid) return 0;
  const record = readJSON<Partial<DeliveryNote>>(deliveryFile(program, uuid), {});
  return record.byUser ? Date.parse(record.deliveredAt || "") || 0 : 0;
}

// When the user last sent a prompt from a pane's ACP view, as its host noted it.
export function viewPromptAt(paneID: string) {
  const file = acpHostPromptPath(acpHostMetadataPath(acpHostRuntimeTempDir(), paneID));
  return Date.parse(readJSON<{ at?: string }>(file, {}).at || "") || 0;
}

// When the user last gave a worker input: typing in its pane (as the app saw it) or a prompt from
// its ACP view. Typing on iOS or in a tmux client of one's own is not seen. `submitted`: only input
// that was sent (the last key sent the prompt), not a draft still being written.
export async function userInputAt(record: PaneRecord, { submitted = false } = {}) {
  const input = await appInputState(record.paneID);
  const sent = !submitted || input?.mayHaveDraft !== true;
  const typed = sent && typeof input?.secondsSinceInput === "number" ? Date.now() - input.secondsSinceInput * 1000 : 0;
  return Math.max(typed, viewPromptAt(record.paneID));
}

// The user answered their open questions of a worker when they sent it input after asking and its
// agent took it: it works, or its hooks reported since (a turn too short for a tick to see).
export async function userAnswerAt(record: PaneRecord, status: string | undefined) {
  const userAt = await userInputAt(record, { submitted: true });
  if (!userAt) return 0;
  const reportedAt = (Number(readAgentStateForPane(record.paneID)?.ts) || 0) * 1000;
  return status === "working" || reportedAt >= userAt - 1000 ? userAt : 0;
}

export async function runSupervisor(command: CommandOf<"agent-supervise">) {
  const program = command.params.program;
  if (!program) fail(64, "usage", "agents supervise requires --program.");
  const runDir = path.join(program, ".run");
  fs.mkdirSync(runDir, { recursive: true });
  const pidFile = path.join(runDir, "supervisor.pid");
  if (runningSupervisor(program)) return;
  // Started from inside an agent's sandbox (Codex's denies the tmux socket), it would see no pane
  // and keep a supervisor that can, started by the next command outside it, from running.
  if (runTMux(["display-message", "-p", "#{pid}"]) === undefined) {
    supervisorLog(`cannot reach tmux; not supervising ${program}`);
    return;
  }
  fs.writeFileSync(pidFile, `${process.pid}\n`);
  const beat = () => writeFileAtomic(supervisorBeatFile(program), `${JSON.stringify({ pid: process.pid, version: cliVersion(), beatAt: Date.now() })}\n`);
  beat();
  supervisorLog(`supervising ${program}`);

  // What the supervisor knows of each worker outlives the supervisor (a new version or a stuck one
  // replaces it): one that started afresh took a turn under way for new work, and the end of that
  // turn for a stop. Another tmux server (a restart, a restore) starts afresh: its panes are new.
  const stateFile = path.join(runDir, "workers.json");
  const saved = readJSON<{ server?: string; workers?: Record<string, TrackedWorker> }>(stateFile, {});
  let server = runTMux(["display-message", "-p", "#{pid}"]);
  const workers = new Map<string, TrackedWorker>(saved.server === server ? Object.entries(saved.workers || {}) : []);
  let savedState = "";
  // What each task's coordinator was last told of (a silence, a start that never began): kept
  // across tmux servers too, so nothing is told twice.
  const notifiedFile = path.join(runDir, "notified.json");
  const panes = new Map<string, WatchedScreen>();
  let quietTicks = 0;
  let quietCheckedAt = 0;
  let unreachableTicks = 0;
  const agentOf = (task?: string) => String(effectiveSettings(program, task).agent || "").trim().split(/\s+/)[0] || undefined;
  for (;;) {
    if (Number(readFileOr(pidFile, "").trim()) !== process.pid) {
      supervisorLog("another supervisor took over; exiting");
      return;
    }
    beat();
    // Without an answer from tmux no pane is known gone or new: nothing is decided this tick.
    const currentServer = runTMux(["display-message", "-p", "#{pid}"]);
    const records = currentServer === undefined ? undefined : coordinationPaneRecords({ strict: true });
    if (!records) {
      unreachableTicks += 1;
      if (unreachableTicks === 1) supervisorLog("cannot reach tmux; waiting");
      if (unreachableTicks >= 150) {
        supervisorLog("tmux gone for 5 minutes; exiting");
        fs.rmSync(pidFile, { force: true });
        return;
      }
      await sleep(2000);
      continue;
    }
    unreachableTicks = 0;
    if (currentServer !== server) {
      supervisorLog(`tmux server ${currentServer} replaces ${server}; tracking its workers afresh`);
      server = currentServer;
      workers.clear();
      panes.clear();
    }
    const programWorkers = records.filter(record => record.program === program && isWorkerRecord(record));
    const queueDir = path.join(program, ".queue");
    let queued: string[] = [];
    try {
      queued = fs.readdirSync(queueDir).filter(name => !name.startsWith("."));
    } catch {
      queued = [];
    }
    const targets = queued
      .map(uuid => ({ uuid, record: records.find(record => record.uuid === uuid) }));
    const watched = [...new Set([
      ...programWorkers.map(record => record.paneID),
      ...targets.map(target => target.record?.paneID),
      ...sentLines(program).map(line => records.find(record => record.uuid === line.uuid)?.paneID),
    ])].filter((paneID): paneID is string => Boolean(paneID));
    // The program's coordinators are asked about too, for the sessions that lead it.
    const coordinators = records.filter(record => record.program === program && record.role === "coordinator" && !record.dead && !watched.includes(record.paneID));
    const statuses = agentStatuses([...watched, ...coordinators.map(record => record.paneID)]);
    const now = Date.now();
    for (const record of coordinators) {
      const status = statuses.get(record.paneID);
      if (status?.sessionId && status.agent) {
        recordCoordinatorSession(program, { via: "changed", agent: status.agent, session: status.sessionId, uuid: record.uuid });
      }
    }
    // A turn the coordinator marked to notify, where no view host takes it with the turn (R7).
    for (const record of records.filter(candidate => candidate.program === program && candidate.role === "coordinator" && !candidate.dead)) {
      if (settleTerminalNotify(program, record, AT_PROMPT_STATES.has(statuses.get(record.paneID)?.status), now)) {
        supervisorLog(`the coordinator in ${record.paneID} notifies the user of its turn`);
      }
    }

    for (const paneID of watched) {
      const { text, hash } = paneContent(paneID);
      const previous = panes.get(paneID) || {};
      panes.set(paneID, { text, hash, stableTicks: hash && hash === previous.hash ? (previous.stableTicks || 0) + 1 : 0, deliveredAt: previous.deliveredAt || 0 });
    }
    const statusOf = (paneID: string) => effectiveStatus(statuses.get(paneID)?.status, panes.get(paneID), { hosted: () => hostsSession(paneID) });
    const notified = readJSON<Record<string, any>>(notifiedFile, {});

    const tick: SupervisorTick = { program, now, records, programWorkers, statuses, statusOf, panes, workers, notified, notifiedChanged: false };
    // What each thread's running subagent does: its answers, silences, questions and turns.
    await followWorkers(tick);
    // Threads quiet for two days: their coordinator is woken once to resolve those that are over (P8).
    if (now - quietCheckedAt >= QUIET_CHECK_MS) {
      quietCheckedAt = now;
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
      if (told.length > 0) {
        tick.notifiedChanged = true;
        supervisorLog(`quiet for ${told.length === 1 ? "two days or more" : "days"}: ${told.join(", ")}; its coordinator may resolve them`);
      }
    }
    if (tick.notifiedChanged) writeFileAtomic(notifiedFile, `${JSON.stringify(notified, null, 2)}\n`);
    const state = JSON.stringify({ server, workers: Object.fromEntries(workers) }, savedWorkerField);
    if (state !== savedState) {
      writeFileAtomic(stateFile, `${state}\n`);
      savedState = state;
    }

    // What was given to agents: taken once they work on it, put back where refused, told of otherwise.
    const sentAll = sentLines(program);
    for (const { uuid, file, sent } of sentAll) {
      const record = records.find(candidate => candidate.uuid === uuid);
      if (!sent || !Array.isArray(sent.queued)) { dropSent(file); continue; }
      const mark = (state: string, detail: string) => { for (const item of sent.queued) updateMessageRecord(program, item.entry?.id, state, detail); };
      if (!record || record.dead) {
        // A record's line goes back to its queue, and from there to the subagent that runs it next.
        if (recordOfAddress(program, uuid) && requeue(program, uuid, sent)) mark("queued", "its agent went before it took it; the next one gets it");
        else mark("undelivered", "its agent's pane went away before it was taken");
        dropSent(file);
        continue;
      }
      // Seen once is seen: a long answer soon takes it off the screen.
      if (sent.fresh && !sent.seen && showsMark(panes.get(record.paneID)?.text, sent.mark)) {
        sent.seen = true;
        writeFileAtomic(file, `${JSON.stringify(sent)}\n`);
      }
      const taken = takenState(sent, { status: statusOf(record.paneID), hook: HOOK_STATES.has(statuses.get(record.paneID)?.status) ? statuses.get(record.paneID)!.status : undefined, screen: panes.get(record.paneID)?.text });
      if (taken === "taken" || taken === "unknown") {
        if (taken === "taken") mark("begun", "its agent works on it");
        // An agent nothing is known of has it, unless it stands at a question.
        if (taken === "taken" || !["attention", "question"].includes(statusOf(record.paneID)!)) dropGoal(program, sent.queued.map(item => item.entry?.id));
        dropSent(file);
        continue;
      }
      // The line may still lie in the prompt: Enter once more, unless the user writes there.
      if (taken === "waiting" && !sent.promptId && !sent.entered && now - sent.at >= ENTER_AGAIN_MS && now - sent.at < takenMs()
        && String(panes.get(record.paneID)?.text || "").trim().split("\n").slice(-6).some(text => text.includes("<agents-event"))
        && AT_PROMPT_STATES.has(statusOf(record.paneID)) && screenState(panes.get(record.paneID)?.text) !== "choice"
        && !hostsSession(record.paneID) && !userIsWriting(await appInputState(record.paneID))) {
        runTMux(["send-keys", "-t", record.paneID, "Enter"]);
        writeFileAtomic(file, `${JSON.stringify({ ...sent, entered: true })}\n`);
        supervisorLog(`pressed Enter again in ${record.paneID}: its agent has not begun on a line`);
        continue;
      }
      if (taken === "refused" && requeue(program, uuid, sent)) {
        mark("queued", "its agent refused it; it is sent again");
        supervisorLog(`${record.paneID} refused a line; it is sent again`);
        dropSent(file);
        continue;
      }
      if (taken === "waiting" && now - sent.at < takenMs()) continue;
      if (taken === "refused") noteGoalRefused(program, sent.queued.map(item => item.entry?.id));
      mark("notTaken", taken === "refused" ? "its agent refused it three times" : "nothing shows that its agent began on it");
      supervisorLog(`${record.task || "the coordinator"} in ${record.paneID} has not taken a line`);
      const untaken = workers.get(record.uuid);
      if (untaken) untaken.notTakenAt = now;
      dropSent(file);
      if (record.role === "coordinator" && !record.task) {
        setPaneOption(localPaneRef(record.paneID), NOTIFY_OPTION, notifyOptionValue(undefined, new Date(now).toISOString(), { text: COORDINATOR_NOT_TAKEN, why: "waiting" }));
        notifyApp(record.sessionName);
      } else if (record.task && record.parent) {
        enqueueMessage(program, record.parent, notTakenLine(record.task, taken === "refused"), wakeSummary(record.task, "not-taken"), undefined, { event: { kind: "wake", thread: record.task } });
      }
    }

    // Deliver queued lines into idle agents whose screen has been still for a few seconds.
    let pending = 0;
    for (const { uuid, record } of targets) {
      const dir = path.join(queueDir, uuid);
      settleStaleClaims(program, uuid);
      // Notes whose time came go in by themselves; one waiting for its time keeps this supervisor.
      const riders = promoteDueRiders(program, uuid, now);
      pending += riders.waiting;
      if (riders.screen.length > 0) screenNotes(program, uuid, riders.screen, { log: supervisorLog });
      let messages: string[] = [];
      try {
        messages = fs.readdirSync(dir).filter(name => name.endsWith(".txt")).sort();
      } catch {
        messages = [];
      }
      // For a record, whichever of its subagents runs: the coordinator's address, or a subagent of
      // the coordinator or a thread that rested, ended, went, or hands over to another agent (its
      // record's settings name another, followSettings). Moved to the one that runs; one starts for
      // the user's or the coordinator's words (the coordinator's, for anything but lines it only
      // takes note of). Before, a thread's were dropped as undelivered: the user's answer to a card
      // was lost when its agent went (Peter's switch from Kiro to Codex, 2026-12-21).
      const owner = !record || record.dead || handsOver(program, uuid) ? recordOfAddress(program, uuid) : undefined;
      if (owner && fs.existsSync(path.join(recordDir(program, owner.task), "conversation.jsonl"))) {
        const all = [...messages, ...queueNames(program, uuid, RIDER_SUFFIX)];
        const entries = all.map(name => ({ name, entry: readQueued(path.join(dir, name)) }));
        // Its old start and the reminders of its old turns are that subagent's own.
        // The coordinator's threads' digest is that one's too: the one that runs gets its own when it starts.
        const stale = ({ entry }: WaitingLine) => !entry || entry.event?.kind === "start" || (entry.event?.kind === "note" && (entry.summary === "Reminder" || entry.summary === THREADS_NOW));
        for (const item of entries.filter(stale)) fs.rmSync(path.join(dir, item.name), { force: true });
        const moving = entries.filter(item => !stale(item));
        // Its agent is out of usage: what agents sent it waits in its queue until it goes on by itself.
        if (moving.length > 0 && !moving.some(({ entry }) => entry!.event?.from === "user") && holdsForLimit(program, owner.task, agentOf(owner.task), now)) continue;
        if (moving.length > 0) {
          const starts = owner.task ? ({ entry }: WaitingLine) => entry!.event?.kind === "message" : ({ entry }: WaitingLine) => startsRestedCoordinator(entry, now);
          const target = subagentFor(program, owner.task, { start: moving.some(starts) });
          if (target && target !== uuid) {
            fs.mkdirSync(path.join(queueDir, target), { recursive: true });
            // Another supervisor (one starting while this one ends) may have moved a line first.
            for (const { name } of moving) {
              try { fs.renameSync(path.join(dir, name), path.join(queueDir, target, name)); } catch (error) { if ((error as CodedError)?.code !== "ENOENT") throw error; }
            }
            supervisorLog(`moved ${moving.length} line(s) for ${owner.task || "the coordinator"} to ${target}`);
          } else if (target) {
            // It hands over once its turn ends: what waits goes to the one after it.
            pending += moving.length;
            noteDelivery(program, uuid, record?.paneID as string, { queued: moving.length, waiting: "its agent hands over to another once its turn ends" }, now);
          } else if (!owner.task) {
            // Threads' notes wait for a coordinator to start for them: this supervisor waits too.
            pending += moving.filter(({ entry }) => entry!.due && !entry!.held).length;
          } else {
            const undelivered = path.join(program, ".queue", ".undelivered");
            fs.mkdirSync(undelivered, { recursive: true });
            for (const { name } of moving) {
              updateMessageRecord(program, readQueued(path.join(dir, name))?.id, "undelivered", "nothing runs its thread to take it");
              try { fs.renameSync(path.join(dir, name), path.join(undelivered, `${uuid}-${name}`)); } catch (error) { if ((error as CodedError)?.code !== "ENOENT") throw error; }
            }
          }
        }
        continue;
      }
      if (messages.length === 0 && (!record || record.dead)) {
        for (const name of queueNames(program, uuid, RIDER_SUFFIX)) {
          updateMessageRecord(program, readQueued(path.join(dir, name))?.id, "undelivered", "its agent's pane is gone");
          fs.mkdirSync(path.join(program, ".queue", ".undelivered"), { recursive: true });
          fs.renameSync(path.join(dir, name), path.join(program, ".queue", ".undelivered", `${uuid}-${name}`));
        }
      }
      if (messages.length === 0) {
        // Only an empty directory: a promote may be typing claimed lines from it.
        try {
          fs.rmdirSync(dir);
        } catch {
          // Not empty, or gone.
        }
        continue;
      }
      if (!record || record.dead) {
        const undelivered = path.join(program, ".queue", ".undelivered");
        fs.mkdirSync(undelivered, { recursive: true });
        for (const name of messages) {
          updateMessageRecord(program, readQueued(path.join(dir, name))?.id, "undelivered", "its agent's pane is gone");
          fs.renameSync(path.join(dir, name), path.join(undelivered, `${uuid}-${name}`));
        }
        supervisorLog(`dropped ${messages.length} message(s) for missing pane ${uuid}`);
        continue;
      }
      pending += messages.length;
      const pane = panes.get(record.paneID) || {};
      const home = recordOfAddress(program, uuid);
      if (home && !messages.some(name => readQueued(path.join(dir, name))?.event?.from === "user") && holdsForLimit(program, home.task, agentOf(home.task), now)) {
        pending -= messages.length;
        noteDelivery(program, uuid, record.paneID, { queued: messages.length, waiting: "its agent is out of usage: it waits until the limit opens again" }, now);
        continue;
      }
      let waiting = deliveryHold(record, statusOf(record.paneID), pane, now, { hosted: hostsSession(record.paneID) });
      if (!waiting) {
        const input = await appInputState(record.paneID);
        if (userIsWriting(input)) waiting = `the user ${input.mayHaveDraft ? "has an unsent draft" : "is typing"} in pane ${record.paneID}`;
      }
      if (waiting) {
        noteDelivery(program, uuid, record.paneID, { queued: messages.length, waiting }, now);
        continue;
      }
      // The user's words take a turn of their own: what waits from agents goes in once it ends.
      const turn = usersTurn(messages.map(name => ({ name, entry: readQueued(path.join(dir, name)) })));
      // Whether only the user's own words go in (a thread's reply field): the turn they start is
      // the user's, and the worker's answer goes to its coordinator as a line of the thread.
      const byUser = turn.every(name => readQueued(path.join(dir, name))?.event?.from === "user");
      // Claimed one by one: a promote typing them in itself may have taken some.
      if (!typeQueuedLines(program, uuid, record, turn, deliveryReminder(record))) continue;
      pane.deliveredAt = now;
      pending -= turn.length;
      noteDelivery(program, uuid, record.paneID, { queued: messages.length - turn.length, delivered: turn.length, byUser }, now);
    }

    // New Project's goal, while no agent has begun on it and the coordinator's pane is there.
    const lead = records.find(record => record.program === program && record.role === "coordinator" && !record.task);
    const goalWaits = lead && keptGoal(program) ? 1 : 0;
    if (lead && goalWaits && !lead.dead && paneRunsAgent(lead).ok && giveGoalAgain(program, lead, now)) {
      supervisorLog(`gave the goal again to the coordinator in ${lead.paneID}: no agent had begun on it`);
    }
    const offered = followOffers(program, records);
    // The agents' home (threads rework, step 2): rest, reminders, a subagent that died mid-turn.
    const homeRunning = homeTick(program, (uuid: string, text: string) => enqueueMessage(program, uuid, text, "Reminder", undefined, { event: { kind: "note", own: true } }), now, statuses,
      (uuid: string, text: string, summary: string, task: string) => enqueueMessage(program, uuid, text, summary, undefined, { event: { kind: "wake", thread: task } }),
      undefined,
      (task: string | undefined, line: string) => {
        const uuid = subagentFor(program, task, { start: true, why: "it took over a turn the agent before it did not finish" });
        if (uuid) enqueueMessage(program, uuid, line, "A turn to take over", undefined, { event: { kind: "message", from: "user", thread: task || undefined } });
      });
    // Those whose agent stopped on something that passes go on by themselves once it has.
    const resuming = resumeTick(program, {
      agentOf,
      now,
      log: supervisorLog,
      resume: (task, line) => {
        const uuid = subagentFor(program, task, { start: true, why: "it went on by itself" });
        if (uuid) enqueueMessage(program, uuid, line, RESUME_SUMMARY, undefined, { event: { kind: "note", own: true } });
        return Boolean(uuid);
      },
    });
    const watching = processWatches(program);
    // A notify mark waits for its coordinator's turn to end.
    if (dropStaleNotify(program, now)) supervisorLog("a notify mark no turn took is dropped");
    const notifying = pendingTurnNotify(program) && records.some(record => record.program === program && record.role === "coordinator" && !record.dead) ? 1 : 0;
    quietTicks = programWorkers.length === 0 && pending === 0 && sentAll.length === 0 && watching === 0 && offered === 0 && notifying === 0 && goalWaits === 0 && homeRunning === 0 && !resuming.stay ? quietTicks + 1 : 0;
    if (quietTicks >= 10) {
      supervisorLog("no workers, watches or queued lines; exiting");
      fs.rmSync(pidFile, { force: true });
      return;
    }
    await sleep(TICK_MS);
  }
}
