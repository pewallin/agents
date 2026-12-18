// @ts-nocheck
import { appendEntry, failure as recordFailure, latestTurnAgent, liveEntries, openCard, readRecord, readRuns, plainLine, readSteps, recordDir, recordState, rowLine } from "./record.js";
import { stateOf } from "./record-watch.js";
// Threads: each task of a program as the user follows it, from its brief until it is resolved.
//
// A thread is its task directory (<program>/tasks/<task>/), never a pane: tmux numbers panes anew
// after a restart, and a closed tab takes the pane away while the work goes on. Each thread keeps
// every agent session that worked on it in sessions.jsonl, one line per session, and a program
// keeps its coordinators' sessions in coordinators.jsonl. Lines are only appended, so the
// supervisor, `agents report`, `agent promote` and the repair pass write without a lock. Of a
// thread only `title` and `resolved` are stored (task.json); its state is derived.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { taskRows } from "./briefs.js";
import { deliveryState, paneContent, permissionSummary } from "./delivery.js";
import { readQueued } from "./messages.js";
import { deadState, trackedWorker } from "./alive.js";
import { isRespawning } from "./promote.js";
import { oneLine } from "./processes.js";
import { readWatches } from "./watch.js";
import { acpHostMetadataPath, acpHostPlanPath, acpHostRuntimeTempDir } from "../acp-host-paths.js";
import { readPlanFile, threadStepsPath } from "../acp-plan.js";
import { programDirectories } from "./coordinator.js";
import { agentNameFromLaunchCommand, shellQuote } from "./launch.js";
import { getSharedCLIPath as sharedCLIPath } from "../paths.js";
import { fail } from "./output.js";
import { coordinationPaneRecords, coordinatorLeads, programMeta, programName, programsRoot, readJSON, recordCoordinatorFolders, runGit, taskPaths, writeFileAtomic } from "./program.js";
import { briefSummary, isRoleLine, lastWorkerReport, workerStatus } from "./report.js";
import { isWorkerRecord } from "./spawn-support.js";
import { agentStatuses } from "./supervisor-control.js";
import { readAgentStateForPane } from "./agent-state.js";
import { openUserQuestion, questionsByTask } from "./questions.js";
import { agentResumeInvocation } from "../resume.js";
import { loadHistoryForAgent, sessionTranscriptPath } from "../scanner-history.js";

// Harness session ids: uuids, Codex's thread ids, Kiro 3's cli_<uuid>_02 copies.
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{4,160}$/;

export function sessionsFile(program, task) {
  return path.join(taskPaths(program, task).dir, "sessions.jsonl");
}

export function coordinatorsFile(program) {
  return path.join(program, "coordinators.jsonl");
}

export function readSessionLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap(line => {
    if (!line.trim()) return [];
    try {
      const entry = JSON.parse(line);
      return entry && typeof entry.session === "string" ? [entry] : [];
    } catch {
      return [];
    }
  });
}

function sessionLine(entry) {
  const line = { at: entry.at || new Date().toISOString(), via: entry.via, agent: entry.agent, session: entry.session };
  if (entry.cwd) line.cwd = entry.cwd;
  if (entry.uuid) line.uuid = entry.uuid;
  return line;
}

