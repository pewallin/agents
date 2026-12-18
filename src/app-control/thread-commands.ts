// @ts-nocheck
// agents resolve, agents reopen and agents remove: a thread is finished, taken up again, or taken
// out of the list.

import fs from "node:fs";
import path from "node:path";
import { readToken, requestAppControl, requestID } from "./app-socket.js";
import { threadTitle, writeStatusFile, writeTaskReport } from "./briefs.js";
import { paneApprovals, withApprovals } from "./approvals.js";
import { agentNameFromLaunchCommand, normalizeAgentName, shellQuote, splitShellWords } from "./launch.js";
import { fail } from "./output.js";
import { localPaneRef, resolveLocalSourcePane, runTMux, runTMuxRequired, setPaneOption, tmuxPaneOption } from "./panes.js";
import { coordinationPaneRecords, coordinatorLeads, notifyApp, ownCoordinationRecord, programMeta, programName, readJSON, setProgramName, taskPaths, writeFileAtomic } from "./program.js";
import { requireUserAct } from "./send.js";
import { runAgentRespawn } from "./promote.js";
import { closeOpenQuestions, closeUserQuestions } from "./questions.js";
import { closedReportState, closerOf, recordReopen } from "./report.js";
import { runAgentSpawn } from "./spawn.js";
import { isWorkerRecord } from "./spawn-support.js";
import { coordinatorsFile, isFinished, markResolved, notDoneReason, markUnresolved, readSessionLines, programDeleteRefusal, removeProgram, removeThread, reopenStep, resumeTarget, sessionsFile, threadRows, titleWarning, transcriptLookup, updateTaskMeta } from "./threads.js";
import { agentResumeInvocation } from "../resume.js";
import { oneLine } from "./processes.js";
import { lookUpPane } from "./pane-lookup.js";

// The program a thread command acts on: --program (the app names it), else the program of the
// agent that runs the command.
function commandProgram(params, commandName) {
  if (params.program) return { program: path.resolve(params.program) };
  const own = ownCoordinationRecord(params, commandName);
  if (!own.program) fail(2, "noProgram", "This pane belongs to no program; pass --program.");
  return { program: own.program, own };
}

function knownTask(program, task) {
  const files = taskPaths(program, task);
  if (!fs.existsSync(files.meta)) fail(2, "taskUnavailable", `No task '${task}' in ${program}.`);
  return files;
}

// How a thread ends (B1): done, dropped with a line on why, or replaced by another thread. A done
// thread resolves as done; an unfinished one only with --dropped or --replaced-by.
export function resolveOutcome(program, task, params, who) {
  const report = readJSON(taskPaths(program, task).reportJSON, undefined);
  if (params["replaced-by"] !== undefined) {
    const by = String(params["replaced-by"]);
    if (by === task) fail(64, "usage", "agents resolve --replaced-by names another thread.");
    knownTask(program, by);
    return { kind: "replaced", by, who };
  }
  if (params.dropped !== undefined) return { kind: "dropped", why: params.dropped === true ? undefined : String(params.dropped), who };
  if (isFinished(report)) return { kind: "done", who };
  // A coordinator that judges the goal met has the thread report it: a done comes from its worker.
  fail(2, "outcomeRequired", `${task} is not done. ${notDoneReason(report)} If its goal is met, have it report done: agents send --to ${task} "<what is met; report done if nothing is left>", then resolve it. If it is not wanted any more (the user's call), end it with agents resolve ${task} --dropped "<why>", or --replaced-by <task>. Closing its pane (agents close) keeps it open instead.`, { task });
}

// A sub-worker ends with the thread it was part of: done with a done one, dropped otherwise.
function subWorkerOutcome(outcome, task) {
  return { kind: outcome.kind === "done" ? "done" : "dropped", why: `part of ${task}`, who: outcome.who };
}

