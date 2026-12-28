import { appendEntry, readRecord, readRuns, recordDir } from "./record.js";
import { runnerState } from "./runner-threads.js";
import { workUnderWay } from "../record-work.js";
// agents report, status, wait and close.

import path from "node:path";
import { requestID } from "./app-socket.js";
import { postText } from "./post.js";
import { sharedCLIPath, changeTaskReport, taskRows, writeStatusFile } from "./briefs.js";
import { deliveryState } from "./delivery.js";
import { shellQuote } from "./launch.js";
import { coordinatorReminder, enqueueMessage, memoryBytes, stillWaitsLine, wakeLine, wakeSummary, whenText } from "./messages.js";
import { fail } from "./output.js";
import { localPaneRef, setPaneOptionIfThere } from "./panes.js";
import { sleep } from "./placement.js";
import { PARENT_WAKING_STATES, oneLine } from "./processes.js";
import { coordinationPaneRecords, notifyApp, ownCoordinationRecord, readJSON, taskPaths } from "./program.js";
import { closeOpenQuestions, questionView, questionsOf, recordQuestion, recordUserQuestion } from "./questions.js";
import { isWorkerRecord } from "./spawn-support.js";
import { deliveredAt, userInputAt } from "./user-input.js";
import { quietMinutes } from "./stalled.js";
import { deadState, trackedWorker } from "./alive.js";
import { agentStatuses, ensureSupervisor, readFileOr, reportStateFromParams, writeOwnReport } from "./supervisor-control.js";
import { doneAt as lastDoneAt, lastWorkerReport, reopenedAfterDone, reportStateOf } from "./thread-state.js";
import { markResolved, reopenedThread, resolvesOnClose, restingThreadsLine, settledThreadsLine } from "./threads.js";
import type { CommandOf, PaneRecord, TaskMeta, TaskReport, TaskRow } from "./types.js";

export async function runAgentReport(command: CommandOf<"agent-report">) {
  const params = command.params;
  // The report's line is one short line; a longer text is never cut away: the whole of it is the
  // report's details, and the line says where it goes on (a worker's question to its coordinator
  // reached it cut at 300 characters, with no way to read the rest, Peter's work Mac, 2026-12-10).
  const whole = postText(command.text);
  const line = oneLine(whole);
  if (!line) fail(64, "usage", "agents report requires a one-line status.");
  const cut = oneLine(whole, Number.MAX_SAFE_INTEGER) !== line;
  const state = reportStateFromParams(params);
  const record = ownCoordinationRecord(params, "agents report");
  if (!record.task || !record.program) {
    fail(2, "notAWorker", `Pane ${record.paneID} has no task. Only workers started with 'agents spawn' report.`);
  }
  await requireReopenAfterDone(record, state);
  let details;
  if (params["details-file"]) {
    details = readFileOr(path.resolve(params["details-file"]), undefined);
    if (details === undefined) fail(2, "fileUnavailable", `Could not read ${params["details-file"]}.`);
  } else if (params.details) {
    details = String(params.details);
  }
  if (cut) details = details ? `${whole}\n\n${details}` : whole;
  const { files, rendered } = writeOwnReport(record, state, line, { outputs: ([] as string[]).concat(params.output || []), details });
  // The thread's record keeps each report as an entry, for the coordinator (threads rework, M2).
  const outputs = ([] as string[]).concat(params.output || []).map(String);
  appendEntry(recordDir(record.program, record.task), { kind: "report", text: details ? `${line}\n\n${details}` : line, ...(outputs.length ? { outputs } : {}), ...(state === "done" || state === "blocked" ? { state } : {}) });
  // A finished task has no questions left to answer: a late answer comes as a late reply.
  // The user's own questions stay: done may well wait on their choice.
  if (state === "done") closeOpenQuestions(record.program, record.uuid, "the worker reported done", { keepUser: true });
  // `--ask user`, from before `agents ask --user`: the same question for the user.
  let questionId = state === "ask-user" ? recordUserQuestion(record.program, record, line, whole) : undefined;
  if (questionId) ensureSupervisor(record.program);

  let queuedFor;
  if (PARENT_WAKING_STATES.has(state) && record.parent) {
    // A done or a blocker is said to the coordinator, which takes over what it hands on: it wakes
    // it, also in a turn the user's own message began. Such a done once went as a note that waited
    // two minutes, ten for a rested coordinator, and the handover lay unread while the user asked
    // the coordinator whether it had heard (Peter's work Mac, 2026-12-10).
    if (state === "ask-coordinator") {
      questionId = recordQuestion(record.program, record, whole, false);
      queuedFor = "parent";
    } else {
      const waits = state === "done" ? stillWaitsLine(record.program, record.uuid) : undefined;
      if (waits) changeTaskReport(files, now => now && { ...now, held: true });
      const others = state === "done" ? [waits, restingThreadsLine(record.program, record.task), settledThreadsLine(record.program, record.task)].filter(Boolean) : [];
      const wake = wakeLine(record.program, record.task, state, line, record.parent, { cut });
      enqueueMessage(record.program, record.parent, [wake, ...others].join("\n\n"), wakeSummary(record.task, state), undefined, { ...(others.length ? { lines: true } : {}), event: { kind: "wake", thread: record.task } });
      queuedFor = "parent";
    }
    ensureSupervisor(record.program);
  }
  // Sub-workers left open after done keep costing; the worker that led them closes them.
  const openSubWorkers = state === "done" && record.uuid
    ? coordinationPaneRecords().filter(candidate => candidate.parent === record.uuid && candidate.task).map(candidate => candidate.task)
    : [];
  const next = openSubWorkers.length
    ? `Your sub-workers ${openSubWorkers.join(", ")} are still open. Once their work is in, close them with ${shellQuote(sharedCLIPath())} close ${openSubWorkers.join(" ")}.`
    : undefined;
  return { id: requestID("cli"), ok: true, result: { task: record.task, state, line, report: files.report, summary: rendered === files.summary ? rendered : undefined, queuedFor, questionId, next } };
}