// One line per session. "last": unless it is the session of the file's last line (a task's
// sessions follow one another, and one can come back: a resume after another); "any": unless a
// line has it (coordinators, the repair pass).
export function appendSessionLine(file, entry, dedupe = "last") {
  if (!entry?.agent || !entry?.session || !SESSION_ID_PATTERN.test(entry.session)) return false;
  const lines = readSessionLines(file);
  const known = dedupe === "last"
    ? lines.at(-1)?.session === entry.session
    : lines.some(line => line.session === entry.session);
  if (known) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(sessionLine(entry))}\n`);
  return true;
}

// A worker's session, as the supervisor or its report finds it. The first session of a task came
// with its spawn (or adopt); a new session in the same pane (@agents_uuid) is a /clear, a switch of
// agent or a resumed copy; one in another pane is a respawn.
export function recordTaskSession(program, task, { agent, session, uuid, cwd }) {
  if (!program || !task) return false;
  const files = taskPaths(program, task);
  if (!fs.existsSync(files.dir)) return false;
  // A session that leads the program is never a worker's: a worker's pane can show its
  // coordinator's session for a moment (a resume that opened the coordinator's conversation, a
  // state the pane kept from an earlier agent), and a reopened thread would then resume it.
  if (session && readSessionLines(coordinatorsFile(program)).some(line => line.session === session)) return false;
  const file = sessionsFile(program, task);
  const last = readSessionLines(file).at(-1);
  const meta = readJSON(files.meta, {});
  const via = !last ? (meta.adopted ? "adopt" : "spawn") : (uuid && last.uuid === uuid ? "changed" : "respawn");
  return appendSessionLine(file, { via, agent, session, uuid, cwd: cwd || meta.cwd }, "last");
}

export function recordCoordinatorSession(program, { agent, session, uuid, cwd, via }) {
  if (!program) return false;
  return appendSessionLine(coordinatorsFile(program), { via, agent, session, uuid, cwd }, "any");
}

// task.json, changed in place: every field another writer added stays.
export function updateTaskMeta(program, task, change) {
  const files = taskPaths(program, task);
  const meta = readJSON(files.meta, undefined);
  if (!meta) return undefined;
  const next = change({ ...meta });
  if (JSON.stringify(next) !== JSON.stringify(meta)) writeFileAtomic(files.meta, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

// Resolved: nothing is left for anyone. Kept with when it happened; marking it again keeps that.
// `outcome` says how it ended, beside `resolved`: { kind: done | dropped | replaced, why?, by?
// (the task that replaces it), at, who (user, coordinator, worker) }. A thread resolved before
// outcomes (or by the first repair pass) has none: the app shows it as closed.
export function markResolved(program, task, at = new Date().toISOString(), outcome) {
  return updateTaskMeta(program, task, meta => {
    if (meta.resolved) return meta;
    appendEntry(recordDir(program, task), { kind: "resolved", who: outcome?.by || outcome?.who || "user", at });
    const next = { ...meta, resolved: at };
    if (outcome) next.outcome = threadOutcome(outcome, at);
    return next;
  });
}

export const OUTCOME_KINDS = new Set(["done", "dropped", "replaced"]);

export function threadOutcome({ kind, why, by, who }, at = new Date().toISOString()) {
  if (!OUTCOME_KINDS.has(kind)) throw new Error(`unknown outcome ${kind}`);
  const outcome = { kind, at };
  const line = typeof why === "string" ? why.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  if (line) outcome.why = line;
  if (kind === "replaced" && by) outcome.by = by;
  if (who) outcome.who = who;
  return outcome;
}

// Open again: its outcome goes with `resolved`. `who` reopened it: the user, or what came for it
// (a message, an event: a resolved thread that gets one is open again by itself).
export function markUnresolved(program, task, who = "user") {
  return updateTaskMeta(program, task, meta => {
    if (meta.resolved) appendEntry(recordDir(program, task), { kind: "reopened", who });
    delete meta.resolved;
    delete meta.outcome;
    return meta;
  });
}

// The worker's own done that its report ends on (lastWorkerReport), unless the thread was reopened
// after it: work after done is a visible reopen (`state: "reopened"` in the report's history, by
// the coordinator's message, the user's prompt in the pane, or `agents reopen`). A round that its
// worker ended without a report leaves the done standing (`state: "stands"`, by the supervisor):
// the thread is done again, and a later reopen opens another round.
export function reopenedAfterDone(report) {
  const history = report?.history || [];
  const done = history.map((entry, index) => ({ entry, index })).filter(({ entry }) => !entry.by && entry.state === "done").at(-1);
  if (!done) return undefined;
  const last = history.slice(done.index + 1).filter(entry => entry.state === "reopened" || entry.state === "stands").at(-1);
  return last?.state === "reopened" ? last : undefined;
}

// When the thread was last done: its worker's own done, or a round after it that left the done
// standing. Input before then is spent: it reopens nothing again.
export function doneAt(report) {
  const history = report?.history || [];
  const done = history.map((entry, index) => ({ entry, index })).filter(({ entry }) => !entry.by && entry.state === "done").at(-1);
  if (!done) return 0;
  const stands = history.slice(done.index + 1).filter(entry => entry.state === "stands").at(-1);
  return Math.max(Date.parse(done.entry.at) || 0, Date.parse(stands?.at || "") || 0);
}

// How many rounds the worker finished: the first done, and each done after a reopen. A done it
// says again with nothing in between (what it adds to the same result) is the same round.
export function threadRounds(report) {
  let rounds = 0;
  let open = true;
  for (const entry of report?.history || []) {
    if (entry.state === "reopened") open = true;
    else if (!entry.by && entry.state === "done" && open) {
      rounds += 1;
      open = false;
    }
  }
  return rounds;
}

// A thread the worker finished and nobody reopened.
export function isFinished(report) {
  return lastWorkerReport(report)?.state === "done" && !reopenedAfterDone(report);
}

// The state a thread's report stands at, as everything that shows or acts on it reads it: a done
// that was reopened since is work under way again, though its worker has not reported since
// (agents status said done while agents resolve refused it as not done, Peter's work Mac,
// 2026-12-02/03).
export function reportStateOf(reported, report) {
  return reported === "done" && reopenedAfterDone(report) ? "progress" : reported;
}

// Why a thread is not done, in a line for its coordinator: its worker never reported done, or the
// done was reopened and its worker has not reported done since.
export function notDoneReason(report) {
  const reopened = reopenedAfterDone(report);
  if (reopened) {
    const by = reopened.by ? ` by ${reopened.by}` : "";
    const what = reopened.line ? ` ("${String(reopened.line).replace(/\s+/g, " ").trim().slice(0, 160)}")` : "";
    return `It was reopened after its done${by} at ${reopened.at}${what}, and its worker has not reported done since.`;
  }
  const own = lastWorkerReport(report);
  return own ? `Its worker last reported ${own.state}, not done.` : "Its worker has not reported it done.";
}

// Removed: a program with its coordinator's notes and every thread, or one thread (its brief,
// report and sessions list), deleted for good; the caller checks nothing of it is live. The agents'
// own sessions are not touched: they stay in each agent's history.
export function removeProgram(program) {
  fs.rmSync(program, { recursive: true, force: true });
}

// Why a whole program may not be deleted, or undefined when it may (Delete Project, Peter
// 2026-12-08): only an archived project, only its own folder strictly inside the projects folder,
// and never a folder that is or holds the project's working folder or its repo. Paths are compared
// resolved, so a link or ".." cannot point the delete elsewhere.
export function programDeleteRefusal(program, root = programsRoot()) {
  const resolved = (file) => {
    try { return fs.realpathSync(file); } catch { return undefined; }
  };
  const inside = (child, parent) => {
    const relative = path.relative(parent, child);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  };
  const real = resolved(program);
  const realRoot = resolved(root);
  if (!real || !realRoot || !inside(real, realRoot)) return { code: "notInProjects", message: `${program} is not inside the projects folder ${root}; nothing was deleted.` };
  const meta = programMeta(real);
  if (!meta?.archived) return { code: "notArchived", message: `${programName(real)} is not archived; archive it before deleting it.` };
  for (const kept of [meta.folder, meta.repo]) {
    const keptReal = typeof kept === "string" && kept ? resolved(kept) ?? path.resolve(kept) : undefined;
    if (keptReal && (keptReal === real || inside(keptReal, real))) {
      return { code: "holdsWorkFolder", message: `${program} holds the project's working folder ${kept}; nothing was deleted.` };
    }
  }
  return undefined;
}

