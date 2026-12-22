// agent promote, protocol, adopt and respawn.

import { appControlSkillDirectory } from "./self.js";
import fs from "node:fs";
import { requestID } from "./app-socket.js";
import { asHint, coordinatorCLIName, ensureSharedCLI } from "./briefs.js";
import { programNotes, protocolFile, protocolText } from "./coordinator.js";
import { shellQuote } from "./launch.js";
import { fail } from "./output.js";
import { localPaneRef, runTMux } from "./panes.js";
import { coordinatorProgram, ensurePaneUUID, ownCoordinationRecord, programLanguage, readJSON, recordedCoordinatorProgram, taskPaths } from "./program.js";
import type { CommandOf, TaskMeta } from "./types.js";

// The protocol again, for a coordinator that lost it: a hook after a compaction prints it.
export async function runAgentProtocol(command: CommandOf<"agent-protocol">) {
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

export async function runAgentRespawn(command: CommandOf<"agent-respawn">) {
  const params = command.params;
  const own = ownCoordinationRecord(params, "agents respawn");
  const program = params.program || own.program;
  if (!program) fail(2, "noProgram", "This pane belongs to no program; pass --program.");
  const files = taskPaths(program, command.task);
  const meta = readJSON<TaskMeta | undefined>(files.meta, undefined);
  if (!meta || !fs.existsSync(files.brief)) fail(2, "taskUnavailable", `No brief for task '${command.task}' in ${program}.`);
  if (params["dry-run"]) return { id: requestID("cli"), ok: true, result: { program, task: command.task, dryRun: true } };
  // A thread's subagent runs in the project's agents' home (threads rework): the one that runs
  // rests, and a new one starts there from the record.
  const { restSubagent, runningSubagent, startSubagent, whileStarting } = await import("./home.js");
  const { freshPrompt, recordAgent } = await import("./record-send.js");
  const { enqueueMessage } = await import("./messages.js");
  const { ensureSupervisor } = await import("./supervisor-control.js");
  const why = typeof params.why === "string" && params.why.trim() ? params.why.trim().slice(0, 300) : undefined;
  if (runningSubagent(program, command.task) && !params.replace) fail(2, "taskRunning", `Task '${command.task}' has a running subagent. Pass --replace to start another in its place.`);
  // What starts is what the user chose for the thread, as for every other start: an agent or a
  // model named here is not followed, and the result says so (namedAgentNote).
  const { namedAgentNote } = await import("./agent-settings.js");
  const note = namedAgentNote(program, command.task, { agent: params.profile || params["launch-command"], model: params.model });
  const launch = recordAgent(program, command.task);
  const started = whileStarting(program, command.task, () => {
    restSubagent(program, command.task, why ? `replaced: ${why}` : "replaced");
    return startSubagent(program, command.task, { command: launch, agent: launch.split(/\s+/)[0], start: "replaced", why: why || "its coordinator started it again" });
  });
  const uuid = runTMux(["show-options", "-p", "-v", "-t", started.pane, "@agents_uuid"]);
  if (uuid) enqueueMessage(program, uuid, freshPrompt(program, command.task), "Your start", undefined, { lines: true, event: { kind: "start", thread: command.task } });
  ensureSupervisor(program);
  return { id: requestID("cli"), ok: true, result: { program, task: command.task, run: started.run, home: started.home, agent: launch.split(/\s+/)[0], ...(note ? { note } : {}) } };
}

// Reminders and watches. They live as files in <program>/.watches, so the supervisor (which
// stays alive while there are any) can act on them after a restart, and each ends with one
// self-contained <agents-event> line for the agent that asked.
