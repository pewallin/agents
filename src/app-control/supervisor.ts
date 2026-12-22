// @ts-nocheck
// A program's supervisor: delivering messages and watching agents.

import fs from "node:fs";
import path from "node:path";
import { requestID, sendRequest, socketPath, tokenPath } from "./app-socket.js";
import { settleStaleClaims, typeQueuedLines } from "./ask.js";
import { writeStatusFile, writeTaskReport } from "./briefs.js";
import { deliveryFile, deliveryHold, effectiveStatus, HOOK_STATES, noteDelivery, paneContent, screenChoiceText, screenState, updateMessageRecord } from "./delivery.js";
import { RIDER_SUFFIX, startsRestedCoordinator, THREADS_NOW, deliveryReminder, promoteDueRiders, dropQueued, enqueueMessage, enqueueThreadEvent, notBegunLine, queueNames, readQueued, turnDriver, usersTurn, waitsLine, wakeLine, wakeSummary } from "./messages.js";
import { fail, usage } from "./output.js";
import { localPaneRef, runTMux, setPaneOption } from "./panes.js";
import { sleep } from "./placement.js";
import { AT_PROMPT_STATES, COORDINATOR_ANSWER_PATIENCE_MS, SETTLED_REPORTS, oneLine, paneRunsAgent } from "./processes.js";
import { coordinationPaneRecords, notifyApp, readJSON, taskPaths, writeFileAtomic } from "./program.js";
import { isRespawning } from "./promote.js";
import { answerUserQuestions, closeOpenQuestions, isUserQuestion, questionsByTask } from "./questions.js";
import { readAgentStateForPane } from "./agent-state.js";
import { acpHostMetadataPath, acpHostPromptPath, acpHostRuntimeTempDir } from "../acp-host-paths.js";
import { closedReportState, lastWorkerReport, setWorkerReportState } from "./report.js";
import { hostsSession, isWorkerRecord } from "./spawn-support.js";
import { followOffers } from "./steer.js";
import { hostEnded } from "./alive.js";
import { screenNotes } from "./note-screening.js";
import { doneAt, markResolved, markUnresolved, recordCoordinatorSession, recordTaskSession, reopenedAfterDone, resolvesOnClose, threadsEpoch } from "./threads.js";
import { agentStatuses, cliVersion, readFileOr, runningSupervisor, supervisorBeatFile } from "./supervisor-control.js";
import { processWatches, readWatches } from "./watch.js";
import { dropStaleNotify, settleTerminalNotify } from "./notify.js";
import { wakeForQuietThreads } from "./quiet-threads.js";
import { handsOver, homeTick, inHome, recordOfAddress } from "./home.js";
import { paneRetry } from "./rate-limit.js";
import { readRecord, recordDir } from "./record.js";
import { subagentFor } from "./record-send.js";
import { holdsForLimit, resumeTick } from "./resume.js";
import { effectiveSettings } from "./agent-settings.js";
import { RESUME_SUMMARY } from "../turn-usage.js";
import { lastStep, noteActivity, savedWorkerField, stalledLine, stalledMs } from "./stalled.js";
import { NOTIFY_OPTION, notifyOptionValue, pendingTurnNotify } from "./conversation.js";
import { COORDINATOR_NOT_TAKEN, dropGoal, dropSent, giveGoalAgain, keptGoal, noteGoalRefused, notTakenLine, requeue, sentLines, showsMark, takenMs, takenState } from "./taken.js";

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
/** Whether the user answered a card in this thread's record within the last five minutes. */
const ANSWERED_LATELY_MS = 5 * 60 * 1000;
function answeredLatelyIn(program, task, now) {
  const since = new Date(now - ANSWERED_LATELY_MS).toISOString();
  return readRecord(recordDir(program, task)).some(entry => entry.kind === "answer" && entry.at >= since);
}

