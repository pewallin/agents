// @ts-nocheck
import { inHome, startSubagent } from "./home.js";
import { freshPrompt, recordAgent } from "./record-send.js";
import { appendEntry, recordDir } from "./record.js";
import { effectiveSettings, namedAgentNote } from "./agent-settings.js";
// agents spawn.

import fs from "node:fs";
import path from "node:path";
import { readAgentStateForPane } from "./agent-state.js";
import { readToken, requestAppControl, requestID } from "./app-socket.js";
import { coordinatorLanguage, ensureSharedCLI, threadTitle, workerPrompt, writeBrief, writeTaskMeta, briefWarning } from "./briefs.js";
import { requireTitle, titleSeed } from "./threads.js";
import { inheritCoordinatorBackground } from "./coordinator.js";
import { paneApprovals, withApprovals } from "./approvals.js";
import { agentLaunch, agentNameFromLaunchCommand, agentProfile, assertOK, buildNewAgentArgv, controlHasArgument, normalizeAgentName, renderLaunchCommand } from "./launch.js";
import { fail, setFailureContext, usage } from "./output.js";
import { canonicalSourcePaneRecord, localPaneRef, paneIDFromRef, resolveLocalSourcePane, runTMux, setPaneOption, tmuxPaneOption } from "./panes.js";
import { enqueueMessage } from "./messages.js";
import { createPaneThroughApp, waitForExecutableShell, waitForPaneAddressable } from "./placement.js";
import { coordinationPaneRecords, coordinatorProgram, ensurePaneUUID, notifyApp, readJSON, resolveCoordinatorProgram, taskPaths, uniqueTaskName, waitForPaneUUID, workspaceWindowID } from "./program.js";
import { respawnMarker } from "./promote.js";
import { SESSION_HOW_OPTION } from "../session-log-pane.js";
import { acpPromptSupported, acquireSpawnLock, briefInViewLaunch, failStartup, noteSubWorker, paneProcesses, spawnRecovery, spawnSummary, startupWaitMs, subWorkerLead, watchAgentStartup } from "./spawn-support.js";
import { ensureSupervisor } from "./supervisor-control.js";