// Marks threads resolved, each with its outcome; a thread that still has a pane is closed with it
// (and its sub-workers). The coordinator resolves a thread itself when nothing is left for anyone;
// the page shows it quietly, and a message or event for it opens it again (Peter, 2026-12-04: no
// card asking the user to close it).
export async function runAgentResolve(command) {
  const params = command.params;
  const { program, own } = commandProgram(params, "agents resolve");
  for (const task of command.tasks) knownTask(program, task);
  const who = closerOf(own);
  const outcomes = new Map(command.tasks.map(task => [task, resolveOutcome(program, task, params, who)]));
  const records = coordinationPaneRecords().filter(record => record.program === program && isWorkerRecord(record));
  const closed = [];
  const { isHomeSubagentPane } = await import("./home.js");
  for (const task of command.tasks) {
    const record = records.find(candidate => candidate.task === task);
    const panes = record
      ? [record, ...records.filter(candidate => record.uuid && candidate.parent === record.uuid)]
      : [];
    for (const pane of panes) {
      const files = taskPaths(program, pane.task);
      const report = readJSON(files.reportJSON, { task: pane.task, line: "Closed without a report.", outputs: [], history: [] });
      if (report.state !== "done") {
        report.state = closedReportState(report);
        report.updatedAt = new Date().toISOString();
        report.history = [...(report.history || []), { at: report.updatedAt, state: report.state, line: "Resolved; its pane was closed.", by: "coordinator" }].slice(-50);
        writeTaskReport(files, report);
      }
      closeOpenQuestions(program, pane.uuid, "its thread was resolved");
      closeUserQuestions(program, pane.task, "its thread was resolved");
      // A subagent in the agents' home finishes the turn it is in (its last post, the end of its
      // turn), then rests: its supervisor rests a resolved thread's agent (home.ts homeTick).
      if (!isHomeSubagentPane(pane.paneID)) runTMuxRequired(["kill-pane", "-t", pane.paneID], "tmux kill-pane");
      closed.push(pane.task);
      markResolved(program, pane.task, undefined, pane.task === task ? outcomes.get(task) : subWorkerOutcome(outcomes.get(task), task));
      notifyApp(pane.sessionName);
    }
    closeUserQuestions(program, task, "its thread was resolved");
    markResolved(program, task, undefined, outcomes.get(task));
  }
  writeStatusFile(program);
  return {
    id: requestID("cli"),
    ok: true,
    result: {
      program,
      resolved: command.tasks,
      outcomes: Object.fromEntries(outcomes),
      closed: closed.length ? closed : undefined,
      next: who === "coordinator" ? `Move any lasting fact from ${command.tasks.length === 1 ? "its report" : "their reports"} into MEMORY.md or the repository's document it belongs in, then take ${command.tasks.join(", ")} out of Current state in MEMORY.md. A report.md is history: never the only place a lasting fact is written, and not what MEMORY.md points to.` : undefined,
    },
  };
}

// Ends a program's agents: its coordinator and its threads, parked ones too. Only its agents: other
// panes of the coordinator's session inherit its program too.
function stopAgents(program) {
  const agents = coordinationPaneRecords().filter(record => record.program === program && !record.dead
    && (isWorkerRecord(record) || (record.role === "coordinator" && !record.task)));
  for (const record of agents) runTMuxRequired(["kill-pane", "-t", record.paneID], "tmux kill-pane");
  return agents;
}

// Archives a project (Projects in the column, D4): its agents stop and it is out of every list but
// Archived; its memory, threads and conversations stay. `--undo` lists it again. The user's alone,
// from the app.
export async function runAgentArchive(command) {
  const params = command.params;
  await requireUserAct();
  if (!params.program || params.program === true) fail(64, "usage", "agents archive needs --program <dir>.");
  const program = path.resolve(String(params.program));
  const meta = programMeta(program);
  if (!meta) fail(2, "programUnavailable", `No program ${program}.`);
  const { archived: was, ...rest } = meta;
  const archived = !params.undo;
  // Marked first: what watches the project is told of one that is put away, not of one that lost its agents.
  if (Boolean(was) !== archived) writeFileAtomic(path.join(program, "program.json"), `${JSON.stringify(archived ? { ...rest, archived: true } : rest, null, 2)}\n`);
  const stopped = archived ? stopAgents(program) : [];
  if (archived) writeStatusFile(program);
  return { id: requestID("cli"), ok: true, result: { program, name: programName(program), archived, stopped: stopped.length || undefined } };
}

// Deletes threads, or with no task a whole program (removeProgram, removeThread). Nothing live is
// removed: a thread with a pane is resolved first, a program is removed once no coordinator leads
// it and none of its threads has a pane. A whole program is named only by --program, never by the
// pane that runs the command.
export async function runAgentRemove(command) {
  const params = command.params;
  if (command.tasks.length === 0 && !params.program) fail(64, "usage", "agents remove needs task names, or --program <dir> to remove a whole program.");
  const { program } = commandProgram(params, "agents remove");
  if (!fs.existsSync(program)) fail(2, "programUnavailable", `No program ${program}.`);
  for (const task of command.tasks) knownTask(program, task);
  // A whole program goes only when it is an archived project's own folder under the projects
  // folder; the check comes before any agent stops.
  if (command.tasks.length === 0) {
    const refusal = programDeleteRefusal(program);
    if (refusal) fail(2, refusal.code, refusal.message);
  }
  let records = coordinationPaneRecords().filter(record => record.program === program);
  // Delete Project (the user's, from the app): its agents stop first, the coordinator and its
  // threads, parked ones too; a parked session goes with its last window.
  if (params.stop && command.tasks.length === 0) {
    stopAgents(program);
    records = [];
  }
  const workers = records.filter(isWorkerRecord);
  const tasks = command.tasks.length ? command.tasks : threadRows(program).map(row => row.task);
  const live = workers.filter(record => tasks.includes(record.task));
  if (live.length) {
    fail(2, "threadLive", `${live.map(record => `${record.task} (pane ${localPaneRef(record.paneID)})`).join(", ")} still ${live.length === 1 ? "has its pane" : "have their panes"}; resolve ${live.length === 1 ? "it" : "them"} first.`);
  }
  if (command.tasks.length === 0) {
    const lead = records.find(coordinatorLeads);
    if (lead) fail(2, "programLed", `The coordinator in pane ${localPaneRef(lead.paneID)} still leads ${programName(program)}; close its pane first.`);
    const name = programName(program);
    removeProgram(fs.realpathSync(program));
    return { id: requestID("cli"), ok: true, result: { program, name, removed: "program", threads: tasks.length } };
  }
  for (const task of command.tasks) removeThread(program, task);
  writeStatusFile(program);
  for (const record of records) notifyApp(record.sessionName);
  return { id: requestID("cli"), ok: true, result: { program, removed: "threads", threads: command.tasks } };
}