export function removeThread(program, task) {
  fs.rmSync(taskPaths(program, task).dir, { recursive: true, force: true });
}

// Closing the pane of a done thread resolves it: the user closes the tab of work they have looked
// at. A worker that works again after its done (report state progress) is not done.
export function resolvesOnClose(report) {
  return report?.state === "done" && isFinished(report);
}

// What the user sees on a thread's row: working, needs-you (a question for them, a blocker, a
// permission in its pane), done (reported done, not yet resolved: ready for review), stopped (not
// done, and idle or without a pane) or resolved. A thread with a pane shows what it does there; one
// whose pane closed while its question for the user was open still needs them (`askingUser`).
export function threadState({ live, agent, reportState, resolved, askingUser }) {
  if (live) {
    // A worker whose agent has not reported yet is starting.
    if ((!agent || agent === "unknown") && (!reportState || reportState === "started")) return "working";
    const status = workerStatus(agent || "unknown", reportState);
    if (status === "working") return "working";
    if (status === "needs you" || askingUser) return "needs-you";
    return reportState === "done" ? "done" : "stopped";
  }
  if (resolved) return "resolved";
  if (askingUser) return "needs-you";
  return reportState === "done" ? "done" : "stopped";
}

// Where a session's transcript is, once per session and run. Claude Code's are found in the
// folder's own project directory first, without reading every project directory.
export function transcriptLookup(find = sessionTranscriptPath) {
  const cache = new Map();
  return (agent, session, cwd) => {
    const key = `${agent}\t${session}`;
    if (cache.has(key)) return cache.get(key);
    let file;
    if (agent === "claude" && cwd) {
      const direct = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${session}.jsonl`);
      if (fs.existsSync(direct)) file = direct;
    }
    if (!file) {
      try {
        file = find(agent, session) || undefined;
      } catch {
        file = undefined;
      }
    }
    cache.set(key, file || null);
    return file || null;
  };
}

// How a session is resumed: by its id, or (Pi) by its transcript.
export function resumeTarget(session) {
  return session.agent === "pi"
    ? { targetKind: "session-path", target: session.transcript }
    : { targetKind: "session-id", target: session.session };
}

// The command that opens a session's conversation again, while its transcript is on disk.
export function resumeArgv(session) {
  return session.transcript ? agentResumeInvocation(session.agent, resumeTarget(session))?.argv : undefined;
}

// The step reopening a thread without a pane takes: resume its latest session whose transcript is
// on disk, else start a worker again on its brief and report, else only read them.
export function reopenStep(meta, sessions, files) {
  const resumable = sessions.find(session => resumeArgv(session));
  if (resumable) {
    return { step: "resume", agent: resumable.agent, session: resumable.session, transcript: resumable.transcript, at: resumable.at };
  }
  if (meta?.launchCommand && fs.existsSync(files.brief)) return { step: "respawn" };
  return { step: "read" };
}

function harnessOf(meta, sessions) {
  if (sessions[0]?.agent) return sessions[0].agent;
  try {
    return meta.launchCommand ? agentNameFromLaunchCommand(meta.launchCommand) : undefined;
  } catch {
    return undefined;
  }
}

// "medium-tier-b-backend" as words: "Medium tier b backend".
export function humanizedTask(task) {
  const words = String(task).replace(/[-_.]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : String(task);
}

// A thread's title: the one its coordinator gave it, else what its brief says it is about, else
// its task name in words. Never an agent's first prompt ("ROLE: worker…").
export function threadTitleOf(program, row) {
  const given = typeof row.meta.title === "string" ? row.meta.title.trim() : "";
  if (given && !isRoleLine(given)) return given;
  const about = briefSummary(program, row.task);
  return (about && derivedTitle(about)) || humanizedTask(row.task);
}

// The longest a derived title gets, in words; a title the coordinator gives that is longer is
// kept, with a warning (titleWarning).
export const TITLE_WORDS = 8;

// A title made from a brief's first line: without a label ("Goal:", "Goal (phase 1 of a larger
// triage):", "Task:", "Objective:", "Mål:", "Uppgift:"), up to the first sentence end, colon,
// " — ", " (" or ";", at most eight words, its first letter capitalised.
export function derivedTitle(line) {
  let text = String(line || "").replace(/\s+/g, " ").trim();
  text = text.replace(/^(goal|task|objective|aim|mål|uppgift)\s*(\([^)]*\))?\s*:\s*/i, "");
  const cut = text.search(/[.!?](\s|$)|:|\s[—–]\s|\s\(|;/);
  if (cut > 0) text = text.slice(0, cut);
  const words = text.split(" ").filter(Boolean).slice(0, TITLE_WORDS);
  text = words.join(" ").replace(/[\s,.:;—–-]+$/, "").replace(/…$/, "");
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}

// A title the coordinator gives that says too much: `titleLong` and a one-line hint in its result.
export function titleWarning(title) {
  if (!title) return {};
  const words = String(title).trim().split(/\s+/).filter(Boolean).length;
  return words > TITLE_WORDS
    ? { titleLong: true, titleHint: `The title has ${words} words; a thread's title is 3-6 words, verb first, in the user's words.` }
    : {};
}

// A new thread is named when it starts (agents spawn, agent adopt): without --title the command
// stops, with a title made from the brief as the example to give.
export function requireTitle(params, brief, commandName) {
  if (params.title !== undefined) return;
  const line = String(brief || "").split("\n").map(text => text.trim().replace(/^[-*#>\s]+/, "")).find(text => text && !isRoleLine(text));
  const example = derivedTitle(line).split(" ").slice(0, 6).join(" ").replace(/"/g, "'") || "Fix Safari export button";
  fail(64, "titleRequired", `${commandName} needs --title, e.g. --title "${example}": verb first, 3-6 words, the user's words.`);
}

// What a new thread's task name is made from: its title, in the user's language, else its brief.
export function titleSeed(params, brief) {
  return typeof params.title === "string" && params.title.trim() ? params.title : brief;
}

// When a task's directory was last written, for a task with no time of its own.
function folderTime(dir) {
  try {
    const time = fs.statSync(dir).mtimeMs;
    return time > 0 ? new Date(time).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

// The tasks of a program: its directories under tasks/ that hold a brief or task.json. Anything
// else there (a folder a worker left, "_rollout") is no thread.
export function threadRows(program) {
  return taskRows(program).filter(row => fs.existsSync(row.files.meta) || fs.existsSync(row.files.brief));
}

// One thread as `agents threads` lists it. `record` is its live pane, if it has one.
// What a thread that needs you waits on, for its row: the worker's question for the user, else
// its blocker, else the question or permission waiting in its pane (from its screen, else from
// what its agent or the ACP view's host said of it).
// `since` is when it began to wait: the question asked, the blocker reported, the pane's agent
// entering its permission or question state (as its hooks reported it; left out when unknown). A
// question for the user carries its id. `question` is the thread's open question for the user, also
// for a thread without a pane; `paneState` the newest hook state of its pane.
export function threadWaitingOn(reportState, report, status, screen, question, paneState) {
  const own = (report?.history || []).filter(entry => !entry.by && entry.state === reportState).at(-1);
  const at = (entry, since) => (since ? { ...entry, since } : entry);
  if (question) return at({ kind: "question", id: question.id, text: question.text }, question.askedAt);
  if (reportState === "ask-user") return at({ kind: "question", text: own?.line || report?.line || "A question for you" }, own?.at);
  if (reportState === "blocked") return at({ kind: "blocker", text: own?.line || report?.line || "Blocked" }, own?.at);
  const asked = permissionSummary(screen) || status?.detail;
  const since = paneState && WAITING_HOOK_STATES.has(paneState.state) && Number(paneState.ts) > 0
    ? new Date(Number(paneState.ts) * 1000).toISOString()
    : undefined;
  if (status?.status === "question") return at({ kind: "question", text: status?.detail || asked || "A question for you" }, since);
  return at({ kind: "permission", text: asked ? `Waiting for permission: ${asked}` : "Waiting for permission" }, since);
}

// Hook states in which an agent waits on the person in its pane.
export const WAITING_HOOK_STATES = new Set(["approval", "attention", "question"]);

// The plan a worker's agent keeps, as its pane's ACP host last saw it: how many steps are done,
// the step under way (else the next), and the whole checklist. Nothing for a pane without a host
// (an agent in its terminal: its hooks do not carry its todo list).
export function threadPlan(paneID, read = readPlanFile) {
  const file = read(acpHostPlanPath(acpHostMetadataPath(acpHostRuntimeTempDir(), paneID)));
  if (!file?.steps?.length) return undefined;
  const steps = file.steps.map(step => ({ text: step.text, status: step.status }));
  const index = steps.findIndex(step => step.status === "in_progress");
  const current = index >= 0 ? index : steps.findIndex(step => step.status === "pending");
  return {
    done: steps.filter(step => step.status === "completed").length,
    total: steps.length,
    current: current >= 0 ? current : undefined,
    at: file.at,
    steps,
  };
}

// The lines queued for a worker that have not reached its prompt (H1, H2): how many, since when
// the oldest waits, why the supervisor holds them, their ids, and the oldest one's text. Nothing
// while none waits.
export function threadHeld(program, uuid) {
  if (!uuid) return undefined;
  const dir = path.join(program, ".queue", uuid);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter(name => name.endsWith(".txt")).sort();
  } catch {
    return undefined;
  }
  if (names.length === 0) return undefined;
  const entries = names.map(name => ({ name, entry: readQueued(path.join(dir, name)) })).filter(item => item.entry);
  if (entries.length === 0) return undefined;
  const queuedAt = Number(entries[0].name.split("-")[0]);
  const state = deliveryState(program, uuid);
  const first = entries[0].entry;
  return {
    count: entries.length,
    since: Number.isFinite(queuedAt) && queuedAt > 0 ? new Date(queuedAt).toISOString() : state.waitingSince,
    why: state.waiting,
    messageIds: entries.map(item => item.entry.id).filter(Boolean),
    text: String(first.text || first.summary || "").replace(/\s+/g, " ").trim().slice(0, 300),
  };
}

export function threadEntry(program, row, record, status, transcriptOf, questions = questionsByTask(program).get(row.task), { known = true } = {}) {
  const { meta, report, files } = row;
  const sessions = readSessionLines(sessionsFile(program, row.task)).reverse()
    .map(session => ({ ...session, transcript: transcriptOf(session.agent, session.session, session.cwd) }))
    .map(session => ({ ...session, resume: resumeArgv(session) }));
  // A done thread that was reopened is no longer done, though its worker has not reported since.
  const reported = record ? (record.reportState || report?.state) : report?.state;
  const reportState = reportStateOf(reported, report);
  // A resolved thread asks nothing any more, whatever was left open.
  const question = meta.resolved ? undefined : openUserQuestion(questions);
  const state = threadState({ live: Boolean(record), agent: status?.status, reportState, resolved: meta.resolved, askingUser: Boolean(question) });
  const title = threadTitleOf(program, row);
  const tracked = record ? trackedWorker(program, record.uuid) : undefined;
  const dead = known ? deadState({ state, record, report, resolved: meta.resolved, respawning: isRespawning(program, row.task), tracked }) : undefined;
  const waitingOn = state === "needs-you"
    ? threadWaitingOn(reportState, report, status, record ? paneContent(record.paneID).text : "", question, record ? readAgentStateForPane(record.paneID) : undefined)
    : undefined;
  const entry = {
    task: row.task,
    program,
    title,
    titled: Boolean(meta.title) || undefined,
    state,
    // Why its session is dead while the thread is not finished; nothing while it lives.
    dead,
    // What it waits on by itself, at its prompt: its own watch or reminder (D).
    waits: record && !dead && state === "stopped" ? threadWaits(program, record) : undefined,
    resolvedAt: meta.resolved || undefined,
    createdAt: meta.createdAt,
    updatedAt: report?.updatedAt || meta.createdAt || folderTime(files.dir),
    line: report?.line ? plainLine(report.line) || undefined : undefined,
    waitingOn,
    // How a resolved thread ended; a coordinator's proposal to close a done one; how many times
    // it was reported done; the reopen after its last done, with who and why.
    outcome: meta.resolved && meta.outcome ? meta.outcome : undefined,
    rounds: threadRounds(report) || undefined,
    reopened: reopenView(reopenedAfterDone(report)),
    // Messages for its worker that wait to reach its prompt.
    held: record ? threadHeld(program, record.uuid) : undefined,
    plan: record ? threadPlan(record.paneID) ?? threadPlan(record.paneID, () => readPlanFile(threadStepsPath(program, row.task))) : undefined,
    reportState: report?.state || "started",
    outputs: report?.outputs?.length ? report.outputs : undefined,
    under: meta.parentTask || undefined,
    // The @agents_uuid of the coordinator that started it: an earlier one, when it differs from
    // the coordinator's pane now.
    parent: meta.parentUUID || undefined,
    harness: harnessOf(meta, sessions),
    // The agent that ran its latest turn (its row's mark): its pane's session's, for a thread of
    // the pane model; a record's thread says its own below, with the run that opens it.
    turnAgent: harnessOf(meta, sessions),
    pane: record ? record.paneID : null,
    paneUUID: record?.uuid || undefined,
    agent: record ? (status?.status || "unknown") : undefined,
    contextUsed: status?.contextUsed,
    sessions,
    reopen: record ? undefined : reopenStep(meta, sessions, files),
    brief: fs.existsSync(files.brief) ? files.brief : undefined,
    report: fs.existsSync(files.report) ? files.report : undefined,
    summary: fs.existsSync(files.summary) ? files.summary : undefined,
  };
  return withRecordState(entry, program, row.task, files);
}

/**
 * A thread with a record (threads rework, step 5) is what its record says, and nothing else:
 * Needs you, the Dock, the tab, the column and ⌘K read this listing, so its state, row line and
 * open question come from the record alone, never from a pane (its subagents run out of sight).
 * Record states map to the listing's: needs-you, working, failed, idle → stopped, resolved.
 */
export function withRecordState(entry, program, task, files = taskPaths(program, task)) {
  // A thread of the record model has run subagents in the agents' home (runs.jsonl); one of the
  // old model, worked in a pane of its own, is listed as before until that model is removed.
  if (!fs.existsSync(path.join(recordDir(program, task), "runs.jsonl"))) return entry;
  const entries = liveEntries(readRecord(recordDir(program, task)));
  if (entries.length === 0) return entry;
  const runs = readRuns(recordDir(program, task));
  const state = recordState(entries, runs);
  const card = openCard(entries);
  const turn = latestTurnAgent(entries, runs);
  const failed = recordFailure(entries, runs);
  // Its live step list is the record's (steps.json): the listing's plan shape, each step a text and
  // a status, the one under way current.
  const stepList = readSteps(recordDir(program, task));
  const plan = stepList && stepList.steps.length > 0 ? {
    done: Math.min(stepList.done, stepList.steps.length),
    total: stepList.steps.length,
    current: stepList.done < stepList.steps.length ? stepList.done : undefined,
    steps: stepList.steps.map((text, index) => ({ text: String(text), status: index < stepList.done ? "completed" : index === stepList.done ? "in_progress" : "pending" })),
  } : undefined;
  return {
    ...entry,
    record: true,
    state: state === "idle" ? "stopped" : state,
    line: rowLine(entries) ?? entry.line,
    waitingOn: card ? { kind: card.ask === "permission" ? "permission" : "question", text: card.text, since: card.at, id: card.card } : undefined,
    failure: failed ? { outcome: failed.outcome, why: failed.why, at: failed.at } : undefined,
    plan,
    resolvedAt: state === "resolved" ? ([...entries].reverse().find((item) => item.kind === "resolved")?.at ?? entry.resolvedAt) : undefined,
    updatedAt: entries.at(-1)?.at ?? entry.updatedAt,
    turnAgent: turn?.agent ?? entry.turnAgent,
    turnRun: turn?.run,
    // Nothing of a pane: its subagents are the record's, out of sight.
    dead: undefined,
    waits: undefined,
    held: undefined,
    pane: null,
    paneUUID: undefined,
    agent: undefined,
    reopen: undefined,
  };
}

// What a worker that ended its turn waits on by itself: the watch or reminder of its own that ends
// first, which wakes it. { text, until }: its label, and when a reminder is due.
export function threadWaits(program, record) {
  const own = readWatches(program).filter(watch => record.uuid && watch.target === record.uuid);
  if (own.length === 0) return undefined;
  const due = watch => Number(watch.dueAt) || Infinity;
  const first = own.sort((a, b) => due(a) - due(b) || (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))[0];
  return { text: oneLine(first.label || first.text || first.cmd || "", 160) || undefined, until: Number.isFinite(due(first)) ? new Date(due(first)).toISOString() : undefined };
}

function reopenView(entry) {
  return entry ? { at: entry.at, by: entry.by, line: entry.line } : undefined;
}

// The folder a path belongs to, as programs name it: its repository's top level, else itself.
export function threadFolder(cwd) {
  let folder = path.resolve(cwd);
  const top = runGit(folder, ["rev-parse", "--show-toplevel"]);
  if (top) folder = top;
  try {
    return fs.realpathSync(folder);
  } catch {
    return folder;
  }
}

// The programs of a folder: those made for it. A program without a folder (from before programs
// had folders) is in no folder's list until a coordinator of it gives it its own
// (recordCoordinatorFolders); one whose workers ran in a folder is not that folder's.
export function folderPrograms(folder) {
  return programDirectories().sort().filter(program => {
    const meta = programMeta(program);
    // One the user put away is in no list but Archived.
    return meta?.folder === folder && !meta.archived;
  });
}

// A program's coordinator: the live one that leads it, and every session that led it.
export function coordinatorEntry(program, records, statuses, transcriptOf, openThreads) {
  const live = records.find(record => record.program === program && coordinatorLeads(record));
  const sessions = readSessionLines(coordinatorsFile(program)).reverse()
    .map(session => ({ ...session, transcript: transcriptOf(session.agent, session.session, session.cwd) }));
  const recorded = coordinatorRecordState(program);
  if (!live && sessions.length === 0 && !recorded) return undefined;
  const status = live ? statuses.get(live.paneID) : undefined;
  return {
    pane: live ? live.paneID : null,
    paneUUID: live?.uuid || undefined,
    agent: live ? (status?.status || "unknown") : undefined,
    harness: sessions[0]?.agent,
    sessions,
    openThreads,
    ...recorded,
  };
}

/** Where a project's coordinator stands as its record says (threads rework): needs-you while a
 *  card of its waits on the user, working, failed, stopped. Its subagents run in the agents' home,
 *  which the app never mirrors, so this is how its question reaches Needs you and the project's
 *  mark. Undefined for a coordinator without a record. */
export function coordinatorRecordState(program) {
  const dir = recordDir(program);
  if (!fs.existsSync(path.join(dir, "runs.jsonl"))) return undefined;
  const entries = liveEntries(readRecord(dir));
  if (entries.length === 0) return undefined;
  const runs = readRuns(dir);
  const state = recordState(entries, runs);
  const card = openCard(entries);
  const failed = state === "failed" ? recordFailure(entries, runs) : undefined;
  return {
    state: state === "idle" ? "stopped" : state,
    waitingOn: card ? { kind: card.ask === "permission" ? "permission" : "question", text: card.text, since: card.at, id: card.card } : undefined,
    failure: failed ? { outcome: failed.outcome, why: failed.why, at: failed.at } : undefined,
  };
}

export function programThreads(program, records, statuses, transcriptOf, { known = true } = {}) {
  const live = records.filter(record => record.program === program && isWorkerRecord(record));
  const questions = questionsByTask(program);
  const threads = threadRows(program).map(row => {
    const record = live.find(candidate => candidate.task === row.task);
    return threadEntry(program, row, record, record ? statuses.get(record.paneID) : undefined, transcriptOf, questions.get(row.task), { known });
  });
  // Open threads first, latest first; resolved ones by when they were resolved.
  threads.sort((a, b) => {
    const resolvedA = a.state === "resolved";
    const resolvedB = b.state === "resolved";
    if (resolvedA !== resolvedB) return resolvedA ? 1 : -1;
    const keyA = resolvedA ? a.resolvedAt : a.updatedAt;
    const keyB = resolvedB ? b.resolvedAt : b.updatedAt;
    return String(keyB || "").localeCompare(String(keyA || ""));
  });
  const openThreads = threads.filter(thread => thread.state !== "resolved").length;
  const meta = programMeta(program);
  return {
    program,
    // What users call it (program.json `name`, else its directory's), and whether it was named.
    name: programName(program),
    named: Boolean(meta?.name) || undefined,
    folder: meta?.folder,
    coordinator: coordinatorEntry(program, records, statuses, transcriptOf, openThreads),
    threads,
  };
}

// What `agents threads --cwd <folder>` prints: every thread of the folder's programs. Programs met
// here for the first time are repaired once first (repairProgram).
export function listThreads(cwd, options = {}) {
  const folder = threadFolder(cwd);
  const strict = coordinationPaneRecords({ strict: true });
  const records = strict || [];
  recordCoordinatorFolders(records);
  const programs = folderPrograms(folder);
  for (const program of programs) threadsEpoch(program);
  if (strict) {
    for (const program of programs) {
      if (!isRepaired(program)) repairProgram(program, { records, initial: true, ...options.repair });
    }
  }
  const watched = records.filter(record => programs.includes(record.program)
    && (isWorkerRecord(record) || record.role === "coordinator")).map(record => record.paneID);
  const statuses = agentStatuses(watched);
  const transcriptOf = options.transcriptOf || transcriptLookup();
  return {
    folder,
    // Without tmux nothing is known live: every thread shows as it was left.
    tmux: Boolean(strict),
    programs: programs.map(program => programThreads(program, records, statuses, transcriptOf, { known: Boolean(strict) })),
  };
}

// --- The repair pass -------------------------------------------------------------------------
//
// Fills in the session lists of threads from before they were kept, and runs again on
// `agents threads --repair`. In order: the session report.json points at, then every transcript of
// the task's folder since the task was created whose prompt names the task's brief (every worker's
// first prompt is "ROLE: worker. … Read your brief at <program>/tasks/<task>/brief.md", and that
// path is the thread's alone); a coordinator's names "Program directory: <program>". The first
// pass also resolves every task without a pane: work from before is not left open.

const REPAIR_MARKER = ".threads-repaired";
const EPOCH_FILE = ".threads-since";

// When this code first touched a program. Tasks from before it are the ones the first repair pass
// resolves; a task made since is resolved only by its own close or `agents resolve`.
export function threadsEpoch(program) {
  const file = path.join(program, EPOCH_FILE);
  try {
    const at = Date.parse(fs.readFileSync(file, "utf8").trim());
    if (at) return at;
  } catch {
    // Not yet.
  }
  const now = new Date();
  try {
    fs.mkdirSync(program, { recursive: true });
    fs.writeFileSync(file, `${now.toISOString()}\n`, { flag: "wx" });
  } catch {
    // Another process wrote it first.
    const at = Date.parse(readFileOr(file).trim());
    if (at) return at;
  }
  return now.getTime();
}

function readFileOr(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
export const REPAIR_AGENTS = ["claude", "codex", "pi", "kiro", "copilot"];

export function isRepaired(program) {
  return fs.existsSync(path.join(program, REPAIR_MARKER));
}

// The strings of a transcript record that a user (or the harness for them) sent the agent: what a
// user or prompt record holds, not tool calls or their results.
export function userTexts(record) {
  const out = [];
  const walk = (value, user, tool) => {
    if (typeof value === "string") {
      if (user && !tool) out.push(value);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, user, tool);
      return;
    }
    const type = typeof value.type === "string" ? value.type : "";
    const isUser = user || value.role === "user" || ["user", "user_message", "user.message", "prompt"].includes(type);
    const isTool = tool || /tool|function/i.test(type) || value.role === "tool";
    for (const [key, child] of Object.entries(value)) {
      walk(child, isUser || key === "user" || key === "prompt", isTool || /tool|function/i.test(key));
    }
  };
  walk(record, false, false);
  return out;
}

// Each record of a transcript: JSON lines, or (Kiro 2) one JSON document.
export function transcriptRecords(text) {
  const records = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Not a JSON line.
    }
  }
  if (records.length === 0) {
    try {
      records.push(JSON.parse(text));
    } catch {
      // Not JSON either.
    }
  }
  return records;
}

// The end of a brief's path that names it whichever way the program's folder was written (a
// symlinked home, ~/.agents through another path): <program name>/tasks/<task>/brief.md.
export function briefSuffix(program, task) {
  return `${path.basename(program)}/tasks/${task}/brief.md`;
}

export function isWorkerPromptFor(text, brief) {
  return text.includes("ROLE: worker") && text.includes(brief);
}

export function isCoordinatorPromptFor(text, program) {
  return text.includes("coordinator of this work") && text.includes(`Program directory: ${program}`);
}

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

function readTranscript(file) {
  try {
    if (fs.statSync(file).size > MAX_TRANSCRIPT_BYTES) return undefined;
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function isoFromHistory(seconds) {
  const value = Number(seconds);
  return Number.isFinite(value) && value > 0 ? new Date(value * 1000).toISOString() : undefined;
}

// Merges found sessions into a session list in time order, each session once.
export function mergeSessionLines(file, found) {
  const lines = readSessionLines(file);
  const known = new Set(lines.map(line => line.session));
  const added = found.filter(entry => entry.session && SESSION_ID_PATTERN.test(entry.session) && !known.has(entry.session) && known.add(entry.session));
  if (added.length === 0) return 0;
  const merged = [...lines, ...added.map(sessionLine)].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  writeFileAtomic(file, merged.map(line => `${JSON.stringify(line)}\n`).join(""));
  return added.length;
}

// `history(agent, cwd, limit)` lists a harness's sessions of a folder (newest first, updatedAt in
// seconds); `transcriptOf(agent, session)` finds one's file. Both default to the real harnesses.
export function repairProgram(program, options = {}) {
  // One pass at a time: the app lists threads while an earlier listing still repairs.
  const lock = path.join(program, ".threads-repairing");
  try {
    fs.writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
  } catch {
    let age = Infinity;
    try {
      age = Date.now() - fs.statSync(lock).mtimeMs;
    } catch {
      // Gone already.
    }
    if (age < 10 * 60_000) return { program, busy: true };
    fs.writeFileSync(lock, `${process.pid}\n`);
  }
  try {
    return repairProgramUnlocked(program, options);
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function repairProgramUnlocked(program, options) {
  const history = options.history || loadHistoryForAgent;
  const transcriptOf = options.transcriptOf || sessionTranscriptPath;
  const agents = options.agents || REPAIR_AGENTS;
  const rows = threadRows(program);
  const found = new Map(rows.map(row => [row.task, []]));
  const coordinators = [];

  for (const row of rows) {
    const pointer = row.report?.session;
    if (pointer?.agent && pointer?.sessionId) {
      found.get(row.task).push({ at: row.report.updatedAt, via: "repair", agent: pointer.agent, session: pointer.sessionId, cwd: row.meta.cwd });
    }
  }

  // Transcripts are read once per folder and harness, for every task that ran in that folder.
  const byFolder = new Map();
  for (const row of rows) {
    const cwd = row.meta.cwd || programMeta(program)?.folder;
    if (!cwd) continue;
    if (!byFolder.has(cwd)) byFolder.set(cwd, []);
    byFolder.get(cwd).push(row);
  }
  for (const [cwd, folderRows] of byFolder) {
    const since = Math.min(...folderRows.map(row => Date.parse(row.meta.createdAt || "") || 0)) - 60_000;
    for (const agent of agents) {
      let items = [];
      try {
        items = history(agent, cwd, 2000) || [];
      } catch {
        items = [];
      }
      for (const item of items) {
        if (!item?.sessionId || (Number(item.updatedAt) || 0) * 1000 < since) continue;
        const file = transcriptOf(agent, item.sessionId);
        const text = file ? readTranscript(file) : undefined;
        if (!text) continue;
        const candidates = folderRows.filter(row => text.includes(briefSuffix(program, row.task)));
        const coordinated = text.includes(`Program directory: ${program}`);
        if (candidates.length === 0 && !coordinated) continue;
        const prompts = transcriptRecords(text).flatMap(userTexts);
        const at = isoFromHistory(item.updatedAt);
        for (const row of candidates) {
          if (prompts.some(prompt => isWorkerPromptFor(prompt, briefSuffix(program, row.task)))) {
            found.get(row.task).push({ at, via: "repair", agent, session: item.sessionId, cwd });
          }
        }
        if (coordinated && prompts.some(prompt => isCoordinatorPromptFor(prompt, program))) {
          coordinators.push({ at, via: "repair", agent, session: item.sessionId, cwd });
        }
      }
    }
  }

  let sessions = 0;
  for (const row of rows) sessions += mergeSessionLines(sessionsFile(program, row.task), found.get(row.task));
  const coordinatorSessions = mergeSessionLines(coordinatorsFile(program), coordinators);

  // The first pass: a task from before threads that has no pane is finished business, resolved at
  // its last report.
  let resolved = 0;
  if (options.initial && options.records) {
    const epoch = threadsEpoch(program);
    const live = new Set(options.records.filter(record => record.program === program && record.task).map(record => record.task));
    for (const row of rows) {
      if (live.has(row.task) || row.meta.resolved) continue;
      const lastAt = Date.parse(row.report?.updatedAt || row.meta.createdAt || "") || 0;
      if (lastAt >= epoch) continue;
      if (markResolved(program, row.task, row.report?.updatedAt || row.meta.createdAt || new Date().toISOString())) resolved += 1;
    }
  }
  writeFileAtomic(path.join(program, REPAIR_MARKER), `${new Date().toISOString()}\n`);
  return { program, tasks: rows.length, sessions, coordinatorSessions, resolved };
}

/** The most threads the digest names: a coordinator with more open is told how many are left out. */
export const DIGEST_THREADS = 30;

/** The digest's groups, in the order it gives them: what the user must act on first, as a status
 *  post gives them last (Peter, 2026-12-18: done, in progress, waiting on you). */
const DIGEST_GROUPS = [
  ["waiting", "Waiting on the user"],
  ["asks-you", "Asking you"],
  ["failed", "Failed"],
  ["working", "Working"],
  ["done", "Done, not resolved yet"],
  ["idle", "Idle"],
] as const;

/**
 * Where each open thread of a program stands, from its record alone (no pane, no transcript:
 * cheap enough for every start), grouped as the user sees them on Threads: the question it waits on
 * the user with, a question it asks the coordinator, else its row line and its last post; and the
 * coordinator's own question to the user while it is open. What a coordinator is given when its
 * context lost the threads (a fresh start, a compaction, a start in its last session; Peter,
 * 2026-12-08: it started a thread on what another one already did), and what `agents status
 * --overview` gives before it writes where things stand (Peter, 2026-12-18). Undefined when nothing
 * is open.
 */
export function threadsDigest(program) {
  const items = [];
  const questions = questionsByTask(program);
  for (const row of threadRows(program)) {
    if (row.meta.resolved) continue;
    const dir = recordDir(program, row.task);
    const entries = liveEntries(readRecord(dir));
    const record = fs.existsSync(path.join(dir, "runs.jsonl")) && entries.length > 0;
    const state = record ? stateOf(dir, entries, row.task, readRuns(dir)) : (row.report?.state || "started");
    if (state === "resolved") continue;
    const card = record ? openCard(entries) : undefined;
    const asking = (questions.get(row.task) || []).filter(question => question.state === "open" && question.to !== "user").at(-1);
    const post = record ? [...entries].reverse().find((entry) => entry.kind === "post") : undefined;
    const line = record ? rowLine(entries) : (row.report?.line ? plainLine(row.report.line) : undefined);
    const said = card
      ? `asks the user: "${oneLine(plainLine(card.text), 160)}"`
      : asking
        ? `asks you: "${oneLine(plainLine(asking.text), 160)}" (answer: agents send "<answer>" --to ${row.task} --reply-to ${asking.id})`
        : [state === "blocked" ? "blocked" : undefined, line?.replace(/\.$/, ""), post ? `last post ${String(post.at).slice(0, 16).replace("T", " ")}` : undefined].filter(Boolean).join("; ");
    const group = card || state === "needs-you" || state === "blocked" || state === "ask-user" ? "waiting"
      : asking || state === "ask-coordinator" ? "asks-you"
      : state === "failed" || state === "dead" ? "failed"
      : state === "working" || state === "started" || state === "progress" ? "working"
      : state === "done" ? "done"
      : "idle";
    items.push({ group, at: entries.at(-1)?.at ?? row.meta.createdAt ?? "", line: `- ${row.task} "${oneLine(threadTitleOf(program, row), 80)}"${said ? `: ${oneLine(said, 260)}` : ""}` });
  }
  // The coordinator's own question to the user, while they have not answered it.
  const own = openCard(liveEntries(readRecord(recordDir(program))));
  const ownLine = own ? `Your own question to the user, not answered yet: "${oneLine(plainLine(own.text), 200)}"` : undefined;
  if (items.length === 0 && !ownLine) return undefined;
  const shown = items.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, DIGEST_THREADS);
  const groups = DIGEST_GROUPS.flatMap(([key, label]) => {
    const lines = shown.filter((item) => item.group === key).map((item) => item.line);
    return lines.length ? [`${label}:\n${lines.join("\n")}`] : [];
  });
  const more = items.length > shown.length ? `(and ${items.length - shown.length} more open: agents status --json)` : undefined;
  const head = `Open threads now, grouped as the user sees them on Threads, latest first (task "title": what it waits on or last said). Before you start a thread, see whether one of these already covers it. Name a thread to the user by its title as written here: the page links it. Read one only when you need to: ${shellQuote(sharedCLIPath())} session-log --task <task> --program ${shellQuote(program)} --json`;
  return [head, ...groups, more, ownLine].filter(Boolean).join("\n");
}
