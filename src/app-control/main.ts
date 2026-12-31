// `agents app ...` and an agent's own verbs (`agents post ...`): run one command.

import { orBusy } from "./panes.js";
import { runAgentSteps } from "./steps.js";
import { commandsHelp, controlHelp, createWorkspace, helpTopics, invokeControl, listState, openReview, ownPane, topicHelp } from "./app-commands.js";
import { readToken, requestAppControl, requestID, socketPath } from "./app-socket.js";
import { runAgentAsk } from "./ask.js";
import { awaitAnswer, runActivity, runPending, takeWaitSeconds } from "./consent.js";
import { movedAppCommand, parseCommand } from "./command.js";
import { runMCPServer } from "./mcp.js";
import { runAgentNotify } from "./notify.js";
import { runAgentQuiet } from "./quiet.js";
import { runAgentPost } from "./post.js";
import { runAgentLanguage } from "./language.js";
import { runAgentMemory } from "./memory.js";
import { runAgentEdit } from "./answer-edits.js";
import { writeFeedback } from "./feedback.js";
import { agentUsage, fail, outputResponse, setCommandArgv, usage } from "./output.js";
import { runWorkspacePlacement } from "./placement.js";
import { runAgentProtocol, runAgentRespawn } from "./promote.js";
import { runAgentClose, runAgentReport, runAgentStatus, runAgentWait } from "./report.js";
import { runAgentDelivery, runAgentSend } from "./send.js";
import { runAgentServe } from "./serve.js";
import { runAgentSpawn } from "./spawn.js";
import { runAgentArchive, runAgentName, runAgentPane, runAgentRemove, runAgentReopen, runAgentResolve, runAgentTitle } from "./thread-commands.js";
import { runSupervisor } from "./supervisor.js";
import { runAgentRemind, runAgentWatch } from "./watch.js";

// `agents app ...`: drive the app. The agent verbs moved to the top level (`agents post`); an old
// form answers `moved` with the new one.
export async function runApp(argv: string[]) {
  setCommandArgv(["app", ...argv]);
  const moved = movedAppCommand(argv);
  if (moved) fail(64, "moved", moved.message, { try: moved.try });
  await runCommand(argv);
}

// `agents <verb> ...`: an agent's own work and its threads (post, report, ask, send, spawn, ...).
export async function runAgentCommand(argv: string[]) {
  setCommandArgv(argv);
  await runCommand(["agent", ...argv]);
}

async function runCommand(argv: string[]) {
  await orBusy(() => runParsed(argv));
}