export async function appRequestIfRunning(method, params) {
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
export function appInputState(paneID) {
  return appRequestIfRunning("surface.input_state", { pane: localPaneRef(paneID) });
}

export function userIsWriting(input) {
  if (typeof input?.secondsSinceInput !== "number") return false;
  const quietMs = input.secondsSinceInput * 1000;
  return quietMs < USER_QUIET_MS || (input.mayHaveDraft === true && quietMs < DRAFT_HOLD_MS);
}

export function supervisorLog(message) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

// Ticks (2 s each) an agent must wait at its prompt before its turn counts as ended.
export const TURN_END_TICKS = 2;
// The supervisor looks once every TICK_MS.
export const TICK_MS = 2000;
// How long a worker may sit after its start, its screen still half that time, before its
// coordinator hears it has not begun (AGENTS_APP_NOT_BEGUN_MS in tests).
export function notBegunMs() {
  const ms = Number(process.env.AGENTS_APP_NOT_BEGUN_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : 2 * 60 * 1000;
}

// When lines last reached the agent with this @agents_uuid.
export function deliveredAt(program, uuid) {
  if (!uuid) return 0;
  return Date.parse(readJSON(deliveryFile(program, uuid), {}).deliveredAt || "") || 0;
}

// When the user's own words last went in alone (a thread's reply field), as the last delivery.
export function userDeliveredAt(program, uuid) {
  if (!uuid) return 0;
  const record = readJSON(deliveryFile(program, uuid), {});
  return record.byUser ? Date.parse(record.deliveredAt || "") || 0 : 0;
}

// When the user last sent a prompt from a pane's ACP view, as its host noted it.
export function viewPromptAt(paneID) {
  const file = acpHostPromptPath(acpHostMetadataPath(acpHostRuntimeTempDir(), paneID));
  return Date.parse(readJSON(file, {}).at || "") || 0;
}

// When the user last gave a worker input: typing in its pane (as the app saw it) or a prompt from
// its ACP view. Typing on iOS or in a tmux client of one's own is not seen. `submitted`: only input
// that was sent (the last key sent the prompt), not a draft still being written.
export async function userInputAt(record, { submitted = false } = {}) {
  const input = await appInputState(record.paneID);
  const sent = !submitted || input?.mayHaveDraft !== true;
  const typed = sent && typeof input?.secondsSinceInput === "number" ? Date.now() - input.secondsSinceInput * 1000 : 0;
  return Math.max(typed, viewPromptAt(record.paneID));
}

// The user answered their open questions of a worker when they sent it input after asking and its
// agent took it: it works, or its hooks reported since (a turn too short for a tick to see).
export async function userAnswerAt(record, status) {
  const userAt = await userInputAt(record, { submitted: true });
  if (!userAt) return 0;
  const reportedAt = (Number(readAgentStateForPane(record.paneID)?.ts) || 0) * 1000;
  return status === "working" || reportedAt >= userAt - 1000 ? userAt : 0;
}

// The latest input to a worker: a line typed in for it, or the user's own input (userInputAt).
export async function lastInputAt(program, record) {
  return Math.max(deliveredAt(program, record.uuid), await userInputAt(record));
}

export async function runSupervisor(command) {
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
  threadsEpoch(program);
  const beat = () => writeFileAtomic(supervisorBeatFile(program), `${JSON.stringify({ pid: process.pid, version: cliVersion(), beatAt: Date.now() })}\n`);
  beat();
  supervisorLog(`supervising ${program}`);

  // What the supervisor knows of each worker outlives the supervisor (a new version or a stuck one
  // replaces it): one that started afresh took a turn under way for new work, and the end of that
  // turn for a stop. Another tmux server (a restart, a restore) starts afresh: its panes are new.
  const stateFile = path.join(runDir, "workers.json");
  const saved = readJSON(stateFile, {});
  let server = runTMux(["display-message", "-p", "#{pid}"]);
  const workers = new Map(saved.server === server ? Object.entries(saved.workers || {}) : []);
  let savedState = "";
  // The stop each task's coordinator was last told of, by the report and the input it followed:
  // kept across tmux servers too, so nothing is told twice.
  const notifiedFile = path.join(runDir, "notified.json");
  const panes = new Map();
  let quietTicks = 0;
  let quietCheckedAt = 0;
  let unreachableTicks = 0;
  const agentOf = task => String(effectiveSettings(program, task).agent || "").trim().split(/\s+/)[0] || undefined;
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
    let queued = [];
    try {
      queued = fs.readdirSync(queueDir).filter(name => !name.startsWith("."));
    } catch {
      queued = [];
    }
    const targets = queued
      .map(uuid => ({ uuid, record: records.find(record => record.uuid === uuid) }));
    const watched = [...new Set([
      ...programWorkers.map(record => record.paneID),
      ...targets.filter(target => target.record).map(target => target.record.paneID),
      ...sentLines(program).map(line => records.find(record => record.uuid === line.uuid)?.paneID).filter(Boolean),
    ])];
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
    const statusOf = paneID => effectiveStatus(statuses.get(paneID)?.status, panes.get(paneID), { hosted: () => hostsSession(paneID) });
    const notified = readJSON(notifiedFile, {});
    let notifiedChanged = false;

    // Questions for the user, read once a tick.
    const questions = programWorkers.length > 0 ? questionsByTask(program) : new Map();
    // Wake the parent when a worker stops without reporting, or its pane goes away unfinished.
    for (const record of programWorkers) {
      const status = statusOf(record.paneID);
      const key = record.uuid || record.paneID;
      const tracked = workers.get(key) || { status: undefined, workingSince: 0 };
      tracked.task = record.task;
      tracked.uuid = record.uuid;
      // A thread's subagent in the agents' home: it speaks through its record, never its pane.
      const home = tracked.home ?? (tracked.home = inHome(record.paneID));
      // Every session the worker runs, as its hooks name it: its first, a /clear, a resumed copy.
      const session = statuses.get(record.paneID);
      if (session?.sessionId && session.agent && session.sessionId !== tracked.session) {
        recordTaskSession(program, record.task, { agent: session.agent, session: session.sessionId, uuid: record.uuid });
        tracked.session = session.sessionId;
      }
      // A pane a tmux restore brought back without its thread's title gets it again.
      if (!record.title) {
        const title = readJSON(taskPaths(program, record.task).meta, {}).title;
        if (title) {
          setPaneOption(localPaneRef(record.paneID), "@agents_title", title);
          notifyApp(record.sessionName);
        }
      }
      // A coordinator that took over is the parent from now on.
      tracked.parent = record.parent;
      const report = readJSON(taskPaths(program, record.task).reportJSON, undefined);
      const own = lastWorkerReport(report);
      // When the worker last reported, or was started. report.json keeps it where a tmux restore
      // drops the pane's @agents_report_at.
      // A done that stands again after a round counts from then: the input of that round is spent.
      const reportedAt = Math.max(Date.parse(own?.at || "") || 0, record.reportAt * 1000, own?.state === "done" ? doneAt(report) : 0);
      const settled = SETTLED_REPORTS.has(own?.state);
      // The user's prompt answers their open questions: each leaves their list, and the worker's
      // row says progress again (by "user") once none is open. No report is needed for it.
      let answered = [];
      if ((questions.get(record.task) || []).some(question => question.state === "open" && isUserQuestion(question))) {
        answered = answerUserQuestions(program, record, await userAnswerAt(record, status));
        if (answered.length > 0) {
          markUnresolved(program, record.task);
          supervisorLog(`${record.task}: the user answered ${answered.length === 1 ? "its question" : `${answered.length} questions`}`);
        }
      }
      if (status === "working" && tracked.status !== "working") {
        tracked.workingSince = now;
        // What set this turn going: a line typed in for the worker, or the user's own input.
        const userAt = await userInputAt(record);
        const lineAt = deliveredAt(program, record.uuid);
        tracked.inputAt = Math.max(lineAt, userAt);
        // An answered question, or new work after done or blocked: the worker works again, and its
        // row stops showing the state it left. Without input since that report it is the same work
        // running on (a turn that went on after its report, an agent restarted with its pane).
        if (answered.length === 0 && settled && SETTLED_REPORTS.has(record.reportState) && tracked.inputAt > reportedAt) {
          // Work after done is a reopen, said once: the coordinator's message records its own
          // (agents send); the user's prompt in the pane, or another line, is recorded here.
          if (own?.state !== "done") {
            setWorkerReportState(program, record, "progress", "Working again.");
          } else if (reopenedAfterDone(report)) {
            setWorkerReportState(program, record, "progress", undefined, "supervisor", { history: false });
          } else if (userAt > reportedAt && userAt >= lineAt) {
            setWorkerReportState(program, record, "progress", "Reopened: the user wrote in its pane.", "user", { entryState: "reopened" });
          } else {
            setWorkerReportState(program, record, "progress", "Reopened: a message came after its done.", "supervisor", { entryState: "reopened" });
          }
          markUnresolved(program, record.task);
          record.reportState = "progress";
          supervisorLog(`${record.task} works again`);
        }
      }
      // A worker at work that shows no sign of life: its coordinator is told once for each silence.
      if (status === "working") {
        if (tracked.status !== "working") tracked.activityAt = now;
        const activeAt = noteActivity(tracked, {
          now, paneID: record.paneID, text: panes.get(record.paneID)?.text, agent: session?.agent, session: tracked.session,
          deliveredAt: deliveredAt(program, record.uuid),
        });
        // It moves again before its coordinator could be told: it is not told of a silence that is over.
        if (tracked.stalledMessage && now - activeAt < stalledMs()) {
          if (record.parent) dropQueued(program, record.parent, tracked.stalledMessage);
          delete tracked.stalledMessage;
        }
        // An agent its provider makes wait (a rate limit) is not hung: its page says so, and its
        // coordinator is not told to steer or respawn it.
        const waitsOut = record.parent && now - activeAt >= stalledMs() ? paneRetry(record.panePid, { now }) : undefined;
        if (waitsOut && !tracked.waitsOut) supervisorLog(`${record.task} waits out a rate limit until ${new Date(waitsOut.until).toISOString()}`);
        tracked.waitsOut = Boolean(waitsOut);
        // Its silence is counted from the end of the wait, not from before it.
        if (waitsOut) tracked.activityAt = now;
        if (record.parent && now - activeAt >= stalledMs() && !waitsOut) {
          const key = `${record.task}#stalled`;
          // A supervisor that started anew has that time only to the half minute, so never later.
          const silence = { worker: record.uuid || record.paneID, since: activeAt };
          const told = notified[key]?.worker === silence.worker && activeAt <= notified[key].since;
          if (!told && await turnDriver(program, record, report) !== "user") {
            tracked.stalledMessage = enqueueMessage(program, record.parent, stalledLine(record.task, Math.max(1, Math.round((now - activeAt) / 60000)), lastStep(session?.agent, tracked.session)), wakeSummary(record.task, "stalled"), undefined, { event: { kind: "wake", thread: record.task } });
            supervisorLog(`${record.task} shows no sign of life`);
            notified[key] = silence;
            notifiedChanged = true;
          }
        }
      } else {
        delete tracked.activityAt;
        delete tracked.seen;
        if (status !== undefined && tracked.stalledMessage) {
          if (record.parent) dropQueued(program, record.parent, tracked.stalledMessage);
          delete tracked.stalledMessage;
        }
      }
      tracked.promptTicks = AT_PROMPT_STATES.has(status) ? (tracked.promptTicks || 0) + 1 : 0;
      // A question for the coordinator that stays unanswered waits on the user in the end.
      if (record.reportState === "ask-coordinator" && AT_PROMPT_STATES.has(status)
          && now > reportedAt + COORDINATOR_ANSWER_PATIENCE_MS) {
        setWorkerReportState(program, record, "blocked", "The coordinator has not answered.");
        record.reportState = "blocked";
        supervisorLog(`${record.task} waits on an answer from its coordinator`);
      }
      // A worker that waits on a permission or a choice in its pane waits on the user, who may
      // not be looking at it: its coordinator is told once, and can ask them.
      if (status !== undefined) {
        const waitsOnChoice = status === "attention";
        // In work the user drives in this pane, they see what it asks already.
        if (waitsOnChoice && !tracked.waitsOnChoice && record.parent && await turnDriver(program, record, report) === "user") {
          supervisorLog(`${record.task} waits on a choice in a turn the user drives`);
        } else if (waitsOnChoice && !tracked.waitsOnChoice && record.parent && home && answeredLatelyIn(program, record.task, now)) {
          // The user answers this thread's cards as they come: they are there, and see this one.
          supervisorLog(`${record.task} waits on a choice; the user answers its cards`);
        } else if (waitsOnChoice && !tracked.waitsOnChoice && record.parent) {
          const pane = panes.get(record.paneID);
          const choice = screenState(pane?.text) === "choice" ? screenChoiceText(pane.text) : undefined;
          tracked.waitsMessage = enqueueMessage(program, record.parent, waitsLine(record.task, record.paneID, choice, { home }), `Worker ${record.task} waits for a permission`, undefined, { event: { kind: "wake", thread: record.task } });
          supervisorLog(`${record.task} waits on a choice`);
        }
        // Answered before its coordinator could be told: it is not told of a wait that is over.
        if (!waitsOnChoice && tracked.waitsMessage) {
          if (record.parent) dropQueued(program, record.parent, tracked.waitsMessage);
          delete tracked.waitsMessage;
        }
        tracked.waitsOnChoice = waitsOnChoice;
      }
      // A worker that never began: `agents spawn` saw its process start, but it sits on something
      // the screen rules do not know (a login, a trust or hooks question, a view whose agent never
      // took the brief) and would otherwise stay "started" with nobody told. Only a thread that
      // never reported: a reopened one may rightly wait at its prompt.
      if (status === "working") {
        tracked.began = true;
        // Its thread says so no more (alive.ts).
        delete tracked.notBegunAt;
        delete tracked.notTakenAt;
      }
      const startedAt = record.reportAt * 1000;
      const still = panes.get(record.paneID);
      if (!tracked.began && !tracked.waitsOnChoice && record.parent && record.reportState === "started"
          && startedAt > 0 && now - startedAt >= notBegunMs() && (still?.stableTicks || 0) * TICK_MS >= notBegunMs() / 2
          && !(report?.history || []).some(entry => !entry.by)) {
        const episode = `${record.uuid || record.paneID}:${record.reportAt}`;
        if (notified[`${record.task}#not-begun`] !== episode) {
          const screen = oneLine(String(still?.text || "").split("\n").map(line => line.trim()).filter(Boolean).slice(-6).join(" / "), 400);
          enqueueMessage(program, record.parent, notBegunLine(record.task, record.paneID, Math.round((now - startedAt) / 60000), status, screen), wakeSummary(record.task, "not-begun"), undefined, { event: { kind: "wake", thread: record.task } });
          supervisorLog(`${record.task} has not begun its work`);
          notified[`${record.task}#not-begun`] = episode;
          notifiedChanged = true;
        }
        tracked.notBegunAt = now;
        tracked.began = true;
      }
      // A turn ends when the agent has waited at its prompt for TURN_END_TICKS ticks in a row: a
      // state that flickers to idle and back mid-turn is no stop. A state nobody can tell
      // (undefined) changes nothing.
      if (tracked.status === "working" && AT_PROMPT_STATES.has(status)) {
        if (tracked.promptTicks < TURN_END_TICKS) {
          workers.set(key, tracked);
          continue;
        }
        const reportedThisTurn = reportedAt >= tracked.workingSince - 1000;
        // A worker that ended its turn on a watch or reminder of its own waits; that wakes it.
        const waitsOnWatch = readWatches(program).some(watch => watch.target === record.uuid)
          // So does one that leads sub-workers still at work: their reports wake it.
          || programWorkers.some(child => record.uuid && child.parent === record.uuid
            && !SETTLED_REPORTS.has(child.reportState) && statusOf(child.paneID) !== "idle")
          // Or with lines on their way to its prompt, such as the watch it waited on: they go on
          // with its turn, whose end is looked at then.
          || queueNames(program, record.uuid, ".txt").length > 0;
        // After done, blocked or a question, a turn is new work only when new input started it.
        const newWork = !settled || (tracked.inputAt || 0) > reportedAt;
        // One line per stop: the same report and the same input make the same stop, however
        // often the agent stops again or the supervisor starts anew.
        const episode = `${reportedAt}:${tracked.inputAt || 0}`;
        // A round after done (a reopen: a message, the user's prompt) that its worker ended at its
        // prompt without a report brings no new result: its done stands, and the thread is done
        // again. Before, it stayed reopened with nobody to end it, and its coordinator's resolve
        // was refused until it had the worker report done once more (Peter's work computer,
        // 2026-12-14). A worker that waits on a watch, its sub-workers or a question is still at it.
        const stands = Boolean(!reportedThisTurn && !waitsOnWatch && status === "idle" && own?.state === "done" && reopenedAfterDone(report));
        if (stands) {
          setWorkerReportState(program, record, "done", "Its done stands: it ended its turn on the new input without a report.", "supervisor", { entryState: "stands" });
          record.reportState = "done";
          supervisorLog(`${record.task}: its done stands`);
        }
        // A thread in the agents' home tells through its record (a post, a report, a failure the
        // home says): a turn that ended without a report is no event for its coordinator.
        if (home) {
          // Nothing to tell.
        } else if (!reportedThisTurn && !waitsOnWatch && newWork && record.parent) {
          if (notified[record.task] !== episode) {
            const done = own?.state === "done" ? own : undefined;
            const preview = statuses.get(record.paneID)?.responsePreview;
            // Its agent died in that turn: its coordinator is told so, not that it chose to stop.
            const ended = Boolean(hostEnded(record.paneID));
            // A turn the user drove in the pane: they saw it end, and the coordinator gets a note.
            if (await turnDriver(program, record, report) === "user") {
              // The worker's answer to the user, as one line of its thread (Peter, 2026-11-27).
              enqueueThreadEvent(program, record.parent, record.task, "worker", preview);
              supervisorLog(`${record.task} answered the user; its coordinator gets a line of it`);
            } else {
              enqueueMessage(program, record.parent, wakeLine(program, record.task, "stopped", preview, undefined, { done, ended, stands }), wakeSummary(record.task, ended ? "ended" : "stopped"), undefined, { event: { kind: "wake", thread: record.task } });
              supervisorLog(`${record.task} stopped without a report`);
            }
            notified[record.task] = episode;
            notifiedChanged = true;
          } else {
            supervisorLog(`${record.task} stopped again without a report; its coordinator was told`);
          }
        }
      }
      if (status !== undefined) tracked.status = status;
      workers.set(key, tracked);
    }
    for (const [key, tracked] of workers) {
      if (programWorkers.some(record => (record.uuid || record.paneID) === key)) continue;
      workers.delete(key);
      // A question for the user stays open: the thread waits on it until they answer it in the
      // reopened thread, or close the thread.
      closeOpenQuestions(program, tracked.uuid, "its pane closed", { keepUser: true });
      // What waits to be told of it as it was (its silence, its permission) says nothing now: a
      // respawned thread's coordinator would take it for the new worker's.
      for (const id of [tracked.stalledMessage, tracked.waitsMessage]) if (id && tracked.parent) dropQueued(program, tracked.parent, id);
      // A respawned task already runs in a new pane, or is about to.
      if (programWorkers.some(record => record.task === tracked.task) || isRespawning(program, tracked.task)) continue;
      // A thread's subagent in the agents' home that went (it rested, was replaced, its thread was
      // resolved) leaves its thread as it is: the next message starts another, and a subagent that
      // ended in a turn is told by the home (tellFailures). No "closed" for its coordinator.
      if (tracked.home) continue;
      const files = taskPaths(program, tracked.task);
      const report = readJSON(files.reportJSON, { task: tracked.task, line: "Closed without a report.", outputs: [], history: [] });
      const own = lastWorkerReport(report);
      const done = own?.state === "done" ? own : undefined;
      // `agents close` marks what it closes in the report first.
      const closedOnPurpose = ["done", "closed"].includes(report.state);
      // Closed after done, with no input since: the task was finished.
      const inputAt = Math.max(tracked.inputAt || 0, deliveredAt(program, tracked.uuid));
      const unfinished = !done || inputAt > (Date.parse(done.at) || 0);
      if (!closedOnPurpose && unfinished && tracked.parent) {
        enqueueMessage(program, tracked.parent, wakeLine(program, tracked.task, "closed", report.state || "started", undefined, { done }), wakeSummary(tracked.task, "closed"), undefined, { event: { kind: "wake", thread: tracked.task } });
        supervisorLog(`${tracked.task} closed`);
      }
      if (!closedOnPurpose) {
        report.state = closedReportState(report);
        report.updatedAt = new Date().toISOString();
        report.history = [...(report.history || []), { at: report.updatedAt, state: report.state, line: "Its pane closed.", by: "supervisor" }].slice(-50);
        writeTaskReport(files, report);
        writeStatusFile(program);
      }
      // The user closed the tab of a done thread: they looked at the work, nothing is left. An
      // unfinished one stays open, stopped. (Panes gone with their tmux server never get here.)
      // A pane its coordinator closed after done rests instead (agents close).
      const closedByCoordinator = tracked.uuid && readJSON(files.meta, {}).closedPane === tracked.uuid;
      if (resolvesOnClose(report) && !unfinished && !closedByCoordinator) markResolved(program, tracked.task, undefined, { kind: "done", who: "user" });
    }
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
        notifiedChanged = true;
        supervisorLog(`quiet for ${told.length === 1 ? "two days or more" : "days"}: ${told.join(", ")}; its coordinator may resolve them`);
      }
    }
    if (notifiedChanged) writeFileAtomic(notifiedFile, `${JSON.stringify(notified, null, 2)}\n`);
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
      const mark = (state, detail) => { for (const item of sent.queued) updateMessageRecord(program, item.entry?.id, state, detail); };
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
      const taken = takenState(sent, { status: statusOf(record.paneID), hook: HOOK_STATES.has(statuses.get(record.paneID)?.status) ? statuses.get(record.paneID).status : undefined, screen: panes.get(record.paneID)?.text });
      if (taken === "taken" || taken === "unknown") {
        if (taken === "taken") mark("begun", "its agent works on it");
        // An agent nothing is known of has it, unless it stands at a question.
        if (taken === "taken" || !["attention", "question"].includes(statusOf(record.paneID))) dropGoal(program, sent.queued.map(item => item.entry?.id));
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
      let messages = [];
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
        const stale = ({ entry }) => !entry || entry.event?.kind === "start" || (entry.event?.kind === "note" && (entry.summary === "Reminder" || entry.summary === THREADS_NOW));
        for (const item of entries.filter(stale)) fs.rmSync(path.join(dir, item.name), { force: true });
        const moving = entries.filter(item => !stale(item));
        // Its agent is out of usage: what agents sent it waits in its queue until it goes on by itself.
        if (moving.length > 0 && !moving.some(({ entry }) => entry.event?.from === "user") && holdsForLimit(program, owner.task, agentOf(owner.task), now)) continue;
        if (moving.length > 0) {
          const starts = owner.task ? ({ entry }) => entry.event?.kind === "message" : ({ entry }) => startsRestedCoordinator(entry, now);
          const target = subagentFor(program, owner.task, { start: moving.some(starts) });
          if (target && target !== uuid) {
            fs.mkdirSync(path.join(queueDir, target), { recursive: true });
            // Another supervisor (one starting while this one ends) may have moved a line first.
            for (const { name } of moving) {
              try { fs.renameSync(path.join(dir, name), path.join(queueDir, target, name)); } catch (error) { if (error?.code !== "ENOENT") throw error; }
            }
            supervisorLog(`moved ${moving.length} line(s) for ${owner.task || "the coordinator"} to ${target}`);
          } else if (target) {
            // It hands over once its turn ends: what waits goes to the one after it.
            pending += moving.length;
            noteDelivery(program, uuid, record?.paneID, { queued: moving.length, waiting: "its agent hands over to another once its turn ends" }, now);
          } else if (!owner.task) {
            // Threads' notes wait for a coordinator to start for them: this supervisor waits too.
            pending += moving.filter(({ entry }) => entry.due && !entry.held).length;
          } else {
            const undelivered = path.join(program, ".queue", ".undelivered");
            fs.mkdirSync(undelivered, { recursive: true });
            for (const { name } of moving) {
              updateMessageRecord(program, readQueued(path.join(dir, name))?.id, "undelivered", "nothing runs its thread to take it");
              try { fs.renameSync(path.join(dir, name), path.join(undelivered, `${uuid}-${name}`)); } catch (error) { if (error?.code !== "ENOENT") throw error; }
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
    if (goalWaits && !lead.dead && paneRunsAgent(lead).ok && giveGoalAgain(program, lead, now)) {
      supervisorLog(`gave the goal again to the coordinator in ${lead.paneID}: no agent had begun on it`);
    }
    const offered = followOffers(program, records);
    // The agents' home (threads rework, step 2): rest, reminders, a subagent that died mid-turn.
    const homeRunning = homeTick(program, (uuid, text) => enqueueMessage(program, uuid, text, "Reminder", undefined, { event: { kind: "note", own: true } }), now, statuses,
      (uuid, text, summary, task) => enqueueMessage(program, uuid, text, summary, undefined, { event: { kind: "wake", thread: task } }));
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