// Names a thread in the user's words: task.json's title, and the title its live pane shows. Any
// thread of the program, open or resolved.
export function setThreadTitle(program, task, title) {
  updateTaskMeta(program, task, meta => ({ ...meta, title }));
  const record = coordinationPaneRecords().find(candidate => candidate.program === program && candidate.task === task && isWorkerRecord(candidate));
  if (record) {
    setPaneOption(localPaneRef(record.paneID), "@agents_title", title);
    notifyApp(record.sessionName);
  }
  return record;
}

export async function runAgentTitle(command) {
  const params = command.params;
  const { program } = commandProgram(params, "agents title");
  knownTask(program, command.task);
  const title = threadTitle(command.title);
  const record = setThreadTitle(program, command.task, title);
  return { id: requestID("cli"), ok: true, result: { program, task: command.task, title, pane: record ? localPaneRef(record.paneID) : undefined, ...titleWarning(title) } };
}

// Which thread the pane the user names is (agents pane %27): the thread, or that it is none.
export function runAgentPane(command) {
  const { program } = commandProgram(command.params, "agents pane");
  return { id: requestID("cli"), ok: true, result: lookUpPane(program, command.pane) };
}

// A program's name in the user's words, 2-4 words from their goal ("Security triage").
export function programNameOf(text) {
  const name = String(text || "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (!name) fail(64, "usage", "agents name needs a name, e.g. agent name \"Security triage\".");
  return name;
}

export async function runAgentName(command) {
  const params = command.params;
  const { program } = commandProgram(params, "agents name");
  const name = programNameOf(command.name);
  setProgramName(program, name);
  for (const record of coordinationPaneRecords().filter(candidate => candidate.program === program)) notifyApp(record.sessionName);
  const words = name.split(" ").length;
  return { id: requestID("cli"), ok: true, result: { program, name, ...(words > 4 ? { nameLong: true, nameHint: `The name has ${words} words; a program's name is 2-4 words from the user's goal.` } : {}) } };
}

/** The agent a launch command starts, if it names one. */
function agentOfLaunch(line) {
  try {
    return normalizeAgentName(agentNameFromLaunchCommand(line));
  } catch {
    return undefined;
  }
}

/** What a coordinator's page says of a conversation that could not be gone on with. */
const NEW_CONVERSATION_NOTICE = "The earlier conversation could not be resumed; this is a new one";

// The pane a reopened thread's new tab opens beside: the coordinator that leads the program, else
// the agent (or the app's active pane, --pane) that runs the command.
function reopenParent(program, params, records) {
  const lead = records.find(record => record.program === program && coordinatorLeads(record));
  if (lead) return lead;
  const pane = resolveLocalSourcePane(params, "agents reopen");
  const own = records.find(record => localPaneRef(record.paneID) === pane);
  if (!own) fail(2, "paneUnavailable", `Could not find pane '${pane}' in local tmux.`);
  return own;
}

// Reopens a thread without a pane, by the step `agents threads` shows for it: resume its latest
// session whose transcript is on disk, else start a worker again on its brief and report (agent
// respawn), else nothing to start: the brief and report are there to read. Every step makes the
// thread open again.
export async function runAgentReopen(command, currentSocketPath) {
  const params = command.params;
  if (params.coordinator) fail(64, "usage", "A project opens from the app's picker; its coordinator starts when someone writes to it.");
  const { program, own } = commandProgram(params, "agents reopen");
  const files = knownTask(program, command.task);
  // --title names the thread as it opens again.
  if (params.title !== undefined && !params["dry-run"]) setThreadTitle(program, command.task, threadTitle(params.title));
  const meta = readJSON(files.meta, {});
  const records = coordinationPaneRecords();
  const live = records.find(record => record.program === program && record.task === command.task && isWorkerRecord(record));
  // A done thread taken up again says so, with who and why; its done stays as an earlier round.
  if (!params["dry-run"] && (meta.resolved || isFinished(readJSON(files.reportJSON, undefined)))) {
    const who = closerOf(own);
    const why = oneLine(command.why || "", 300);
    recordReopen(program, command.task, who, why ? `Reopened by ${who}: ${why}` : `Reopened by ${who}.`);
  }
  if (!params["dry-run"]) markUnresolved(program, command.task);
  // A thread's subagent starts in the project's agents' home when someone writes to it next
  // (threads rework): reopening starts nothing by itself.
  return { id: requestID("cli"), ok: true, result: { program, task: command.task, step: "reopened", dryRun: params["dry-run"] || undefined, next: `It starts when you send it the work: agent send --to ${command.task} "<what to do>".` } };
}

