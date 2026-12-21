// @ts-nocheck
// agent promote, protocol, adopt and respawn.

import { appControlSkillDirectory } from "./self.js";
import fs from "node:fs";
import path from "node:path";
import { agentSessionFile } from "./agent-state.js";
import { requestID } from "./app-socket.js";
import { asHint, coordinatorCLIName, coordinatorLanguage, ensureSharedCLI, languageSentence, threadTitle, writeBrief, writeStatusFile, writeTaskMeta, writeTaskReport, briefWarning, workerGuidePath } from "./briefs.js";
import { coordinatorToTakeOver, giveCoordinatorBackground, goneCoordinators, inheritCoordinatorBackground, programNotes, protocolFile, protocolText, skillFile, starterContext, takeOver, userInstructions, userInstructionsPath, waitForSpawnedRecord } from "./coordinator.js";
import { shellQuote } from "./launch.js";
import { enqueueMessage } from "./messages.js";
import { fail, usage } from "./output.js";
import { localPaneRef, paneIDFromRef, runTMux, runTMuxRequired, setPaneOption, tmuxPaneOption } from "./panes.js";
import { paneRunsAgent } from "./processes.js";
import { coordinationPaneRecords, coordinatorProgram, ensurePaneUUID, folderCoordinator, notifyApp, ownCoordinationRecord, programLanguage, programMeta, programName, readJSON, recordedCoordinatorProgram, setProgramLanguage, setProgramName, taskPaths, uniqueTaskName, writeFileAtomic } from "./program.js";
import { appendThreadMessage } from "./conversation.js";
import { requireUserAct } from "./send.js";
import { giveGoal, goalOnItsWay, keptGoal } from "./taken.js";
import { COORDINATOR_SKILLS_OPTION } from "../session-log-pane.js";
import { closeOpenQuestions } from "./questions.js";
import { closedReportState } from "./report.js";
import { runAgentSpawn } from "./spawn.js";
import { noteSubWorker, subWorkerLead } from "./spawn-support.js";
import { deliverQueuedNow } from "./steer.js";
import { agentStatuses, ensureSupervisor } from "./supervisor-control.js";
import { readSessionLines, recordCoordinatorSession, requireTitle, sessionsFile, titleSeed, threadRows, threadsEpoch, titleWarning, transcriptLookup } from "./threads.js";


// What an agent the app makes coordinator reads first (agent promote --tell), as Markdown: what
// the role is, the steps before it answers the user, then where things are. Its prompt shows only
// "Coordinator of “<name>”" and the file. `start`: "fresh" (started as coordinator, or in a
// coordinator's pane in place of the agent before it: it knows only what the program holds),
// "promoted" (mid-conversation: it keeps what it knows and writes it down first) or "carry-on"
// (mid-conversation, in a program coordinated before).
export function coordinatorStartMessage({ name, program, protocol, context, memoryFile, cli, hint, skill, instructions, start, steps = [] }) {
  const fresh = start === "fresh";
  const first = [
    `Read the coordinator protocol at ${protocol} and follow it${fresh ? "" : " from now on"}.`,
    start === "promoted"
      ? `Write what you know so far to ${context} and ${memoryFile}.`
      : start === "carry-on"
        ? `Add to ${memoryFile} only what you know that it does not say yet.`
        : "",
    ...steps.map(step => String(step || "").trim()),
  ].filter(Boolean);
  return [
    `**You are ${fresh ? "" : "now also "}the coordinator of this work: “${name}”.** You hand the user's work to worker agents, one thread each, follow their reports and tell the user what they need to know; the workers do the work, you do not.${fresh ? "" : " Keep all you know and keep answering the user in the language you have been using."}`,
    "First:",
    first.map((step, index) => `${index + 1}. ${step}`).join("\n"),
    [
      `- Program directory: ${program}`,
      `- The CLI: ${cli}. ${hint}`,
      skill ? `- Everything else the CLI does in the app: ${skill}` : "",
      instructions ? `- The user's own instructions: ${instructions}; follow them too.` : "",
    ].filter(Boolean).join("\n"),
  ].join("\n\n");
}