export async function runAgentSpawn(command, currentSocketPath) {
  const params = command.params;
  const requestedPlacement = (params.placement || "auto").toLowerCase();
  const axis = (params.axis || "horizontal").toLowerCase();
  if (!["auto", "split", "tab"].includes(requestedPlacement)) {
    fail(64, "usage", "agents spawn --placement must be 'auto', 'split' or 'tab'.");
  }
  if (!["horizontal", "vertical"].includes(axis)) {
    fail(64, "usage", "agents spawn --axis must be 'horizontal' or 'vertical'.");
  }

  const sourcePane = resolveLocalSourcePane(params, "agents spawn");
  // --into finishes a spawn in a pane that already exists, typically one a failed spawn left behind.
  const intoPane = params.into ? resolveLocalSourcePane({ pane: params.into }, "agents spawn --into") : undefined;
  const parentPane = params["no-parent"]
    ? undefined
    : (params.parent ? resolveLocalSourcePane({ pane: params.parent }, "agents spawn --parent") : sourcePane);
  const respawn = command.respawn;
  // Spawns from one parent take turns from here until the new pane is marked as its child, so
  // that workers started together still share one split instead of each opening another.
  const releaseSpawnLock = parentPane && !params["dry-run"] && !params.into
    ? await acquireSpawnLock(paneIDFromRef(parentPane))
    : () => {};
  const records = parentPane || respawn ? coordinationPaneRecords() : [];
  // A pane tmux does not know cannot be a parent; the spawn then fails on the source pane, or is a dry run.
  const parentRecord = parentPane ? records.find(record => record.paneID === paneIDFromRef(parentPane)) : undefined;
  if (params.parent && !parentRecord) {
    fail(2, "paneUnavailable", `Could not find parent pane '${parentPane}' in local tmux.`);
  }
  // Children of one parent share a slot: the first one splits from the parent, later ones are its
  // tabs. Only a child in the parent's own workspace is that slot: one moved to another workspace
  // or session took its place with it, and a tab of it would open away from the parent.
  const parentWindow = parentRecord && workspaceWindowID(parentRecord, records);
  const tabSlot = parentRecord && requestedPlacement === "auto" && parentRecord.uuid
    ? records.find(record => record.parent === parentRecord.uuid && !record.tabOf
      && record.paneID !== parentRecord.paneID && record.windowID === parentWindow)
    : undefined;
  const placement = requestedPlacement === "auto" ? (tabSlot ? "tab" : "split") : requestedPlacement;
  const placementPane = tabSlot ? localPaneRef(tabSlot.paneID) : sourcePane;

  let task;
  let program;
  const sub = subWorkerLead(parentRecord, params, records, "start", !respawn);
  // Threads start from a project's coordinator, or from one of its threads (Projects and Threads,
  // Project lifecycle): an ordinary pane no longer becomes a coordinator by starting a worker.
  if (parentRecord && !respawn && !params.program && parentRecord.role !== "coordinator" && parentRecord.role !== "worker") {
    releaseSpawnLock();
    fail(2, "noProject", "There is no project here, so this pane cannot start a thread. Ask the user to start one with New Project (in the plus menu or ⌘K) in this folder; its coordinator starts the threads. To start an agent that is no thread, add --no-parent.");
  }
  if (parentRecord) {
    program = respawn?.program
      || (params.program && path.resolve(params.program))
      || resolveCoordinatorProgram(parentRecord, undefined, records).program;
    // The hidden task name is a slug of the thread's title (C7), else of its brief.
    task = respawn?.task || uniqueTaskName(titleSeed(params, command.prompt), records, program, params.task);
  }

  const state = readAgentStateForPane(sourcePane);
  // A thread in the project's agents' home runs what the user chose for it (namedAgentNote): a
  // profile named there is not looked up, so one this machine lacks does not stop the start.
  const homeThread = Boolean(task && parentRecord && !params["dry-run"] && !params.into && inHome(parentRecord.paneID));
  const profile = params.profile && !homeThread ? agentProfile(params.profile) : undefined;
  // A respawned worker keeps its own harness; a new one gets its source pane's.
  const commandGiven = profile?.command
    || params["launch-command"]
    || respawn?.launchCommand
    || tmuxPaneOption(sourcePane, "@agents_command_launch");
  // A thread asks about what its coordinator asks about, as the user has it now: also one started
  // again, and one whose command the coordinator wrote itself. A coordinator that opens again is none.
  const approvals = parentRecord && task ? paneApprovals(parentRecord.paneID) : undefined;
  const launchCommand = commandGiven && withApprovals(commandGiven, approvals);
  if (!launchCommand) {
    fail(2, "launchUnavailable", `Pane '${sourcePane}' does not expose @agents_command_launch. Start the agent through the AgentsNext/agents harness first, or pass --launch-command.`);
  }
  const cwd = params.cwd
    || respawn?.cwd
    || tmuxPaneOption(sourcePane, "@agents_command_cwd")
    || state?.workspace?.cwd;
  let launchAgent;
  try {
    launchAgent = agentNameFromLaunchCommand(launchCommand);
  } catch (error) {
    fail(1, "launchParseFailed", error.message);
  }
  const stateAgent = state?.agent ? normalizeAgentName(state.agent) : undefined;
  // A respawned worker keeps the model it was started with, unless it is given another harness.
  const keptModel = respawn && commandGiven === respawn.launchCommand ? respawn.model : undefined;
  const explicitModel = params.model || keptModel;
  // Another harness than the source pane's does not take its model.
  const model = explicitModel || (!profile && stateAgent === launchAgent ? state?.modelId || state?.model : undefined);
  const taskFiles = task ? taskPaths(program, task) : undefined;
  // The thread's title in the user's words; a respawn keeps the one it has unless given another.
  if (task && !respawn) requireTitle(params, command.prompt, "agents spawn");
  const title = task ? threadTitle(params.title) : undefined;
  const language = task ? coordinatorLanguage(params, parentRecord) : undefined;
  const prompt = task
    ? workerPrompt(task, taskFiles, parentRecord, Boolean(respawn), language, respawn?.previousSession)
    : command.prompt;
  let launchPlan;
  try {
    // A reopened thread resumes its latest session as it was (agents reopen): no new prompt.
    launchPlan = respawn?.resume
      ? { argv: respawn.resume.argv, agent: respawn.resume.agent }
      : buildNewAgentArgv(launchCommand, prompt, { model, explicitModel });
  } catch (error) {
    fail(1, "launchParseFailed", error.message);
  }
  const launch = agentLaunch(launchPlan.argv);
  const argv = launch.argv;
  let renderedLaunchCommand = renderLaunchCommand(launch, cwd);
  const planned = {
    sourcePane,
    placement: intoPane ? "into" : placement,
    placementPane: !intoPane && placementPane !== sourcePane ? placementPane : undefined,
    intoPane,
    axis: !intoPane && placement === "split" ? axis : undefined,
    parentPane: parentRecord ? localPaneRef(parentRecord.paneID) : undefined,
    task,
    title: title || (respawn && taskFiles ? readJSON(taskFiles.meta, {}).title : undefined),
    program,
    language,
    brief: taskFiles?.brief,
    report: taskFiles?.report,
    harness: {
      agent: launchPlan.agent || state?.agent,
      profile: profile?.id,
      model,
      originalLaunchCommand: launchCommand,
    },
    launch: {
      cwd,
      argv,
      via: launch.via,
      command: renderedLaunchCommand,
    },
  };

  if (params["dry-run"]) {
    return {
      id: requestID("cli"),
      ok: true,
      result: {
        ...planned,
        dryRun: true,
      },
    };
  }

  const sourceRecord = canonicalSourcePaneRecord(sourcePane);
  if (!sourceRecord) {
    fail(2, "paneUnavailable", `Could not find source pane '${sourcePane}' in local tmux.`);
  }
  if (intoPane && !canonicalSourcePaneRecord(intoPane)) {
    fail(2, "paneUnavailable", `Could not find pane '${intoPane}' in local tmux.`);
  }

  // The brief is on disk before the worker starts, so it can always be read again or respawned.
  let parentUUID;
  if (task) {
    parentUUID = ensurePaneUUID(parentRecord);
    if (!respawn) coordinatorProgram(parentRecord, params.program, records);
    if (!parentRecord.role) setPaneOption(localPaneRef(parentRecord.paneID), "@agents_role", "coordinator");
    if (!respawn) writeBrief(program, task, command.prompt, parentRecord, language);
    // A home thread's command is what its settings say (a model of its own is in them, never here).
    const homeCommand = homeThread ? recordAgent(program, task) : undefined;
    writeTaskMeta(program, task, { launchCommand: homeCommand || launchCommand, cwd, parentUUID, ...(sub ? { parentTask: sub.parentTask } : {}), ...(explicitModel && !homeThread ? { model: explicitModel } : {}), ...(title ? { title } : {}) });
    // A thread's subagent runs in the project's agents' home, without the app (threads rework):
    // nothing appears on screen. Only a project's coordinator, which runs there, starts threads.
    if (!params["dry-run"] && !inHome(parentRecord.paneID)) {
      releaseSpawnLock();
      fail(2, "notInHome", "Threads start only from a project's coordinator, which runs in the project's agents' home. To make a project, run `agents project new --name <name> --goal \"<goal>\"`; to start an agent that is no thread, add --no-parent.");
    }
    if (!params["dry-run"]) {
      releaseSpawnLock();
      // A thread runs as the user chose (Project Agent Settings): the workers', or its own.
      const note = namedAgentNote(program, task, { agent: params.profile || params["launch-command"], model: params.model });
      // A level the user chose in the project's settings stands; else the coordinator's as it is now.
      const threadCommand = effectiveSettings(program, task).approvals ? recordAgent(program, task) : withApprovals(recordAgent(program, task), approvals);
      const started = startSubagent(program, task, { command: threadCommand, agent: threadCommand.split(/\s+/)[0], start: "fresh", why: "its coordinator started it" });
      setPaneOption(localPaneRef(started.pane), "@agents_parent", parentUUID);
      if (title) setPaneOption(localPaneRef(started.pane), "@agents_title", title);
      // The project chat says a thread was started from the record, not from the coordinator's
      // judgement of whether to post (Peter, 2026-12-09: a quiet turn started one unseen).
      if (!respawn && !sub) appendEntry(recordDir(program), { kind: "started", task, ...(title ? { title } : {}) });
      const uuid = runTMux(["show-options", "-p", "-v", "-t", started.pane, "@agents_uuid"]);
      enqueueMessage(program, uuid, freshPrompt(program, task), "Your start", undefined, { lines: true, event: { kind: "start", thread: task } });
      ensureSupervisor(program);
      return { id: requestID("cli"), ok: true, result: { task, program, title, home: started.home, run: started.run, placement: "home", agent: threadCommand.split(/\s+/)[0], ...(note ? { note } : {}) } };
    }
  }
  const markWorker = newPane => {
    if (!task) return;
    ensureSharedCLI();
    setPaneOption(newPane, "@agents_parent", parentUUID);
    setPaneOption(newPane, "@agents_role", "worker");
    setPaneOption(newPane, "@agents_task", task);
    // The thread's title, for the app's rows; a respawn or reopen keeps the one the thread has.
    const shownTitle = title || readJSON(taskPaths(program, task).meta, {}).title;
    if (shownTitle) setPaneOption(newPane, "@agents_title", shownTitle);
    setPaneOption(newPane, "@agents_program", program);
    setPaneOption(newPane, "@agents_report_state", "started");
    setPaneOption(newPane, "@agents_report_at", String(Math.floor(Date.now() / 1000)));
    // A respawn's new session says why in its log's first turn (agents session-log).
    if (respawn && !respawn.resume) setPaneOption(newPane, SESSION_HOW_OPTION, JSON.stringify({ start: "respawn", ...(typeof params.why === "string" && params.why.trim() ? { why: params.why.trim().slice(0, 300) } : {}) }));
    if (sub && !respawn) noteSubWorker(program, sub, task, command.prompt);
    ensureSupervisor(program);
    notifyApp(parentRecord.sessionName);
  };

  const token = readToken(currentSocketPath);
  let newPane;
  let spawnID;
  if (intoPane) {
    newPane = intoPane;
  } else {
    const descriptors = assertOK(
      await requestAppControl(currentSocketPath, token, "control.list", { context: "focused-pane" }, "cli"),
      "controls list"
    );
    const controlID = placement === "tab" ? "pane.new-tab" : "pane.split";
    const invokeParams = placement === "tab"
      ? { id: controlID, pane: placementPane }
      : { id: controlID, pane: sourcePane, axis };
    // An agent with an ACP view: the app marks its pane when Settings › Agents › Open agents in
    // says ACP View, and the pane shows the view from the start. A Codex shares its session
    // live with the view; another agent starts in the view, its brief the host's first prompt,
    // and a reopened thread's agent loads its session there.
    if ((launch.via === "codex-session" || (launch.via === "acp-session" && acpPromptSupported()))
      && controlHasArgument(descriptors, controlID, "acpAgent")) {
      invokeParams.acpAgent = true;
    }
    ({ newPane, spawnID } = await createPaneThroughApp(currentSocketPath, token, descriptors, controlID, invokeParams));
  }
  setFailureContext({ newPane, spawnID, recovery: spawnRecovery(newPane, command, task, program, launchCommand, cwd) });
  markWorker(newPane);
  if (task) fs.rmSync(respawnMarker(program, task), { force: true });
  // The app names the panes it creates; a later child's tab refers to this pane by that name.
  if (task) await waitForPaneUUID(newPane);
  releaseSpawnLock();
  await waitForPaneAddressable(currentSocketPath, token, newPane);
  // Once the app shows the pane: before, it has no workspace to keep the color in.
  const background = task ? await inheritCoordinatorBackground(parentRecord.paneID, newPane) : undefined;
  await waitForExecutableShell(currentSocketPath, token, newPane, argv[0], cwd);
  if (!respawn?.resume && launch.via === "acp-session" && tmuxPaneOption(newPane, "@agents_open_in") === "acp-view") {
    renderedLaunchCommand = renderLaunchCommand(briefInViewLaunch(launchPlan, prompt, newPane), cwd);
    planned.launch.command = renderedLaunchCommand;
  }
  const startupWait = startupWaitMs(params);
  if (startupWait > 0) setPaneOption(newPane, "remain-on-exit", "on");
  const before = startupWait > 0 ? paneProcesses(newPane) : undefined;
  const sendResult = assertOK(
    await requestAppControl(
      currentSocketPath,
      token,
      "surface.send_text",
      { pane: newPane, text: renderedLaunchCommand, submit: true },
      "cli"
    ),
    "surface send-text"
  );
  const startup = startupWait > 0 ? await watchAgentStartup(newPane, startupWait, before) : { checked: false };
  if (startup.started === false) {
    failStartup(newPane, startup, { planned, task, program, command, launchCommand, cwd });
  }
  // The app shows a pane it marked to open in the ACP view in its view from the start: the
  // shell the launch is typed into, and the terminal message of an agent that starts in the
  // view, stay behind its opening frame.
  const acpView = tmuxPaneOption(newPane, "@agents_open_in") === "acp-view" ? true : undefined;

  return {
    id: requestID("cli"),
    ok: true,
    result: {
      ...spawnSummary(planned, task),
      ...(task && !respawn ? briefWarning(command.prompt) : {}),
      newPane,
      spawnID,
      background,
      startup,
      ...(acpView === undefined ? {} : { acpView }),
      sendText: task ? undefined : sendResult,
    },
  };
}
