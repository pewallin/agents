// What the supervisor does with each thread's running subagent, once a tick (supervisor.ts): its
// sessions, the user's answers, work that begins, silences, choices and the end of a turn.

import { changeTaskReport } from "./briefs.js";
import { screenChoiceText, screenState } from "./delivery.js";
import { dropQueued, enqueueMessage, queueNames, turnDriver, waitsLine, wakeSummary } from "./messages.js";
import { localPaneRef, setPaneOptionIfThere } from "./panes.js";
import { AT_PROMPT_STATES, COORDINATOR_ANSWER_PATIENCE_MS, SETTLED_REPORTS } from "./processes.js";
import { notifyApp, readJSON, taskPaths } from "./program.js";
import { answerUserQuestions, closeOpenQuestions, isUserQuestion, questionsByTask } from "./questions.js";
import { paneRetry } from "./rate-limit.js";
import { liveEntries, openCard, readRecord, recordDir } from "./record.js";
import { setWorkerReportState } from "./report.js";
import { lastStep, noteActivity, stalledLine, stalledMs } from "./stalled.js";
import { deliveredAt, userAnswerAt, userInputAt } from "./user-input.js";
import type { AgentStatus } from "./supervisor-control.js";
import { supervisorLog, type SupervisorTick } from "./supervisor-tick.js";
import { doneAt, lastWorkerReport, reopenedAfterDone, type ReportEntry } from "./thread-state.js";
import { markUnresolved, recordTaskSession } from "./threads.js";
import type { PaneRecord, Question, TaskMeta, TaskReport, TrackedWorker } from "./types.js";
import { readWatches } from "./watch.js";

// Ticks (2 s each) an agent must wait at its prompt before its turn counts as ended.
export const TURN_END_TICKS = 2;

const ANSWERED_LATELY_MS = 5 * 60 * 1000;
/** Whether the user answered a card in this thread's record within the last five minutes. */
function answeredLatelyIn(program: string, task: string, now: number) {
  const since = new Date(now - ANSWERED_LATELY_MS).toISOString();
  return readRecord(recordDir(program, task)).some(entry => entry.kind === "answer" && entry.at >= since);
}

/**
 * A worker as one tick sees it. `tracked` is what the ticks before knew of it, so `tracked.status`
 * is its status before this one until the steps are through.
 */
export interface WorkerLook {
  record: PaneRecord;
  tracked: TrackedWorker;
  status: string | undefined;
  session: AgentStatus | undefined;
  report: TaskReport | undefined;
  /** Its own last report. */
  own: ReportEntry | undefined;
  /** When it last reported, or was started (ms). */
  reportedAt: number;
  /** Its last report ended its work: done or blocked. */
  settled: boolean;
}

/** Follows every worker through the tick, and lets go of those whose pane went. */
export async function followWorkers(tick: SupervisorTick) {
  // Questions for the user, read once a tick.
  const questions = tick.programWorkers.length > 0 ? questionsByTask(tick.program) : new Map<string, Question[]>();
  for (const record of tick.programWorkers) {
    const key = record.uuid || record.paneID;
    const tracked: TrackedWorker = tick.workers.get(key) || { status: undefined, workingSince: 0 };
    await followWorker(tick, record, tracked, questions.get(record.task) || []);
    tick.workers.set(key, tracked);
  }
  forgetGoneWorkers(tick);
}

async function followWorker(tick: SupervisorTick, record: PaneRecord, tracked: TrackedWorker, questions: Question[]) {
  const { program } = tick;
  const status = tick.statusOf(record.paneID);
  tracked.task = record.task;
  tracked.uuid = record.uuid;
  const session = tick.statuses.get(record.paneID);
  noteWorkerSession(program, record, tracked, session);
  restoreTitle(program, record);
  // A coordinator that took over is the parent from now on.
  tracked.parent = record.parent;
  const worker = lookAt(program, record, tracked, status, session);
  const answered = await takeUserAnswers(tick, worker, questions);
  if (status === "working" && tracked.status !== "working") await beginWork(tick, worker, answered);
  await watchSilence(tick, worker);
  tracked.promptTicks = AT_PROMPT_STATES.has(status) ? (tracked.promptTicks || 0) + 1 : 0;
  stopWaitingForCoordinator(tick, worker);
  if (status !== undefined) await watchChoice(tick, worker);
  // It works: its thread no longer says that it has not begun on a message (alive.ts).
  if (status === "working") delete tracked.notTakenAt;
  // A turn ends when the agent has waited at its prompt for TURN_END_TICKS ticks in a row: a
  // state that flickers to idle and back mid-turn is no stop. A state nobody can tell
  // (undefined) changes nothing.
  if (tracked.status === "working" && AT_PROMPT_STATES.has(status)) {
    if (tracked.promptTicks < TURN_END_TICKS) return;
    endTurn(tick, worker);
  }
  if (status !== undefined) tracked.status = status;
}