// The protocol again, for a coordinator that lost it: a hook after a compaction prints it.
export async function runAgentProtocol(command) {
  const record = ownCoordinationRecord(command.params, "agents protocol");
  const protocol = protocolFile();
  if (!protocol) fail(1, "protocolUnavailable", `The agents-coordinator skill's coordinator.md is missing beside ${appControlSkillDirectory() || "the app's skill"}; reinstall the skills.`);
  if (record.role !== "coordinator") {
    return { id: requestID("cli"), ok: true, result: { pane: localPaneRef(record.paneID), role: record.role || null } };
  }
  const program = recordedCoordinatorProgram(record) || coordinatorProgram(record);
  const cli = ensureSharedCLI();
  const language = programLanguage(program);
  const notes = programNotes(program).files.filter(file => /\/(MEMORY|CONTEXT)\.md$/.test(file));
  const lead = `You are the coordinator of this work in tmux pane ${record.paneID}; your context was compacted, so here is your protocol again. Run the CLI as ${shellQuote(cli)}. ${asHint(coordinatorCLIName(ensurePaneUUID(record)))}${language ? ` Give your workers --language ${language}.` : ""}${notes.length ? ` What you or a coordinator before you kept is in ${notes.join(" and ")}; read it before you act.` : ""}`;
  return {
    id: requestID("cli"),
    ok: true,
    result: { pane: localPaneRef(record.paneID), role: "coordinator", program, protocolFile: protocol, text: `${lead}\n\n${protocolText(protocol, program, cli)}` },
  };
}



export async function runAgentRespawn(command) {
  const params = command.params;
  const own = ownCoordinationRecord(params, "agents respawn");
  const program = params.program || own.program;
  if (!program) fail(2, "noProgram", "This pane belongs to no program; pass --program.");
  const files = taskPaths(program, command.task);
  const meta = readJSON(files.meta, undefined);
  if (!meta || !fs.existsSync(files.brief)) fail(2, "taskUnavailable", `No brief for task '${command.task}' in ${program}.`);
  if (params["dry-run"]) return { id: requestID("cli"), ok: true, result: { program, task: command.task, dryRun: true } };
  // A thread's subagent runs in the project's agents' home (threads rework): the one that runs
  // rests, and a new one starts there from the record.
  const { restSubagent, runningSubagent, startSubagent } = await import("./home.js");
  const { freshPrompt, recordAgent } = await import("./record-send.js");
  const { enqueueMessage } = await import("./messages.js");
  const { ensureSupervisor } = await import("./supervisor-control.js");
  const why = typeof params.why === "string" && params.why.trim() ? params.why.trim().slice(0, 300) : undefined;
  if (runningSubagent(program, command.task)) {
    if (!params.replace) fail(2, "taskRunning", `Task '${command.task}' has a running subagent. Pass --replace to start another in its place.`);
    restSubagent(program, command.task, why ? `replaced: ${why}` : "replaced");
  }
  // An agent or model named here is the thread's own choice from now on (nameThreadAgent): what
  // starts is what its settings say, as for every other start.
  const { nameThreadAgent } = await import("./agent-settings.js");
  const { agentProfile } = await import("./launch.js");
  const profile = typeof params.profile === "string" && params.profile ? agentProfile(params.profile) : undefined;
  nameThreadAgent(program, command.task, { agent: profile?.command || params["launch-command"], model: params.model });
  const launch = recordAgent(program, command.task);
  const started = startSubagent(program, command.task, { command: launch, agent: launch.split(/\s+/)[0], start: "replaced", why: why || "its coordinator started it again" });
  const uuid = runTMux(["show-options", "-p", "-v", "-t", started.pane, "@agents_uuid"]);
  if (uuid) enqueueMessage(program, uuid, freshPrompt(program, command.task), "Your start", undefined, { lines: true, event: { kind: "start", thread: command.task } });
  ensureSupervisor(program);
  return { id: requestID("cli"), ok: true, result: { program, task: command.task, run: started.run, home: started.home } };
}

export function respawnMarker(program, task) {
  return path.join(taskPaths(program, task).dir, ".respawning");
}

export function isRespawning(program, task) {
  try {
    return Date.now() - fs.statSync(respawnMarker(program, task)).mtimeMs < 120000;
  } catch {
    return false;
  }
}

// Reminders and watches. They live as files in <program>/.watches, so the supervisor (which
// stays alive while there are any) can act on them after a restart, and each ends with one
// self-contained <agents-event> line for the agent that asked.