async function runParsed(argv: string[]) {
  const command = parseCommand(argv);
  const currentSocketPath = socketPath();
  if (command.kind === "help") {
    if (command.topic === "settings") outputResponse(await requestAppControl(currentSocketPath, readToken(currentSocketPath), "settings.get", {}, "cli"));
    const text = !command.topic
      ? usage()
      : command.topic === "agent" || command.topic.startsWith("agent:")
        ? agentUsage(command.topic.slice("agent:".length))
        : command.topic === "commands"
          ? await commandsHelp(currentSocketPath)
          : topicHelp(command.topic)
            ?? (command.topic.includes(".") ? await controlHelp(currentSocketPath, command.topic) : undefined)
            ?? `No help for '${command.topic}'. Topics: ${helpTopics().join(", ")}, commands, settings, or a command (agents app help <noun> <verb>).`;
    process.stdout.write(`${text}\n`);
    process.exit(0);
  }
  if (command.kind === "feedback") {
    const { result, error } = writeFeedback({ happened: command.happened, command: command.params.command, suggestion: command.params.suggestion });
    outputResponse({ id: requestID("cli"), ok: !error, ...(error ? { error } : { result }) });
  }
  if (command.kind === "ls") {
    outputResponse(await listState(currentSocketPath));
  }
  if (command.kind === "pending") {
    const seconds = command.params.wait === undefined ? 0 : takeWaitSeconds(command.params);
    outputResponse(await runPending(currentSocketPath, readToken(currentSocketPath), command.ask, seconds));
  }
  if (command.kind === "activity") {
    outputResponse(await runActivity(currentSocketPath, () => readToken(currentSocketPath), command.params));
  }
  if (command.kind === "invoke") {
    outputResponse(await invokeControl(currentSocketPath, command.controlID, command.params));
  }
  if (command.kind === "surface-run") {
    const { runInPane } = await import("./surface-run.js");
    outputResponse(await runInPane(currentSocketPath, command.params));
  }
  if (command.kind === "workspace-new") {
    outputResponse(await createWorkspace(currentSocketPath, command.params));
  }
  if (command.kind === "review") {
    outputResponse(await openReview(currentSocketPath, command.params));
  }
  if (command.kind === "workspace-placement") {
    outputResponse(await runWorkspacePlacement(command, currentSocketPath));
  }
  if (command.kind === "agent-spawn") {
    outputResponse(await runAgentSpawn(command, currentSocketPath));
  }
  if (command.kind === "agent-respawn") {
    outputResponse(await runAgentRespawn(command));
  }
  if (command.kind === "agent-report") {
    outputResponse(await runAgentReport(command));
  }
  if (command.kind === "agent-ask") {
    outputResponse(await runAgentAsk(command));
  }
  if (command.kind === "agent-status") {
    outputResponse(await runAgentStatus(command));
  }
  if (command.kind === "agent-wait") {
    outputResponse(await runAgentWait(command));
  }
  if (command.kind === "agent-close") {
    outputResponse(await runAgentClose(command));
  }
  if (command.kind === "agent-resolve") {
    outputResponse(await runAgentResolve(command));
  }
  if (command.kind === "agent-notify") {
    outputResponse(await runAgentNotify(command));
  }
  if (command.kind === "agent-post") {
    outputResponse(runAgentPost(command));
  }
  if (command.kind === "agent-serve") {
    outputResponse(await runAgentServe(command));
  }
  if (command.kind === "agent-quiet") {
    outputResponse(await runAgentQuiet(command));
  }
  if (command.kind === "agent-language") {
    outputResponse(await runAgentLanguage(command));
  }
  if (command.kind === "agent-memory") {
    outputResponse(runAgentMemory(command));
  }
  if (command.kind === "agent-steps") {
    outputResponse(runAgentSteps(command));
  }
  if (command.kind === "agent-edit") {
    outputResponse(await runAgentEdit(command));
  }
  if (command.kind === "agent-remove") {
    outputResponse(await runAgentRemove(command));
  }
  if (command.kind === "agent-archive") {
    outputResponse(await runAgentArchive(command));
  }
  if (command.kind === "agent-name") {
    outputResponse(await runAgentName(command));
  }
  if (command.kind === "agent-pane") {
    outputResponse(runAgentPane(command));
  }
  if (command.kind === "agent-title") {
    outputResponse(await runAgentTitle(command));
  }
  if (command.kind === "agent-reopen") {
    outputResponse(await runAgentReopen(command, currentSocketPath));
  }
  if (command.kind === "agent-send") {
    outputResponse(await runAgentSend(command));
  }
  if (command.kind === "agent-delivery") {
    outputResponse(await runAgentDelivery(command));
  }

  if (command.kind === "agent-protocol") {
    outputResponse(await runAgentProtocol(command));
  }

  if (command.kind === "agent-remind") {
    outputResponse(await runAgentRemind(command));
  }
  if (command.kind === "agent-watch") {
    outputResponse(await runAgentWatch(command));
  }
  if (command.kind === "mcp") {
    await runMCPServer(command);
    return;
  }
  if (command.kind === "agent-supervise") {
    await runSupervisor(command);
    process.exit(0);
  }

  const token = readToken(currentSocketPath);
  let response = await requestAppControl(currentSocketPath, token, command.method, command.params, "cli");
  // A setting an agent changes waits for the user's yes (consent, M5).
  if (command.method === "settings.set") response = await awaitAnswer(currentSocketPath, token, response, takeWaitSeconds(command));
  if (command.method === "app.context" && response.ok !== false) {
    // The focused pane is the user's; an agent's own pane is `you`.
    response.result = { you: ownPane() || null, ...response.result };
  }
  outputResponse(response);
}