/** Every session the worker runs, as its hooks name it: its first, a /clear, a resumed copy. */
function noteWorkerSession(program: string, record: PaneRecord, tracked: TrackedWorker, session: AgentStatus | undefined) {
  if (!session?.sessionId || !session.agent || session.sessionId === tracked.session) return;
  recordTaskSession(program, record.task, { agent: session.agent, session: session.sessionId, uuid: record.uuid });
  tracked.session = session.sessionId;
}

/** A pane a tmux restore brought back without its thread's title gets it again. */
function restoreTitle(program: string, record: PaneRecord) {
  if (record.title) return;
  const title = readJSON<TaskMeta>(taskPaths(program, record.task).meta, {}).title;
  if (!title) return;
  if (setPaneOptionIfThere(localPaneRef(record.paneID), "@agents_title", title)) notifyApp(record.sessionName);
}

function lookAt(program: string, record: PaneRecord, tracked: TrackedWorker, status: string | undefined, session: AgentStatus | undefined): WorkerLook {
  const report = readJSON<TaskReport | undefined>(taskPaths(program, record.task).reportJSON, undefined);
  const own = lastWorkerReport(report);
  // When the worker last reported, or was started. report.json keeps it where a tmux restore
  // drops the pane's @agents_report_at.
  // A done that stands again after a round counts from then: the input of that round is spent.
  const reportedAt = Math.max(Date.parse(own?.at || "") || 0, record.reportAt * 1000, own?.state === "done" ? doneAt(report) : 0);
  const settled = SETTLED_REPORTS.has(own?.state);
  return { record, tracked, status, session, report, own, reportedAt, settled };
}

/**
 * The user's prompt answers their open questions: each leaves their list, and the worker's row says
 * progress again (by "user") once none is open. No report is needed for it. Whether one was answered.
 */
async function takeUserAnswers({ program }: SupervisorTick, { record, status }: WorkerLook, questions: Question[]) {
  if (!questions.some(question => question.state === "open" && isUserQuestion(question))) return false;
  const answered = answerUserQuestions(program, record, await userAnswerAt(record, status));
  if (answered.length === 0) return false;
  markUnresolved(program, record.task);
  supervisorLog(`${record.task}: the user answered ${answered.length === 1 ? "its question" : `${answered.length} questions`}`);
  return true;
}

/** Its turn begins: what set it going, and whether that reopens a thread that was done or blocked. */
async function beginWork({ program, now }: SupervisorTick, { record, tracked, report, own, reportedAt, settled }: WorkerLook, answered: boolean) {
  tracked.workingSince = now;
  // What set this turn going: a line typed in for the worker, or the user's own input.
  const userAt = await userInputAt(record);
  const lineAt = deliveredAt(program, record.uuid);
  tracked.inputAt = Math.max(lineAt, userAt);
  // An answered question, or new work after done or blocked: the worker works again, and its
  // row stops showing the state it left. Without input since that report it is the same work
  // running on (a turn that went on after its report, an agent restarted with its pane).
  if (!answered && settled && SETTLED_REPORTS.has(record.reportState) && tracked.inputAt > reportedAt) {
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
    markUnresolved(program, record.task, userAt > reportedAt && userAt >= lineAt ? "user" : "supervisor");
    record.reportState = "progress";
    supervisorLog(`${record.task} works again`);
  }
}

/** A worker at work that shows no sign of life: its coordinator is told once for each silence. */
async function watchSilence(tick: SupervisorTick, { record, tracked, status, session, report }: WorkerLook) {
  const { program, now, panes, notified } = tick;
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
        tick.notifiedChanged = true;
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
}

/** A question for the coordinator that stays unanswered waits on the user in the end. */
function stopWaitingForCoordinator({ program, now }: SupervisorTick, { record, status, reportedAt }: WorkerLook) {
  if (record.reportState === "ask-coordinator" && AT_PROMPT_STATES.has(status)
      && now > reportedAt + COORDINATOR_ANSWER_PATIENCE_MS) {
    setWorkerReportState(program, record, "blocked", "The coordinator has not answered.");
    record.reportState = "blocked";
    supervisorLog(`${record.task} waits on an answer from its coordinator`);
  }
}

/** Whether it asked the user with its own question tool, and waits for the answer. */
function asksWithItsTool(program: string, task: string | undefined) {
  const card = task ? openCard(liveEntries(readRecord(recordDir(program, task)))) : undefined;
  return card?.ask === "question" && card.native === true;
}

/**
 * A worker that waits on a permission or a choice in its pane waits on the user, who may not be
 * looking at it: its coordinator is told once, and can ask them.
 */
