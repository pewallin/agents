// @ts-nocheck
// agents app-control: run one command.

import { runAgentSteps } from "./steps.js";
import { controlHelp, createWorkspace, helpTopics, invokeControl, listState, openReview, ownPane, topicHelp } from "./app-commands.js";
import { readToken, requestAppControl, requestID, socketPath } from "./app-socket.js";
import { runAgentAsk } from "./ask.js";
import { ensureSharedCLI } from "./briefs.js";
import { parseCommand } from "./command.js";
import { runMCPServer } from "./mcp.js";
import { runAgentNotify } from "./notify.js";
import { runAgentQuiet } from "./quiet.js";
import { runAgentPost } from "./post.js";
import { runAgentLanguage } from "./language.js";
import { runAgentEdit } from "./answer-edits.js";
import { writeFeedback } from "./feedback.js";
import { outputResponse, setCommandArgv, usage } from "./output.js";
import { runWorkspacePlacement } from "./placement.js";
import { runAgentProtocol, runAgentRespawn } from "./promote.js";
import { runAgentClose, runAgentReport, runAgentStatus, runAgentWait } from "./report.js";
import { runAgentDelivery, runAgentSend } from "./send.js";
import { runAgentSpawn } from "./spawn.js";
import { runAgentArchive, runAgentName, runAgentPane, runAgentRemove, runAgentReopen, runAgentResolve, runAgentTitle } from "./thread-commands.js";
import { runSupervisor } from "./supervisor.js";
import { runAgentRemind, runAgentWatch } from "./watch.js";

export async function runAppControl(argv) {
  setCommandArgv(argv);
  // The record's commands the app runs for the user (threads rework, step 3), through the same
  // launcher as every app-control command: `send <task> --from user --program`, `resolve <task> --program`.
  if (argv[0] === "send" && argv.includes("--from")) {
    const { runRecordSend } = await import("./record-send.js");
    outputResponse(await runRecordSend(argv.slice(1)));
    return;
  }
  if (argv[0] === "watch" && argv.includes("--program")) {
    const { runWatch } = await import("./record-watch.js");
    const at = argv.indexOf("--program");
    await runWatch(argv[at + 1], { entries: argv.includes("--entries"), once: argv.includes("--once"), serve: argv.includes("--serve") });
    return;
  }
  if (argv[0] === "watch" && argv.includes("--session")) {
    const { runWatchSession } = await import("./record-watch.js");
    await runWatchSession(argv[argv.indexOf("--session") + 1], { once: argv.includes("--once") });
    return;
  }
  if (argv[0] === "subagent-window" && argv.includes("--wake")) {
    const { runOpenAgent } = await import("./record-send.js");
    outputResponse(await runOpenAgent(argv.slice(1)));
    return;
  }
  if (argv[0] === "subagent-window") {
    const { runSubagentWindow } = await import("./home.js");
    outputResponse(runSubagentWindow(argv.slice(1)));
    return;
  }
  if (argv[0] === "project" && argv[1] === "set") {
    const { runProjectSet } = await import("./record-send.js");
    outputResponse(await runProjectSet(argv.slice(2)));
    return;
  }
  if (argv[0] === "project" && argv[1] === "stop") {
    const { runProjectStop } = await import("./record-send.js");
    outputResponse(await runProjectStop(argv.slice(2)));
    return;
  }
  if (argv[0] === "project" && argv[1] === "switch") {
    const { runProjectSwitch } = await import("./record-send.js");
    outputResponse(await runProjectSwitch(argv.slice(2)));
    return;
  }
  if (argv[0] === "project" && argv[1] === "new") {
    const { runProjectNew } = await import("./record-send.js");
    outputResponse(await runProjectNew(argv.slice(2)));
    return;
  }
  if (argv[0] === "resolve" && argv.includes("--program")) {
    const { runRecordResolve } = await import("./record-send.js");
    outputResponse(await runRecordResolve(argv.slice(1)));
    return;
  }
  const command = parseCommand(argv);
  const currentSocketPath = socketPath();
  if (command.kind === "help") {
    const text = !command.topic
      ? usage()
      : topicHelp(command.topic)
        ?? (command.topic === "agent" ? usage().split("\n").filter(line => / agent /.test(line)).join("\n") : undefined)
        ?? (command.topic.includes(".") ? await controlHelp(currentSocketPath, command.topic) : undefined)
        ?? `No help for '${command.topic}'. Topics: ${helpTopics().join(", ")}, agent, or a control id (agents app controls list).`;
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
  if (command.kind === "invoke") {
    outputResponse(await invokeControl(currentSocketPath, command.controlID, command.params));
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
    outputResponse(await runAgentRespawn(command, currentSocketPath));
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
  if (command.kind === "agent-quiet") {
    outputResponse(await runAgentQuiet(command));
  }
  if (command.kind === "agent-language") {
    outputResponse(await runAgentLanguage(command));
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
  if (command.kind === "mcp-wrapper") {
    // The stable launcher harnesses run the MCP server through (agents setup --mcp).
    outputResponse({ id: requestID("cli"), ok: true, result: { path: ensureSharedCLI() } });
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
  const response = await requestAppControl(currentSocketPath, token, command.method, command.params, "cli");
  if (command.method === "app.context" && response.ok !== false) {
    // The focused pane is the user's; an agent's own pane is `you`.
    response.result = { you: ownPane() || null, ...response.result };
  }
  outputResponse(response);
}
