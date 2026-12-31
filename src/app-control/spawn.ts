import { homeSessionName, inHome, runningSubagent, startSubagent, whileStarting } from "./home.js";
import { enqueueStart, recordAgent } from "./record-send.js";
import { appendEntry, recordDir } from "./record.js";
import { effectiveSettings, namedAgentNote } from "./agent-settings.js";
// agents spawn.

import path from "node:path";
import { readAgentStateForPane } from "./agent-state.js";
import { readToken, requestAppControl, requestID } from "./app-socket.js";
import { coordinatorLanguage, threadTitle, workerPrompt, writeBrief, writeTaskMeta } from "./briefs.js";
import { requireTitle, titleSeed } from "./threads.js";
import { paneApprovals, withApprovals } from "./approvals.js";
import { agentLaunch, agentNameFromLaunchCommand, agentProfile, assertOK, buildNewAgentArgv, controlHasArgument, normalizeAgentName, renderLaunchCommand } from "./launch.js";
import { inheritedCommand } from "../agent-options.js";
import { fail, setFailureContext } from "./output.js";
import { canonicalSourcePaneRecord, localPaneRef, paneIDFromRef, resolveLocalSourcePane, runTMux, setPaneOption, startOrFail, tmuxPaneOption } from "./panes.js";
import { createPaneThroughApp, waitForExecutableShell, waitForPaneAddressable } from "./placement.js";
import { chosenRunner, pinToRunner, type RunnerState } from "./runner-threads.js";
import { programMeta } from "./program.js";
import { coordinationPaneRecords, coordinatorProgram, ensurePaneUUID, resolveCoordinatorProgram, taskPaths, uniqueTaskName } from "./program.js";
import { acpPromptSupported, acquireSpawnLock, briefInViewLaunch, failStartup, paneProcesses, spawnRecovery, startupWaitMs, subWorkerLead, watchAgentStartup, type StartupResult } from "./spawn-support.js";
import { ensureSupervisor } from "./supervisor-control.js";
import type { CommandOf, CommandParams } from "./types.js";

