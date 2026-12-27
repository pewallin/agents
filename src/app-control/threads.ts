import { appendEntry, failure as recordFailure, lastPostEnd, latestTurnAgent, liveEntries, openCard, readRecord, readRuns, plainLine, readSteps, recordDir, recordState, rowLine, type RecordEntry } from "./record.js";
import { isFinished, reopenedAfterDone, threadRounds, threadStateOf } from "./thread-state.js";
// Threads: each task of a program as the user follows it, from its brief until it is resolved.
//
// A thread is its task directory (<program>/tasks/<task>/), never a pane: tmux numbers panes anew
// after a restart, and a closed tab takes the pane away while the work goes on. Each thread keeps
// every agent session that worked on it in sessions.jsonl, one line per session, and a program
// keeps its coordinators' sessions in coordinators.jsonl. Lines are only appended, so the
// supervisor, `agents report` and `agent promote` write without a lock. Of a
// thread only `title` and `resolved` are stored (task.json); its state is derived.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { taskRows } from "./briefs.js";
import { oneLine } from "./processes.js";
import { acpHostMetadataPath, acpHostPlanPath, acpHostRuntimeTempDir } from "../acp-host-paths.js";
import { readPlanFile } from "../acp-plan.js";
import { programDirectories } from "./coordinator.js";
import { agentNameFromLaunchCommand, shellQuote } from "./launch.js";
import { getSharedCLIPath as sharedCLIPath } from "../paths.js";
import { fail } from "./output.js";
import { changeJSON, coordinationPaneRecords, coordinatorLeads, programMeta, programName, programsRoot, readJSON, recordCoordinatorFolders, runGit, taskPaths } from "./program.js";
import { briefSummary, isRoleLine } from "./report.js";
import { agentStatuses, type AgentStatus } from "./supervisor-control.js";
import { questionsByTask } from "./questions.js";
import { agentResumeInvocation, type ResolvedResumeTarget } from "../resume.js";
import { sessionTranscriptPath } from "../scanner-history.js";
import type { CommandParams, PaneRecord, SessionLine, TaskMeta, TaskRow, ThreadOutcome, ThreadReport, ThreadState } from "./types.js";

// Harness session ids: uuids, Codex's thread ids, Kiro 3's cli_<uuid>_02 copies.
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{4,160}$/;

export function sessionsFile(program: string, task: string) {
  return path.join(taskPaths(program, task).dir, "sessions.jsonl");
}

export function coordinatorsFile(program: string) {
  return path.join(program, "coordinators.jsonl");
}