// A report after the worker's own done needs a reopen: work after done is visible. New input since
// the done (a line typed in for it, the user's prompt) reopens it here, when the supervisor has not
// yet. Without any, a done again is taken as it is: the same result, with what the worker adds to
// it (a PR's body updated, CI green). A worker refused for that kept its update to itself, and
// later left a reopened thread without the done its coordinator then could not resolve it without
// (Peter's work computer, 2026-12-14). Any other report is refused (doneAlready).
export async function requireReopenAfterDone(record: PaneRecord, state: string) {
  const files = taskPaths(record.program, record.task);
  const report = readJSON<TaskReport | undefined>(files.reportJSON, undefined);
  const own = lastWorkerReport(report);
  if (own?.state !== "done" || reopenedAfterDone(report)) return;
  const doneAt = lastDoneAt(report);
  const userAt = await userInputAt(record);
  const lineAt = deliveredAt(record.program, record.uuid);
  if (userAt > doneAt && userAt >= lineAt) {
    recordReopen(record.program, record.task, "user", "Reopened: the user wrote in its pane.");
    return;
  }
  if (lineAt > doneAt) {
    recordReopen(record.program, record.task, "supervisor", "Reopened: a message came after its done.");
    return;
  }
  if (state === "done") return;
  const cli = shellQuote(sharedCLIPath());
  fail(2, "doneAlready", `You reported ${record.task} done at ${whenText(doneAt)}, and nothing has come in since. To add to that result, report done again. To work on it again, say why first with ${cli} reopen ${record.task} "<why>", then report as usual.`, { task: record.task, doneAt: own.at });
}

// A worker's status in a word, from what its agent does now and what it last reported: working
// while its agent is busy, "needs you" while it waits on the user (a question for them, a
// blocker, or a permission or choice in its pane), idle otherwise, finished or not.
export const BUSY_AGENT_STATES = new Set(["working", "compacting", "stalled", "pending"]);
export const NEEDS_YOU_REPORTS = new Set(["ask-user", "blocked"]);

export function workerStatus(agent: string | undefined, reportState: string | undefined) {
  if (agent === "closed") return "closed";
  if (BUSY_AGENT_STATES.has(agent as string)) return "working";
  if (agent === "attention" || agent === "question" || NEEDS_YOU_REPORTS.has(reportState as string)) return "needs you";
  return "idle";
}

// Whether a worker has nothing under way that could have died: it waits on the user, or it is
// idle after its done.
function restsOrWaits(agent: string | undefined, reportState: string | undefined) {
  const status = workerStatus(agent || "unknown", reportState);
  return status === "needs you" || (status !== "working" && reportState === "done");
}