async function watchChoice({ program, now, panes }: SupervisorTick, { record, tracked, status, report }: WorkerLook) {
  const waitsOnChoice = status === "attention";
  // In work the user drives in this pane, they see what it asks already.
  if (waitsOnChoice && !tracked.waitsOnChoice && record.parent && await turnDriver(program, record, report) === "user") {
    supervisorLog(`${record.task} waits on a choice in a turn the user drives`);
  } else if (waitsOnChoice && !tracked.waitsOnChoice && record.parent && answeredLatelyIn(program, record.task, now)) {
    // The user answers this thread's cards as they come: they are there, and see this one.
    supervisorLog(`${record.task} waits on a choice; the user answers its cards`);
  } else if (waitsOnChoice && !tracked.waitsOnChoice && record.parent && asksWithItsTool(program, record.task)) {
    // Its coordinator has the question as a note, as of one asked with `agents ask --user`.
    supervisorLog(`${record.task} waits on the user's answer`);
  } else if (waitsOnChoice && !tracked.waitsOnChoice && record.parent) {
    const pane = panes.get(record.paneID);
    const choice = screenState(pane?.text) === "choice" ? screenChoiceText(pane!.text) : undefined;
    tracked.waitsMessage = enqueueMessage(program, record.parent, waitsLine(record.task, choice), `Worker ${record.task} waits for a permission`, undefined, { event: { kind: "wake", thread: record.task } });
    supervisorLog(`${record.task} waits on a choice`);
  }
  // Answered before its coordinator could be told: it is not told of a wait that is over.
  if (!waitsOnChoice && tracked.waitsMessage) {
    if (record.parent) dropQueued(program, record.parent, tracked.waitsMessage);
    delete tracked.waitsMessage;
  }
  tracked.waitsOnChoice = waitsOnChoice;
}

/** Whether a turn of the thread's began after `at`, and none runs now. */
function turnRanSince(program: string, task: string, at: string) {
  const turns = readRecord(recordDir(program, task)).filter(entry => entry.kind === "turn");
  return turns.at(-1)?.phase === "end" && turns.some(turn => turn.phase === "start" && turn.at > at);
}

/** Its turn ended: a round after its done that brought no new report leaves the done standing. */
function endTurn({ program, programWorkers, statusOf }: SupervisorTick, { record, tracked, status, report, own, reportedAt }: WorkerLook) {
  const reportedThisTurn = reportedAt >= tracked.workingSince! - 1000;
  // A worker that ended its turn on a watch or reminder of its own waits; that wakes it.
  const waitsOnWatch = readWatches(program).some(watch => watch.target === record.uuid)
    // So does one that leads sub-workers still at work: their reports wake it.
    || programWorkers.some(child => record.uuid && child.parent === record.uuid
      && !SETTLED_REPORTS.has(child.reportState) && statusOf(child.paneID) !== "idle")
    // Or with lines on their way to its prompt, such as the watch it waited on: they go on
    // with its turn, whose end is looked at then.
    || queueNames(program, record.uuid, ".txt").length > 0;
  // A round after done (a reopen: a message, the user's prompt) that its worker ended at its
  // prompt without a report brings no new result: its done stands, and the thread is done
  // again. Before, it stayed reopened with nobody to end it, and its coordinator's resolve
  // was refused until it had the worker report done once more. A worker that waits on a watch,
  // its sub-workers or a question is still at it.
  const stands = Boolean(!reportedThisTurn && !waitsOnWatch && status === "idle" && own?.state === "done" && reopenedAfterDone(report));
  if (stands) {
    setWorkerReportState(program, record, "done", "Its done stands: it ended its turn on the new input without a report.", "supervisor", { entryState: "stands" });
    record.reportState = "done";
    supervisorLog(`${record.task}: its done stands`);
  }
  // Its coordinator was told to hold that done until it heard more (stillWaitsLine): this is what it
  // hears, or it would wait for a report that never comes. The words go in right after the turn that
  // reported, often between two ticks, so the thread's record says whether a turn has run since.
  if (report?.held && own?.state === "done" && status === "idle" && !waitsOnWatch && record.parent && turnRanSince(program, record.task, String(own.at))) {
    changeTaskReport(taskPaths(program, record.task), now => now && { ...now, held: undefined });
    enqueueMessage(program, record.parent, `Worker ${record.task} is done: it took the words that still waited for it and ended its turn without another report. Its last post says what it made of them.`, wakeSummary(record.task, "done"), undefined, { event: { kind: "wake", thread: record.task } });
  }
  // A turn that ended without a report is no event for its coordinator: a thread tells
  // through its record (a post, a report, a failure the home says).
}

/** Workers whose pane went since the last tick. */
function forgetGoneWorkers({ program, programWorkers, workers }: SupervisorTick) {
  for (const [key, tracked] of workers) {
    if (programWorkers.some(record => (record.uuid || record.paneID) === key)) continue;
    workers.delete(key);
    // A question for the user stays open: the thread waits on it until they answer it in the
    // reopened thread, or close the thread.
    closeOpenQuestions(program, tracked.uuid!, "its pane closed", { keepUser: true });
    // What waits to be told of it as it was (its silence, its permission) says nothing now: a
    // respawned thread's coordinator would take it for the new worker's.
    for (const id of [tracked.stalledMessage, tracked.waitsMessage]) if (id && tracked.parent) dropQueued(program, tracked.parent, id);
    // Its thread stays as it is: the next message starts another subagent, and one that ended in
    // a turn is told by the home (homeTick). No "closed" for its coordinator.
  }
}