export function readSessionLines(file: string): SessionLine[] {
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

/** A session to record: its time is now, unless it says another. */
type SessionToRecord = Omit<SessionLine, "at"> & { at?: string };

function sessionLine(entry: SessionToRecord) {
  const line: SessionLine = { at: entry.at || new Date().toISOString(), via: entry.via, agent: entry.agent, session: entry.session };
  if (entry.cwd) line.cwd = entry.cwd;
  if (entry.uuid) line.uuid = entry.uuid;
  return line;
}

// One line per session. "last": unless it is the session of the file's last line (a task's
// sessions follow one another, and one can come back: a resume after another); "any": unless a
// line has it (coordinators, the repair pass).
export function appendSessionLine(file: string, entry: SessionToRecord, dedupe = "last") {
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
export function recordTaskSession(program: string, task: string, { agent, session, uuid, cwd }: SessionToRecord) {
  if (!program || !task) return false;
  const files = taskPaths(program, task);
  if (!fs.existsSync(files.dir)) return false;
  // A session that leads the program is never a worker's: a worker's pane can show its
  // coordinator's session for a moment (a resume that opened the coordinator's conversation, a
  // state the pane kept from an earlier agent), and a reopened thread would then resume it.
  if (session && readSessionLines(coordinatorsFile(program)).some(line => line.session === session)) return false;
  const file = sessionsFile(program, task);
  const last = readSessionLines(file).at(-1);
  const meta = readJSON<TaskMeta>(files.meta, {});
  const via = !last ? (meta.adopted ? "adopt" : "spawn") : (uuid && last.uuid === uuid ? "changed" : "respawn");
  return appendSessionLine(file, { via, agent, session, uuid, cwd: cwd || meta.cwd }, "last");
}

export function recordCoordinatorSession(program: string, { agent, session, uuid, cwd, via }: SessionToRecord) {
  if (!program) return false;
  return appendSessionLine(coordinatorsFile(program), { via, agent, session, uuid, cwd }, "any");
}

// task.json, changed in place: every field another writer added stays.
export function updateTaskMeta(program: string, task: string, change: (meta: TaskMeta) => TaskMeta) {
  const files = taskPaths(program, task);
  if (!fs.existsSync(files.meta)) return undefined;
  return changeJSON<TaskMeta>(files.meta, (meta) => meta && change({ ...meta }));
}

// Resolved: nothing is left for anyone. Kept with when it happened; marking it again keeps that.
// `outcome` says how it ended, beside `resolved`: { kind: done | dropped | replaced, why?, by?
// (the task that replaces it), at, who (user, coordinator, worker) }. A thread resolved before
// outcomes has none: the app shows it as closed.
export function markResolved(program: string, task: string, at = new Date().toISOString(), outcome?: NewOutcome): TaskMeta | undefined {
  return updateTaskMeta(program, task, meta => {
    if (meta.resolved) return meta;
    appendEntry(recordDir(program, task), { kind: "resolved", who: outcome?.by || outcome?.who || "user", at });
    const next = { ...meta, resolved: at };
    if (outcome) next.outcome = threadOutcome(outcome, at);
    return next;
  });
}

/** An outcome as a command gives it: who says so, and the task that replaces it. */
export interface NewOutcome { kind: string; why?: unknown; by?: string; who?: string }

export const OUTCOME_KINDS = new Set(["done", "dropped", "replaced"]);

export function threadOutcome({ kind, why, by, who }: NewOutcome, at = new Date().toISOString()): ThreadOutcome {
  if (!OUTCOME_KINDS.has(kind)) throw new Error(`unknown outcome ${kind}`);
  const outcome: ThreadOutcome = { kind, at };
  const line = typeof why === "string" ? why.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  if (line) outcome.why = line;
  if (kind === "replaced" && by) outcome.by = by;
  if (who) outcome.who = who;
  return outcome;
}

// Open again: its outcome goes with `resolved`. `who` reopened it: the user, or what came for it
// (a message, an event: a resolved thread that gets one is open again by itself).
export function markUnresolved(program: string, task: string, who = "user") {
  return updateTaskMeta(program, task, meta => {
    if (meta.resolved) appendEntry(recordDir(program, task), { kind: "reopened", who });
    delete meta.resolved;
    delete meta.outcome;
    return meta;
  });
}

/** A worker reports on its thread. It works on it again, so a resolved one opens; but one resolved
 *  while its agent was in a turn lets it finish that turn (home.ts homeTick), and what it adds to
 *  its report there leaves the resolve standing. Only a report that needs someone (a question, a
 *  blocker) opens it then. */
export function reopenByReport(program: string, task: string, state: string) {
  const resolved = readJSON<TaskMeta>(taskPaths(program, task).meta, {}).resolved;
  if (!resolved) return;
  if (state === "done" || state === "progress") {
    const turn = readRecord(recordDir(program, task)).filter((entry) => entry.kind === "turn").at(-1);
    if (turn?.phase === "start" && turn.at <= resolved) return;
  }
  markUnresolved(program, task, "worker");
}

/** Who opened a thread again after it was resolved, and when: its coordinator, which resolved it,
 *  is not told otherwise, and took a thread the user had reopened for a resolve that was lost. */
export function reopenedThread(program: string, task: string): { at: string; who: string } | undefined {
  const last = readRecord(recordDir(program, task)).filter((entry) => entry.kind === "resolved" || entry.kind === "reopened").at(-1);
  return last?.kind === "reopened" ? { at: last.at, who: last.who } : undefined;
}

// Removed: a program with its coordinator's notes and every thread, or one thread (its brief,
// report and sessions list), deleted for good; the caller checks nothing of it is live. The agents'
// own sessions are not touched: they stay in each agent's history.
export function removeProgram(program: string) {
  fs.rmSync(program, { recursive: true, force: true });
}

// Why a whole program may not be deleted, or undefined when it may (Delete Project, Peter
// 2026-12-08): only an archived project, only its own folder strictly inside the projects folder,
// and never a folder that is or holds the project's working folder or its repo. Paths are compared
// resolved, so a link or ".." cannot point the delete elsewhere.
export function programDeleteRefusal(program: string, root = programsRoot()) {
  const resolved = (file: string) => {
    try { return fs.realpathSync(file); } catch { return undefined; }
  };
  const inside = (child: string, parent: string) => {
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

export function removeThread(program: string, task: string) {
  fs.rmSync(taskPaths(program, task).dir, { recursive: true, force: true });
}

// Closing the pane of a done thread resolves it: the user closes the tab of work they have looked
// at. A worker that works again after its done (report state progress) is not done.
export function resolvesOnClose(report: ThreadReport | undefined) {
  return report?.state === "done" && isFinished(report);
}

/** Finds a session's transcript on disk. */
export type TranscriptOf = (agent: string, session: string, cwd?: string) => string | null;

// Where a session's transcript is, once per session and run. Claude Code's are found in the
// folder's own project directory first, without reading every project directory.
export function transcriptLookup(find = sessionTranscriptPath): TranscriptOf {
  const cache = new Map<string, string | null>();
  return (agent, session, cwd) => {
    const key = `${agent}\t${session}`;
    if (cache.has(key)) return cache.get(key)!;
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

/** A session with its transcript, when that is on disk. */
type ListedSession = SessionLine & { transcript: string | null };

// How a session is resumed: by its id, or (Pi) by its transcript.
export function resumeTarget(session: ListedSession): ResolvedResumeTarget {
  return session.agent === "pi"
    ? { targetKind: "session-path", target: session.transcript! }
    : { targetKind: "session-id", target: session.session };
}

// The command that opens a session's conversation again, while its transcript is on disk.
export function resumeArgv(session: ListedSession) {
  return session.transcript ? agentResumeInvocation(session.agent, resumeTarget(session))?.argv : undefined;
}

function harnessOf(meta: TaskMeta, sessions: SessionLine[]) {
  if (sessions[0]?.agent) return sessions[0].agent;
  try {
    return meta.launchCommand ? agentNameFromLaunchCommand(meta.launchCommand) : undefined;
  } catch {
    return undefined;
  }
}

// "medium-tier-b-backend" as words: "Medium tier b backend".
export function humanizedTask(task: string) {
  const words = String(task).replace(/[-_.]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : String(task);
}

// A thread's title: the one its coordinator gave it, else what its brief says it is about, else
// its task name in words. Never an agent's first prompt ("ROLE: worker…").
export function threadTitleOf(program: string, row: TaskRow) {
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
export function derivedTitle(line: string) {
  let text = String(line || "").replace(/\s+/g, " ").trim();
  text = text.replace(/^(goal|task|objective|aim|mål|uppgift)\s*(\([^)]*\))?\s*:\s*/i, "");
  const cut = text.search(/[.!?](\s|$)|:|\s[—–]\s|\s\(|;/);
  if (cut > 0) text = text.slice(0, cut);
  const words = text.split(" ").filter(Boolean).slice(0, TITLE_WORDS);
  text = words.join(" ").replace(/[\s,.:;—–-]+$/, "").replace(/…$/, "");
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}

// A title the coordinator gives that says too much: `titleLong` and a one-line hint in its result.
export function titleWarning(title: string | undefined) {
  if (!title) return {};
  const words = String(title).trim().split(/\s+/).filter(Boolean).length;
  return words > TITLE_WORDS
    ? { titleLong: true, titleHint: `The title has ${words} words; a thread's title is 3-6 words, verb first, in the user's words.` }
    : {};
}

// A new thread is named when it starts (agents spawn, agent adopt): without --title the command
// stops, with a title made from the brief as the example to give.
export function requireTitle(params: CommandParams, brief: string, commandName: string) {
  if (params.title !== undefined) return;
  const line = String(brief || "").split("\n").map(text => text.trim().replace(/^[-*#>\s]+/, "")).find(text => text && !isRoleLine(text));
  const example = derivedTitle(line as string).split(" ").slice(0, 6).join(" ").replace(/"/g, "'") || "Fix Safari export button";
  fail(64, "titleRequired", `${commandName} needs --title, e.g. --title "${example}": verb first, 3-6 words, the user's words.`);
}

// What a new thread's task name is made from: its title, in the user's language, else its brief.
export function titleSeed(params: CommandParams, brief: string) {
  return typeof params.title === "string" && params.title.trim() ? params.title : brief;
}

// When a task's directory was last written, for a task with no time of its own.
function folderTime(dir: string) {
  try {
    const time = fs.statSync(dir).mtimeMs;
    return time > 0 ? new Date(time).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

// The tasks of a program: its directories under tasks/ that hold a brief or task.json. Anything
// else there (a folder a worker left, "_rollout") is no thread.
export function threadRows(program: string) {
  return taskRows(program).filter(row => fs.existsSync(row.files.meta) || fs.existsSync(row.files.brief));
}

// The plan a worker's agent keeps, as its pane's ACP host last saw it: how many steps are done,
// the step under way (else the next), and the whole checklist. Nothing for a pane without a host
// (an agent in its terminal: its hooks do not carry its todo list).
export function threadPlan(paneID: string, read = readPlanFile) {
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

/** One thread as `agents threads` lists it: Needs you, the Dock, the tab, the column and ⌘K read
 *  this. Where it stands, its row line, its open question and its steps are its record's; its
 *  subagents run out of sight, so nothing here is a pane's. */
export function threadEntry(program: string, row: TaskRow, transcriptOf: TranscriptOf) {
  const { meta, report, files } = row;
  const dir = recordDir(program, row.task);
  const entries = liveEntries(readRecord(dir));
  const runs = readRuns(dir);
  const sessions = readSessionLines(sessionsFile(program, row.task)).reverse()
    .map(session => ({ ...session, transcript: transcriptOf(session.agent, session.session, session.cwd) }))
    .map(session => ({ ...session, resume: resumeArgv(session) }));
  const state = threadStateOf(dir, entries, runs);
  const reportLine = report?.line ? plainLine(report.line) || undefined : undefined;
  const turn = latestTurnAgent(entries, runs);
  const harness = harnessOf(meta, sessions);
  return {
    task: row.task,
    program,
    title: threadTitleOf(program, row),
    titled: Boolean(meta.title) || undefined,
    record: true,
    state: listedState(state),
    resolvedAt: state === "resolved" ? meta.resolved || entries.filter(entry => entry.kind === "resolved").at(-1)?.at : undefined,
    createdAt: meta.createdAt,
    updatedAt: entries.at(-1)?.at || report?.updatedAt || meta.createdAt || folderTime(files.dir),
    line: rowLine(entries) ?? reportLine,
    waitingOn: waitingOnCard(entries) ?? waitingOnReport(state, report, reportLine),
    failure: failureView(recordFailure(entries, runs)),
    // How a resolved thread ended; how many times it was reported done; the reopen after its last
    // done, with who and why.
    outcome: meta.resolved && meta.outcome ? meta.outcome : undefined,
    rounds: threadRounds(report) || undefined,
    reopened: reopenView(reopenedAfterDone(report)),
    plan: stepsPlan(readSteps(dir)),
    reportState: report?.state || "started",
    outputs: report?.outputs?.length ? report.outputs : undefined,
    under: meta.parentTask || undefined,
    // The @agents_uuid of the coordinator that started it: an earlier one, when it differs from
    // the coordinator's pane now.
    parent: meta.parentUUID || undefined,
    harness,
    // The agent that ran its latest turn (its row's mark), and the run that opens that turn.
    turnAgent: turn?.agent ?? harness,
    turnRun: turn?.run,
    sessions,
    brief: fs.existsSync(files.brief) ? files.brief : undefined,
    report: fs.existsSync(files.report) ? files.report : undefined,
    summary: fs.existsSync(files.summary) ? files.summary : undefined,
  };
}

// The listing's words for a state: a thread at rest is "stopped". One its worker reported blocked
// stays blocked: its coordinator unblocks it or asks the user, so it is no "needs-you" of its own.
function listedState(state: ThreadState) {
  return state === "idle" ? "stopped" : state;
}

function waitingOnCard(entries: RecordEntry[]) {
  const card = openCard(entries);
  return card ? { kind: card.ask === "permission" ? "permission" : "question", text: card.text, since: card.at, id: card.card } : undefined;
}

// What a thread without an open card waits on the user with, as its worker's report says.
function waitingOnReport(state: ThreadState, report: ThreadReport | undefined, line: string | undefined) {
  if (state === "needs-you") return { kind: "question", text: line || "A question for you", since: report?.updatedAt };
  return undefined;
}

function failureView(failed: ReturnType<typeof recordFailure>) {
  return failed ? { outcome: failed.outcome, why: failed.why, at: failed.at } : undefined;
}

// A live step list (steps.json) in the listing's plan shape: each step a text and a status, the one
// under way current.
function stepsPlan(list: ReturnType<typeof readSteps>) {
  if (!list || list.steps.length === 0) return undefined;
  return {
    done: Math.min(list.done, list.steps.length),
    total: list.steps.length,
    current: list.done < list.steps.length ? list.done : undefined,
    steps: list.steps.map((text, index) => ({ text: String(text), status: index < list.done ? "completed" : index === list.done ? "in_progress" : "pending" })),
  };
}

function reopenView(entry: ReturnType<typeof reopenedAfterDone>) {
  return entry ? { at: entry.at, by: entry.by, line: entry.line } : undefined;
}

// The folder a path belongs to, as programs name it: its repository's top level, else itself.
export function threadFolder(cwd: string) {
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
export function folderPrograms(folder: string) {
  return programDirectories().sort().filter(program => {
    const meta = programMeta(program);
    // One the user put away is in no list but Archived.
    return meta?.folder === folder && !meta.archived;
  });
}

// A program's coordinator: the live one that leads it, and every session that led it.
export function coordinatorEntry(program: string, records: PaneRecord[], statuses: Map<string, AgentStatus>, transcriptOf: TranscriptOf, openThreads: number) {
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
export function coordinatorRecordState(program: string) {
  const dir = recordDir(program);
  if (!fs.existsSync(path.join(dir, "runs.jsonl"))) return undefined;
  const entries = liveEntries(readRecord(dir));
  if (entries.length === 0) return undefined;
  const runs = readRuns(dir);
  const state = recordState(entries, runs);
  return {
    state: listedState(state),
    waitingOn: waitingOnCard(entries),
    failure: failureView(state === "failed" ? recordFailure(entries, runs) : undefined),
  };
}

export function programThreads(program: string, records: PaneRecord[], statuses: Map<string, AgentStatus>, transcriptOf: TranscriptOf) {
  const threads = threadRows(program).map(row => threadEntry(program, row, transcriptOf));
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

// What `agents threads --cwd <folder>` prints: every thread of the folder's programs.
export function listThreads(cwd: string, options: { transcriptOf?: TranscriptOf } = {}) {
  const folder = threadFolder(cwd);
  const strict = coordinationPaneRecords({ strict: true });
  const records = strict || [];
  recordCoordinatorFolders(records);
  const programs = folderPrograms(folder);
  const watched = records.filter(record => programs.includes(record.program) && record.role === "coordinator").map(record => record.paneID);
  const statuses = agentStatuses(watched);
  const transcriptOf = options.transcriptOf || transcriptLookup();
  return {
    folder,
    // Without tmux no coordinator's pane is known.
    tmux: Boolean(strict),
    programs: programs.map(program => programThreads(program, records, statuses, transcriptOf)),
  };
}

/** What a coordinator reads a thread's rest by besides its line: how its last post ends. Nothing
 *  when the line says it already. */
function postEndNote(entries: RecordEntry[], said: string) {
  const end = lastPostEnd(entries);
  return end && !said.includes(end.replace(/\.$/, "")) ? `its last post ends: "${end}"` : undefined;
}

/** The most resting threads a done wake names. */
const RESTING_SHOWN = 5;

/**
 * What a coordinator is told with a thread's done: its other open threads that ended their turn
 * without being done, each with what it last said. A thread that waited for this one's work rests
 * until a message reaches it, and only its coordinator can send one. The wake once named the done
 * thread alone: the coordinator ended its turn quietly, and the thread that had said it waited for
 * a file stood still with the file in place (seen in a test run, 2026-12-22). From the records
 * alone, as the digest. Those that wait on the user or on the coordinator's answer are left out:
 * each has its own way on.
 */
export function restingThreadsLine(program: string, doneTask: string) {
  const under = readJSON<TaskMeta>(taskPaths(program, doneTask).meta, {}).parentTask;
  const questions = questionsByTask(program);
  const resting = [];
  for (const row of threadRows(program)) {
    if (row.task === doneTask || row.meta.resolved || row.meta.parentTask !== under) continue;
    const dir = recordDir(program, row.task);
    const entries = liveEntries(readRecord(dir));
    const state = threadStateOf(dir, entries);
    if (state !== "idle" && state !== "blocked") continue;
    // One that has not begun its first turn does not rest: its brief is on its way.
    if (!entries.some(entry => entry.kind === "turn" && entry.phase === "end")) continue;
    if (openCard(entries) || (questions.get(row.task) || []).some(question => question.state === "open")) continue;
    const last = entries.filter(entry => entry.kind === "post" || entry.kind === "report").at(-1);
    const said = last && "text" in last ? oneLine(plainLine(String(last.text)), 300) : "";
    const ends = postEndNote(entries, said);
    resting.push({ at: entries.at(-1)?.at ?? "", line: `- ${row.task} "${oneLine(threadTitleOf(program, row), 80)}"${said ? `, last said: "${said}"` : ""}${ends ? `; ${ends}` : ""}` });
  }
  if (resting.length === 0) return undefined;
  const shown = resting.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, RESTING_SHOWN);
  const more = resting.length > shown.length ? `\n(and ${resting.length - shown.length} more: agents status --overview)` : "";
  return `Open threads at rest, not done:\n${shown.map(item => item.line).join("\n")}${more}\nNone of them goes on by itself. If one waited for this work, tell it now: ${shellQuote(sharedCLIPath())} send --to <task> "<what is ready>". If one's goal is met and it waits on nothing, not on the user's answer either: agents resolve <task> --done "<what it delivered>".`;
}

/** What a done wake asks of the project's coordinator (Peter, 2026-12-27): the worker knows its own
 *  brief, only the coordinator knows the whole, so it holds the result against that before the user
 *  has it for finished. It is awake anyway, and says nothing to the thread when nothing is missing.
 *  Not for a sub-worker's done: that goes to the worker that leads it, which knows only its task. */
export function wholeCheckLine(program: string, doneTask: string) {
  if (readJSON<TaskMeta>(taskPaths(program, doneTask).meta, {}).parentTask) return undefined;
  return `Check it against its brief and, from what you already know, against the project as a whole: the user's latest decisions, the project's rules, the other threads' work. Only when something is missing or conflicts, tell it what and why: ${shellQuote(sharedCLIPath())} send --to ${doneTask} "<what is missing>"; it goes on and reports again. Otherwise send it nothing.`;
}

/** The most done threads a done wake names. */
const SETTLED_SHOWN = 8;
/** One done less long ago than this is in its coordinator's hands already. */
const SETTLED_AFTER_MS = 60 * 60 * 1000;

/**
 * What a coordinator is told with a thread's done: the threads done before it that are still open,
 * longest at rest first. A done one stays open while it waits on a review, a merge or a deploy, and
 * nothing told its coordinator when that was over, so finished threads filled Idle for days
 * (Peter, 2026-12-22). It rides on a wake that comes anyway; which of them end is the
 * coordinator's call, so each comes with how its last post ends: what it waits on stands there more
 * often than in its report. One with an open question to the user is left out.
 */
export function settledThreadsLine(program: string, doneTask: string, now = Date.now()) {
  const under = readJSON<TaskMeta>(taskPaths(program, doneTask).meta, {}).parentTask;
  const settled = [];
  for (const row of threadRows(program)) {
    if (row.task === doneTask || row.meta.resolved || row.meta.parentTask !== under) continue;
    const dir = recordDir(program, row.task);
    const entries = liveEntries(readRecord(dir));
    if (threadStateOf(dir, entries) !== "done" || openCard(entries)) continue;
    const at = entries.at(-1)?.at ?? row.report?.updatedAt ?? "";
    if (!(now - Date.parse(at) >= SETTLED_AFTER_MS)) continue;
    const said = rowLine(entries) ?? (row.report?.line ? plainLine(row.report.line) : "");
    const ends = postEndNote(entries, said);
    settled.push({ at, line: `- ${row.task} "${oneLine(threadTitleOf(program, row), 80)}", ${at.slice(0, 10)}${said ? `: ${oneLine(said, 100)}` : ""}${ends ? ` (${ends})` : ""}` });
  }
  if (settled.length === 0) return undefined;
  const shown = settled.sort((a, b) => a.at.localeCompare(b.at)).slice(0, SETTLED_SHOWN);
  const more = settled.length > shown.length ? `\n(and ${settled.length - shown.length} more: agents status --overview)` : "";
  return `Done earlier, still open:\n${shown.map(item => item.line).join("\n")}${more}\nResolve each that waits on nothing now: ${shellQuote(sharedCLIPath())} resolve <task>... Leave one that waits on the user (a question or a choice its last post gives them counts, also when its report leaves it out), a review, a merge or a deploy, or holds unpushed work.`;
}

/** The most threads the digest names: a coordinator with more open is told how many are left out. */
export const DIGEST_THREADS = 30;

/** The digest's groups, in the order it gives them: what the user must act on first, as a status
 *  post gives them last (Peter, 2026-12-18: done, in progress, waiting on you). */
const DIGEST_GROUPS = [
  ["waiting", "Waiting on the user"],
  ["asks-you", "Asking you"],
  ["blocked", "Blocked, yours to unblock (ask the user only what only they can do)"],
  ["failed", "Failed"],
  ["working", "Working"],
  ["done", "Done, still open (resolve each that waits on nothing; a question or a choice in its last post waits on the user)"],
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
export function threadsDigest(program: string) {
  const items = [];
  const questions = questionsByTask(program);
  for (const row of threadRows(program)) {
    if (row.meta.resolved) continue;
    const dir = recordDir(program, row.task);
    const entries = liveEntries(readRecord(dir));
    const state = threadStateOf(dir, entries);
    if (state === "resolved") continue;
    const card = openCard(entries);
    const asking = (questions.get(row.task) || []).filter(question => question.state === "open" && question.to !== "user").at(-1);
    const post = entries.filter(entry => entry.kind === "post").at(-1);
    const line = rowLine(entries) ?? (row.report?.line ? plainLine(row.report.line) : undefined);
    const said = card
      ? `asks the user: "${oneLine(plainLine(card.text), 160)}"`
      : asking
        ? `asks you: "${oneLine(plainLine(asking.text), 160)}" (answer: agents send "<answer>" --to ${row.task} --reply-to ${asking.id})`
        : [state === "blocked" ? "blocked" : undefined, line?.replace(/\.$/, ""), post ? `last post ${String(post.at).slice(0, 16).replace("T", " ")}` : undefined].filter(Boolean).join("; ");
    // The done ones it is asked to go through.
    const ends = state === "done" && !card && !asking ? postEndNote(entries, said) : undefined;
    const group = card || state === "needs-you" ? "waiting"
      : asking ? "asks-you"
      : state === "blocked" ? "blocked"
      : state === "failed" || state === "working" || state === "done" ? state
      : "idle";
    items.push({ group, at: entries.at(-1)?.at ?? row.meta.createdAt ?? "", line: `- ${row.task} "${oneLine(threadTitleOf(program, row), 80)}"${said ? `: ${oneLine(said, 260)}` : ""}${ends ? `; ${ends}` : ""}` });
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