// The state a task's report keeps when its pane closes: done when the worker's own last report
// was done, closed otherwise.
export function closedReportState(report: TaskReport | undefined) {
  return lastWorkerReport(report)?.state === "done" ? "done" : "closed";
}

/** Marks the report of a thread whose pane closes, unless it was done: `line` says why. */
export function closeReport(program: string, task: string, line: string) {
  changeTaskReport(taskPaths(program, task), (report = { task, line: "Closed without a report.", outputs: [], history: [] }) => {
    if (report.state === "done") return undefined;
    const at = new Date().toISOString();
    const state = closedReportState(report);
    return { ...report, state, updatedAt: at, history: [...(report.history || []), { at, state, line, by: "coordinator" }].slice(-50) };
  });
}

// Changes what a live worker's report says it is (report.json, report.md, STATUS.md and the pane
// option the app shows) without waking anyone.
// `entryState`: the history entry's own state where it says more than the report's ("reopened");
// `history: false` adds none (a reopen already says why).
export function setWorkerReportState(program: string, record: PaneRecord, state: string, note: string | undefined, by = "supervisor", { entryState = state, history = true } = {}) {
  const written = changeTaskReport(taskPaths(program, record.task), (report) => {
    const at = new Date().toISOString();
    return report && { ...report, state, updatedAt: at, ...(history ? { history: [...(report.history || []), { at, state: entryState, line: note, by }].slice(-50) } : {}) };
  });
  if (written) writeStatusFile(program);
  // The report has it either way: its pane may have closed a moment ago.
  if (setPaneOptionIfThere(localPaneRef(record.paneID), "@agents_report_state", state)) notifyApp(record.sessionName);
}

// Work after done is a visible reopen: an entry in the report's history ({ state: "reopened",
// by, line }) that keeps the done before it as an earlier round. `by` is who reopened it (user,
// coordinator, worker); `line` why. Nothing else changes: the worker's next turn or report does.
export function recordReopen(program: string, task: string, by: string, line: string) {
  let reopened: TaskReport | undefined;
  changeTaskReport(taskPaths(program, task), (report) => {
    const at = new Date().toISOString();
    // Reopened is work under way again: the report says so, as the supervisor's reopen does.
    reopened = report && { ...report, state: report.state === "done" ? "progress" : report.state, updatedAt: at,
      history: [...(report.history || []), { at, state: "reopened", line: oneLine(line, 300), by }].slice(-50) };
    return reopened;
  });
  if (reopened) writeStatusFile(program);
  return reopened;
}

/** Which of a program's threads a listing has: by their pane while they run, else by their folder. */
interface RowFilter { live: (record: PaneRecord) => boolean; closed: (row: TaskRow) => boolean }

/** What a row says that the report does not: what its agent does now, and what waits for it. */
interface LiveRow {
  queued?: number;
  riding?: number;
  waiting?: string;
  waitingSince?: string;
  deliveredAt?: string;
  title?: string;
  under?: string;
  subWorkers?: { total: number; working: number };
  subagent?: string;
  agent?: string;
  contextUsed?: number;
  dead?: string;
  quietMinutes?: number;
  reportState?: string;
  question?: ReturnType<typeof questionView>;
  openQuestions?: number;
  resolved?: string;
  reopened?: { at: string; who: string };
}

/** Its reopen, while nothing its worker reported came after it. */
function openedAgain(program: string, task: string, meta: TaskMeta, report: TaskReport | undefined) {
  const reopened = meta.resolved ? undefined : reopenedThread(program, task);
  return reopened && reopened.at >= (lastWorkerReport(report)?.at ?? "") ? reopened : undefined;
}