export async function runAgentSpawn(command: CommandOf<"agent-spawn">, currentSocketPath: string) {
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
  // Spawns from one parent take turns until the brief is written, so that threads started
  // together never take the same task name.
  const releaseSpawnLock = parentPane && !params["dry-run"] && !params.into
    ? await acquireSpawnLock(paneIDFromRef(parentPane)!)
    : () => {};
  const records = parentPane ? coordinationPaneRecords() : [];
  // A pane tmux does not know cannot be a parent; the spawn then fails on the source pane, or is a dry run.
  const parentRecord = parentPane ? records.find(record => record.paneID === paneIDFromRef(parentPane)) : undefined;
  if (params.parent && !parentRecord) {
    fail(2, "paneUnavailable", `Could not find parent pane '${parentPane}' in local tmux.`);
  }
  // A thread runs in the project's agents' home; an agent that is no thread gets a pane.
  const placement = parentRecord ? "home" : requestedPlacement === "auto" ? "split" : requestedPlacement;

  let task;
  let program;
  // On another computer of the user's (docs/runner.md): only a project's coordinator hands out work so.
  const on = typeof params.on === "string" && params.on.trim() ? params.on.trim() : undefined;
  if (params.on !== undefined && (!on || parentRecord?.role !== "coordinator" || params.into)) {
    releaseSpawnLock();
    fail(64, "usage", "agents spawn --on <runner> starts a thread on another computer: only a project's coordinator does, for a new thread.");
  }
  let runner: RunnerState | undefined;
  const sub = subWorkerLead(parentRecord, params, records, "start");
  // Threads start from a project's coordinator, or from one of its threads (Projects and Threads,
  // Project lifecycle): an ordinary pane no longer becomes a coordinator by starting a worker.
  if (parentRecord && !params.program && parentRecord.role !== "coordinator" && parentRecord.role !== "worker") {
    releaseSpawnLock();
    fail(2, "noProject", "There is no project here, so this pane cannot start a thread. Ask the user to start one with New Project (in the plus menu or ⌘K) in this folder; its coordinator starts the threads. To start an agent that is no thread, add --no-parent.");
  }
  if (parentRecord) {
    program = (params.program && path.resolve(params.program))
      || resolveCoordinatorProgram(parentRecord, undefined, records).program;
    // A project's copy on a runner's computer: its threads are started where the project is kept.
    if (programMeta(program)?.runsFor) {
      releaseSpawnLock();
      fail(2, "runsElsewhere", "This computer runs threads for a project kept on another one: only its coordinator there starts threads. Do the work in this thread, or ask your coordinator for one.");
    }
    if (on) runner = chosenRunner(program, on);
    // The hidden task name is a slug of the thread's title (C7), else of its brief.
    task = uniqueTaskName(titleSeed(params, command.prompt), records, program, params.task);
  }

  const state = readAgentStateForPane(sourcePane);
  // A thread in the project's agents' home runs what the user chose for it (namedAgentNote): a
  // profile named there is not looked up, so one this machine lacks does not stop the start.
  const homeThread = Boolean(task && parentRecord && !params["dry-run"] && !params.into && inHome(parentRecord.paneID));
  const profile = params.profile && !homeThread ? agentProfile(params.profile) : undefined;
  // Named by nobody: the source pane's agent and settings, never its session.
  const inherits = tmuxPaneOption(sourcePane, "@agents_command_launch");
  const commandGiven = profile?.command
    || params["launch-command"]
    || (inherits && (inheritedCommand(inherits) ?? inherits));
  // A thread asks about what its coordinator asks about, as the user has it now: also one whose
  // command the coordinator wrote itself.
  const approvals = parentRecord && task ? paneApprovals(parentRecord.paneID) : undefined;
  const launchCommand = commandGiven && withApprovals(commandGiven, approvals);
  if (!launchCommand) {
    fail(2, "launchUnavailable", `Pane '${sourcePane}' does not expose @agents_command_launch. Start the agent through the AgentsNext/agents harness first, or pass --launch-command.`);
  }
  const cwd = params.cwd
    || tmuxPaneOption(sourcePane, "@agents_command_cwd")
    || state?.workspace?.cwd;
  let launchAgent;
  try {
    launchAgent = agentNameFromLaunchCommand(launchCommand);
  } catch (error) {
    fail(1, "launchParseFailed", (error as Error).message);
  }
  const stateAgent = state?.agent ? normalizeAgentName(state.agent) : undefined;
  const explicitModel = params.model;
  // Another harness than the source pane's does not take its model.
  const model = explicitModel || (!profile && stateAgent === launchAgent ? state?.modelId || state?.model : undefined);
  const taskFiles = task ? taskPaths(program, task) : undefined;
  // The thread's title in the user's words.
  if (task) requireTitle(params, command.prompt, "agents spawn");
  const title = task ? threadTitle(params.title) : undefined;
  const language = task ? coordinatorLanguage(params, parentRecord) : undefined;
  const prompt = task
    ? workerPrompt(task, taskFiles!, parentRecord!, language)
    : command.prompt;
  let launchPlan;
  try {
    launchPlan = buildNewAgentArgv(launchCommand, prompt, { model, explicitModel });
  } catch (error) {
    fail(1, "launchParseFailed", (error as Error).message);
  }
  const launch = agentLaunch(launchPlan.argv);
  const argv = launch.argv;
  let renderedLaunchCommand = renderLaunchCommand(launch, cwd);
  const planned = {
    sourcePane,
    placement: intoPane ? "into" : placement,
    intoPane,
    axis: !intoPane && placement === "split" ? axis : undefined,
    parentPane: parentRecord ? localPaneRef(parentRecord.paneID) : undefined,
    task,
    title,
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
    parentUUID = ensurePaneUUID(parentRecord!);
    coordinatorProgram(parentRecord!, params.program, records);
    if (!parentRecord!.role) setPaneOption(localPaneRef(parentRecord!.paneID), "@agents_role", "coordinator");
    writeBrief(program, task, command.prompt, parentRecord!, language);
    // A home thread's command is what its settings say (a model of its own is in them, never here).
    const homeCommand = homeThread ? recordAgent(program, task) : undefined;
    writeTaskMeta(program, task, { launchCommand: homeCommand || launchCommand, cwd, parentUUID, ...(sub ? { parentTask: sub.parentTask } : {}), ...(explicitModel && !homeThread ? { model: explicitModel } : {}), ...(title ? { title } : {}) });
    // A thread's subagent runs in the project's agents' home, without the app (threads rework):
    // nothing appears on screen. Only a project's coordinator, which runs there, starts threads.
    if (!inHome(parentRecord!.paneID)) {
      releaseSpawnLock();
      fail(2, "notInHome", "Threads start only from a project's coordinator, which runs in the project's agents' home. To make a project, run `agents project new --name <name> --goal \"<goal>\"`; to start an agent that is no thread, add --no-parent.");
    }
    if (runner) pinToRunner(program, task, { runner: runner.id, name: runner.name, prompt: command.prompt ?? "", ...(language ? { language } : {}) });
    releaseSpawnLock();
    if (runner) {
      // The hub gives it to that computer, now or when it is back; nothing starts here.
      const note = namedAgentNote(program, task, { agent: params.profile || params["launch-command"], model: params.model });
      appendEntry(recordDir(program), { kind: "started", task, ...(title ? { title } : {}) });
      return { id: requestID("cli"), ok: true, result: { task, program, title, on: runner.name, placement: "runner", agent: effectiveSettings(program, task).command.split(/\s+/)[0], ...(runner.connected ? {} : { waits: `${runner.name} is not connected now; it starts this thread when it is.` }), ...(note ? { note } : {}) } };
    }
    // A thread runs as the user chose (Project Agent Settings): the workers', or its own.
    const note = namedAgentNote(program, task, { agent: params.profile || params["launch-command"], model: params.model });
    // A level the user chose in the project's settings stands; else the coordinator's as it is now.
    const threadCommand = effectiveSettings(program, task).approvals ? recordAgent(program, task) : withApprovals(recordAgent(program, task), approvals);
    // The user can write in the thread as soon as it is there: their message may have started its
    // agent meanwhile (with its brief), and then that one is the thread's, never a second beside it.
    const home: string = program;
    const started = startOrFail(() => whileStarting(home, task, () => {
      const meanwhile = runningSubagent(home, task);
      if (meanwhile) return { ...meanwhile, home: homeSessionName(home), begun: true };
      return { ...startSubagent(home, task, { command: threadCommand, agent: threadCommand.split(/\s+/)[0], start: "fresh", why: "its coordinator started it" }), begun: false };
    }));
    setPaneOption(localPaneRef(started.pane), "@agents_parent", parentUUID);
    if (title) setPaneOption(localPaneRef(started.pane), "@agents_title", title);
    // The project chat says a thread was started from the record, not from the coordinator's
    // judgement of whether to post (Peter, 2026-12-09: a quiet turn started one unseen).
    if (!sub) appendEntry(recordDir(program), { kind: "started", task, ...(title ? { title } : {}) });
    const uuid = runTMux(["show-options", "-p", "-v", "-t", started.pane, "@agents_uuid"]);
    if (!started.begun) enqueueStart(program, uuid!, task);
    ensureSupervisor(program);
    return { id: requestID("cli"), ok: true, result: { task, program, title, home: started.home, run: started.run, placement: "home", agent: threadCommand.split(/\s+/)[0], ...(note ? { note } : {}) } };
  }

  // An agent that is no thread (--no-parent): a pane of its own, placed by the app.
  const token = readToken(currentSocketPath);
  let newPane: string;
  let spawnID: string | undefined;
  if (intoPane) {
    newPane = intoPane;
  } else {
    const descriptors = assertOK(
      await requestAppControl(currentSocketPath, token, "control.list", { context: "focused-pane" }, "cli"),
      "controls list"
    );
    const controlID = placement === "tab" ? "pane.new-tab" : "pane.split";
    const invokeParams: CommandParams = placement === "tab"
      ? { id: controlID, pane: sourcePane }
      : { id: controlID, pane: sourcePane, axis };
    // An agent with an ACP view: the app marks its pane when Settings › Agents › Open agents in
    // says ACP View, and the pane shows the view from the start. A Codex shares its session
    // live with the view; another agent starts in the view, its brief the host's first prompt,
    // and a reopened thread's agent loads its session there.
    if ((launch.via === "codex-session" || (launch.via === "acp-session" && acpPromptSupported()))
      && controlHasArgument(descriptors, controlID, "acpAgent")) {
      invokeParams.acpAgent = true;
    }
    ({ newPane, spawnID } = await createPaneThroughApp(currentSocketPath, token, descriptors, controlID, invokeParams) as { newPane: string; spawnID?: string });
  }
  setFailureContext({ newPane, spawnID, recovery: spawnRecovery(newPane, command, launchCommand, cwd) });
  releaseSpawnLock();
  await waitForPaneAddressable(currentSocketPath, token, newPane);
  await waitForExecutableShell(currentSocketPath, token, newPane, argv[0], cwd);
  if (launch.via === "acp-session" && tmuxPaneOption(newPane, "@agents_open_in") === "acp-view") {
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
  const startup = startupWait > 0 ? await watchAgentStartup(newPane, startupWait, before) : { checked: false } as Partial<StartupResult>;
  if (startup.started === false) {
    failStartup(newPane, startup as StartupResult, { planned, command, launchCommand, cwd });
  }
  // The app shows a pane it marked to open in the ACP view in its view from the start: the
  // shell the launch is typed into, and the terminal message of an agent that starts in the
  // view, stay behind its opening frame.
  const acpView = tmuxPaneOption(newPane, "@agents_open_in") === "acp-view" ? true : undefined;

  return {
    id: requestID("cli"),
    ok: true,
    result: {
      ...planned,
      newPane,
      spawnID,
      startup,
      ...(acpView === undefined ? {} : { acpView }),
      sendText: sendResult,
    },
  };
}
