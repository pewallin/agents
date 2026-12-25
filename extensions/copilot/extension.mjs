/**
 * Agents reporting extension for Copilot CLI.
 *
 * Reports copilot state (working/idle/approval) plus structured model metadata
 * to the agents dashboard via `agents report`.
 *
 * - working: user prompt submitted, or tool executing
 * - approval: a permission request waits for the user (working again once it is answered)
 * - idle: turn complete, waiting for next prompt
 *
 * Also tracks context window usage via session.usage_info events.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { joinSession } from "@github/copilot-sdk/extension";

// Resolve agents binary — may not be on PATH in sandboxed processes
const AGENTS_BIN = [
  join(homedir(), ".local", "bin", "agents"),
  "agents",
].find((p) => p === "agents" || existsSync(p)) || "agents";

// Reports go through the shared hook library (extensions/lib/agents-hook.sh): it picks a node
// that actually starts and logs failures to <agents home>/logs/hooks.log.
const HOOK_LIB = (() => {
  try {
    return join(dirname(realpathSync(fileURLToPath(import.meta.url))), "..", "lib", "agents-hook.sh");
  } catch {
    return "";
  }
})();

// Windows has no bash for the hook library: run the CLI that `agents setup` recorded in
// hook-runtime.env (a compiled agents.exe, or node and its cli.js), else `agents` on PATH.
function windowsAgentsCommand(args) {
  const home = process.env.AGENTS_HOME
    || join(process.env.AGENTS_SHARED_HOME || (process.platform === "win32" ? join(homedir(), ".agents") : join(homedir(), ".local", "share")), process.env.AGENTS_PRODUCT_DIRNAME || "agents-next");
  let text = "";
  try { text = readFileSync(join(home, "hook-runtime.env"), "utf-8"); } catch {}
  const value = (key) => text.match(new RegExp(`^${key}='(.*)'\\r?$`, "m"))?.[1]?.replace(/'\\''/g, "'");
  const bin = value("AGENTS_HOOK_BIN");
  if (bin && existsSync(bin)) return [bin, args];
  const node = value("AGENTS_HOOK_NODE");
  const cli = value("AGENTS_HOOK_CLI");
  if (node && cli && existsSync(node) && existsSync(cli)) return [node, [cli, ...args]];
  return ["agents", args];
}

function agentsCommand(agent, args) {
  if (process.platform === "win32") return windowsAgentsCommand(args);
  if (HOOK_LIB && existsSync(HOOK_LIB)) {
    return ["/bin/bash", ["-c", '. "$1"; shift; agents_hook_run "$@"', "agents-hook", HOOK_LIB, agent, ...args]];
  }
  return [AGENTS_BIN, args];
}

// Use TMUX_PANE (%N) as session ID so each pane gets independent status
const SESSION_ID = process.env.TMUX_PANE || "default";

// Track context window usage and structured model identity
let contextTokens = undefined;
let contextMax = undefined;
// Session spend in nano-AIU: the last usage checkpoint (session-wide) plus each call since.
let spendNanoAiu = undefined;
let sawAssistantUsage = false;
let externalSessionId = undefined;
let currentProvider = "github-copilot";
let currentModelId = undefined;
let currentModelLabel = undefined;

function applyModelSelection(candidate, providerFallback = currentProvider) {
  if (typeof candidate !== "string" || !candidate.trim()) return;
  const trimmed = candidate.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    currentProvider = trimmed.slice(0, slash);
    currentModelId = trimmed.slice(slash + 1);
    currentModelLabel = trimmed.slice(slash + 1);
    return;
  }
  currentProvider = providerFallback || currentProvider;
  currentModelId = trimmed;
  currentModelLabel = trimmed;
}

// Reports run one at a time, in the order of their events. Each one checks the pane's process
// tree, which takes a moment: started side by side, a "working" from a tool's end could land after
// the turn's "idle" and leave the pane working until its next turn.
let reportChain = Promise.resolve();

function report(state, extraArgs = []) {
  const args = ["report", "--agent", "copilot", "--state", state, "--session", SESSION_ID, ...extraArgs];
  if (currentProvider) args.push("--provider", String(currentProvider));
  if (currentModelId) args.push("--model-id", String(currentModelId));
  if (currentModelLabel) args.push("--model-label", String(currentModelLabel));
  if (currentProvider || currentModelId || currentModelLabel) args.push("--model-source", "sdk");
  if (externalSessionId) args.push("--external-session-id", String(externalSessionId));
  if (contextTokens !== undefined) args.push("--context-tokens", String(contextTokens));
  if (contextMax !== undefined) args.push("--context-max", String(contextMax));
  if (spendNanoAiu !== undefined) args.push("--spend", String(Math.round(spendNanoAiu / 1e7) / 100), "--spend-unit", "AIU");
  const command = agentsCommand("copilot", args);
  reportChain = reportChain.then(() => new Promise((resolve) => {
    execFile(...command, (err) => {
      if (err) {
        console.error(`[agents-reporting] agents report failed: ${err.message}`);
      }
      resolve();
    });
  }));
  return reportChain;
}

function handleSessionEvent(event) {
  switch (event.type) {
    case "session.start":
      externalSessionId = event.data?.sessionId || externalSessionId;
      applyModelSelection(event.data?.selectedModel, "github-copilot");
      break;
    case "session.model_change":
      applyModelSelection(event.data?.newModel, currentProvider || "github-copilot");
      break;
    case "session.usage_info":
    case "session.usage_checkpoint":
      contextTokens = event.data?.currentTokens ?? event.data?.tokenUsage?.currentTokens ?? contextTokens;
      contextMax = event.data?.tokenLimit ?? event.data?.tokenUsage?.tokenLimit ?? contextMax;
      // A checkpoint's total covers every call before it.
      if (event.type === "session.usage_checkpoint" && typeof event.data?.totalNanoAiu === "number") {
        spendNanoAiu = event.data.totalNanoAiu;
      }
      break;
    case "assistant.usage": {
      const nanoAiu = event.data?.copilotUsage?.totalNanoAiu;
      if (typeof nanoAiu === "number") {
        sawAssistantUsage = true;
        spendNanoAiu = (spendNanoAiu ?? 0) + nanoAiu;
      }
      break;
    }
    case "session.usage_record": {
      // Newer CLIs record each call this way too; count it only where assistant.usage is absent.
      // Copilot 1.x writes the call under usage: { inputTokens, maxPromptTokens, copilotUsage }.
      const usage = event.data?.usage ?? event.data;
      const nanoAiu = usage?.copilotUsage?.totalNanoAiu ?? event.data?.totalNanoAiu ?? event.data?.total_nano_aiu;
      if (!sawAssistantUsage && typeof nanoAiu === "number") spendNanoAiu = (spendNanoAiu ?? 0) + nanoAiu;
      if (typeof usage?.inputTokens === "number" && typeof usage?.maxPromptTokens === "number" && usage.maxPromptTokens > 0) {
        contextTokens = usage.inputTokens;
        contextMax = usage.maxPromptTokens;
      }
      break;
    }
    case "permission.requested":
      report("approval");
      break;
    case "tool.execution_start":
      report(event.data?.toolName === "ask_user" ? "question" : "working");
      break;
    // Answered (or approved on its own): the tool runs, or the turn goes on.
    case "permission.completed":
    case "tool.execution_complete":
    case "assistant.turn_start":
      report("working");
      break;
    case "user.message":
      report("working");
      break;
    case "session.compaction_start":
      report("working", ["--context", "compacting"]);
      break;
    case "session.compaction_complete":
    case "session.idle":
      report("idle");
      break;
  }
}

// Only events, no hooks and no permission handler. A session with an extension's hooks asks the
// extension before every tool call, and when the extension cannot answer (it failed or lost its
// connection) Copilot denies the call: one broken reporter denied every tool. A permission handler
// would answer Copilot's permission requests itself instead of the person.
const session = await joinSession({ onEvent: handleSessionEvent });

// The agent leaves the pane: its state goes away instead of staying idle. Copilot ends its
// extensions with SIGTERM when the session ends.
process.once("SIGTERM", () => {
  report("exited").finally(() => process.exit(0));
});

externalSessionId = session.sessionId;