export function statusRows(records: PaneRecord[], program: string, filter: RowFilter) {
  const live = records.filter(record => record.program === program && record.task);
  const statuses = agentStatuses(live.map(record => record.paneID));
  const rows: Array<ReturnType<typeof statusRow>> = [];
  const seen = new Set();
  for (const record of live.filter(filter.live)) {
    seen.add(record.task);
    const meta = readJSON<TaskMeta>(taskPaths(program, record.task).meta, {});
    const under = meta.parentTask;
    const report = readJSON<TaskReport | undefined>(taskPaths(program, record.task).reportJSON, undefined);
    const questions = questionsOf(program, record.uuid);
    const subs = live.filter(candidate => record.uuid && candidate.parent === record.uuid);
    rows.push(statusRow(record.task, program, report, {
      title: meta.title,
      reopened: openedAgain(program, record.task, meta, report),
      under,
      subWorkers: subs.length
        ? { total: subs.length, working: subs.filter(candidate => (statuses.get(candidate.paneID)?.status || "unknown") === "working").length }
        : undefined,
      // Its subagent is its thread, not a pane the user has: no pane id for a coordinator to copy
      // into what the user reads ("(%61)"), and no null a coordinator reads as "its pane is gone"
      // (it respawned a working thread over that): it says the subagent runs.
      subagent: "running",
      agent: statuses.get(record.paneID)?.status || "unknown",
      contextUsed: statuses.get(record.paneID)?.contextUsed,
      dead: meta.resolved || restsOrWaits(statuses.get(record.paneID)?.status, record.reportState)
        ? undefined
        : deadState({ record, tracked: trackedWorker(program, record.uuid) })?.text,
      quietMinutes: statuses.get(record.paneID)?.status === "working" ? quietMinutes(program, record.uuid) : undefined,
      reportState: record.reportState,
      question: questionView(questions[questions.length - 1]),
      openQuestions: questions.filter(question => question.state === "open").length || undefined,
      ...deliveryState(program, record.uuid),
    }));
  }
  for (const row of taskRows(program)) {
    if (seen.has(row.task) || !filter.closed(row)) continue;
    // Without a running agent a thread is closed only when it is resolved: one whose subagent
    // rests (or a thread from before the threads rework, whose pane is gone) is still open.
    // One that runs on another computer of the user's: as its record says, and where that stands.
    const on = row.meta.resolved ? undefined : runnerState(program, row.task);
    const works = on && workUnderWay(readRecord(recordDir(program, row.task)), readRuns(recordDir(program, row.task)), Date.now(), !on.connected).working;
    rows.push(statusRow(row.task, program, row.report, { agent: row.meta.resolved ? "closed" : on ? (works ? "working" : "idle") : "resting", subagent: row.meta.resolved ? undefined : on ? `on ${on.name}${on.connected ? "" : ", not connected"}` : "resting", under: row.meta.parentTask, title: row.meta.title, resolved: row.meta.resolved, reopened: openedAgain(program, row.task, row.meta, row.report) }));
  }
  return rows;
}

// Rows leave out paths: every report is at <program>/tasks/<task>/report.md.
export function statusRow(task: string, program: string, report: TaskReport | undefined, live: LiveRow) {
  return {
    // The thread's title in the user's words, where the coordinator gave one; `about` otherwise.
    // First in its row: what a coordinator names the thread by to the user. Its task came first,
    // and a Kiro coordinator wrote "kartlagg-suppliers-i-vendor-api" to the user (2026-12-19).
    title: live.title,
    // The thread's id, for commands (agents send --to <task>); never its name to the user.
    task,
    // working, needs you, idle or closed: what the user sees on the worker's row.
    status: workerStatus(live.agent, live.reportState || report?.state),
    // False for a thread its coordinator has not named yet: it names it with agents title.
    titled: Boolean(live.title),
    about: briefSummary(program, task),
    // When a closed task was resolved: nothing is left for anyone.
    resolved: live.resolved,
    // Opened again after it was resolved, by whom (the user in the app, a message), and not reported on since.
    reopened: live.reopened,
    // The worker that started this sub-worker, and a worker's own sub-workers.
    under: live.under,
    subWorkers: live.subWorkers,
    // A thread in the agents' home: "running" (its subagent is there) or "resting" (the next
    // message to it starts one). Never a reason to respawn it.
    subagent: live.subagent,
    agent: live.agent,
    // Percent of its context window in use, where its harness reports it.
    contextUsed: live.contextUsed,
    // Minutes a working worker has shown no sign of life: no output, no step, no report.
    quietMinutes: live.quietMinutes,
    // Why its session is dead: its agent ended, or gives no sign of life, or never began.
    dead: live.dead,
    state: reportStateOf(report?.state, report) || "started",
    line: report?.line || "",
    outputs: report?.outputs?.length ? report.outputs : undefined,
    updatedAt: report?.updatedAt,
    // Lines sent to it that have not reached its prompt yet, and why.
    queued: live.queued,
    riding: live.riding,
    // Its latest question for its coordinator: open, answered (and how) or closed.
    question: live.question,
    openQuestions: live.openQuestions,
    waiting: live.waiting,
    waitingSince: live.waitingSince,
    lastDeliveredAt: live.deliveredAt,
  };
}

// The first line of a task's brief: enough for a coordinator to see which worker fits a follow-up.
// A line that is a worker's prompt rather than what the task is about ("ROLE: worker. You were
// started by a coordinator…"): a brief that holds one says nothing by it.
export function isRoleLine(line: string | undefined) {
  return /^(\[agents\]\s*)?ROLE:/i.test(String(line || "").trim());
}

export function briefSummary(program: string, task: string) {
  const text = readFileOr(taskPaths(program, task).brief, "");
  const body = text.split(/^## Brief\s*$/m)[1] || "";
  const first = body.split("\n").map(line => line.trim().replace(/^[-*#>\s]+/, "")).find(line => line && !line.startsWith("## ") && !isRoleLine(line));
  return first ? oneLine(first, 140) : undefined;
}

export async function runAgentStatus(command: CommandOf<"agent-status">) {
  const params = command.params;
  const own = ownCoordinationRecord(params, "agents status");
  const records = coordinationPaneRecords();
  const program = params.program || own.program;
  if (!program) {
    return { id: requestID("cli"), ok: true, result: { program: null, tasks: [] } };
  }
  // A project's coordinator has every thread of its project: it starts a new run (a new pane, a
  // new identity) whenever its session goes cold, and threads its earlier runs started, or a
  // coordinator before the threads rework, are its threads all the same.
  // Where the threads stand in a few lines, grouped as the user sees them (Peter, 2026-12-18): what
  // a coordinator reads before it tells the user how things stand, instead of its memory of them.
  if (params.overview) {
    const { threadsDigest } = await import("./threads.js");
    return { id: requestID("cli"), ok: true, result: { program, overview: threadsDigest(program) ?? "No thread is open, and you have no open question to the user." } };
  }
  const filter: RowFilter = params.all || own.role === "coordinator"
    ? { live: (record: PaneRecord) => record.role !== "coordinator", closed: () => true }
    : {
      live: (record: PaneRecord) => Boolean(own.uuid) && record.parent === own.uuid,
      closed: row => Boolean(own.uuid) && row.meta.parentUUID === own.uuid,
    };
  return {
    id: requestID("cli"),
    ok: true,
    result: {
      reminder: own.role === "coordinator" ? coordinatorReminder(program) : undefined,
      program,
      // MEMORY.md's size: a coordinator keeps it under 8 KB (MEMORY_CAP_BYTES).
      memoryBytes: memoryBytes(program),
      reports: "tasks/<task>/report.md",
      names: "Name a thread to the user by its title; its task is only the id for commands.",
      tasks: statusRows(records, program, filter),
    },
  };
}

export async function runAgentWait(command: CommandOf<"agent-wait">) {
  const params = command.params;
  const until = params.until || "all";
  if (!["all", "any"].includes(until)) fail(64, "usage", "agents wait --until must be 'all' or 'any'.");
  const timeoutSeconds = Number(params.timeout || 1800);
  const own = ownCoordinationRecord(params, "agents wait");
  const program = params.program || own.program;
  if (!program) fail(2, "noProgram", "This pane has no workers to wait for.");
  const wanted = command.tasks.length > 0 ? new Set(command.tasks) : undefined;
  const settled = new Map();
  const startedAt = Date.now();
  for (;;) {
    const records = coordinationPaneRecords();
    const filter: RowFilter = {
      live: (record: PaneRecord) => wanted ? wanted.has(record.task) : own.role === "coordinator" ? record.role !== "coordinator" : Boolean(own.uuid) && record.parent === own.uuid,
      closed: row => wanted ? wanted.has(row.task) : own.role === "coordinator" || (Boolean(own.uuid) && row.meta.parentUUID === own.uuid),
    };
    const rows = statusRows(records, program, filter);
    if (wanted) {
      const missing = [...wanted].filter(task => !rows.some(row => row.task === task));
      if (missing.length > 0) fail(2, "taskUnavailable", `Unknown task: ${missing.join(", ")}.`);
    }
    // A worker has settled when it reported an end state or its agent sat idle for two polls in a row.
    const done = rows.filter(row => {
      const quiet = row.agent !== "working" && row.agent !== "unknown";
      const count = quiet ? (settled.get(row.task) || 0) + 1 : 0;
      settled.set(row.task, count);
      return row.agent === "closed" || ["done", "blocked", "ask-coordinator", "ask-user"].includes(row.state) || count >= 2;
    });
    const finished = until === "any" ? done.length > 0 : done.length === rows.length;
    if (rows.length === 0 || finished) {
      return { id: requestID("cli"), ok: true, result: { program, tasks: rows } };
    }
    if (Date.now() - startedAt > timeoutSeconds * 1000) {
      return { id: requestID("cli"), ok: false, error: { code: "timedOut", message: `Workers still running after ${timeoutSeconds}s.` }, result: { program, tasks: rows } };
    }
    await sleep(3000);
  }
}

// Who closes or resolves a thread, for its outcome: the coordinator or a worker that runs the
// command, else (the app, by --program) the user.
export function closerOf(own: Partial<Pick<PaneRecord, "role" | "task">> | undefined) {
  if (!own) return "user";
  if (own.role === "coordinator") return "coordinator";
  return own.task ? "worker" : "user";
}

// Closes worker panes the coordinator is finished with. Briefs and reports stay in the program
// directory, so `agents status --all` still lists the tasks and `agents respawn` can bring one back.
export async function runAgentClose(command: CommandOf<"agent-close">) {
  const params = command.params;
  const own = ownCoordinationRecord(params, "agents close");
  const program = params.program || own.program;
  if (!program) fail(2, "noProgram", "This pane has no workers.");
  const records = coordinationPaneRecords().filter(record => record.program === program && isWorkerRecord(record));
  let targets: PaneRecord[];
  if (command.tasks.length > 0) {
    const missing = command.tasks.filter(task => !records.some(record => record.task === task));
    if (missing.length > 0) fail(2, "taskUnavailable", `No live worker has task: ${missing.join(", ")}.`);
    targets = records.filter(record => command.tasks.includes(record.task));
  } else {
    targets = records.filter(record => record.parent === own.uuid && record.reportState === "done");
  }
  // A worker's sub-workers are part of its task: they close with it.
  const subWorkers = records.filter(record => record.parent && !targets.includes(record)
    && targets.some(target => target.uuid && target.uuid === record.parent));
  targets = [...targets, ...subWorkers];
  const resolved: string[] = [];
  const resting: string[] = [];
  const closer = closerOf(own);
  for (const record of targets) {
    const report = readJSON<TaskReport>(taskPaths(program, record.task).reportJSON, {});
    // A done thread its coordinator closes rests: it stays ready for review in Threads, and a
    // message wakes it; only the user resolves it (closing its tab, or agents resolve). One closed
    // by anyone else is resolved; an unfinished one stays open, stopped, to reopen later.
    if (resolvesOnClose(report) && closer === "coordinator") {
      resting.push(record.task);
    } else if (resolvesOnClose(report)) resolved.push(record.task);
    closeReport(program, record.task, "Closed by the coordinator.");
    // A question for the user stays: the thread still waits on it.
    closeOpenQuestions(program, record.uuid, "its pane was closed", { keepUser: true });
    // Its subagent rests once the turn it is in ends, so its last words reach
    // its page and its record says it ended (a kill-pane left it "failed: window closed").
    const { restAfterTurn } = await import("./home.js");
    restAfterTurn(program, record.task, "its coordinator closed it");
    if (resolved.includes(record.task)) markResolved(program, record.task, undefined, { kind: "done", who: closer });
  }
  if (targets.length > 0) {
    writeStatusFile(program);
    notifyApp(own.sessionName);
  }
  const stopped = targets.map(record => record.task).filter(task => !resolved.includes(task) && !resting.includes(task));
  return { id: requestID("cli"), ok: true, result: { closed: targets.map(record => record.task), resolved: resolved.length ? resolved : undefined, readyForReview: resting.length ? resting : undefined, stopped: stopped.length ? stopped : undefined, ...(subWorkers.length ? { withSubWorkers: subWorkers.map(record => record.task) } : {}) } };
}
