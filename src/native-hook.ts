/**
 * Agent hooks run by the CLI itself, for Windows: `agents hook <agent> <kind> [state]`.
 *
 * On macOS and Linux the hooks are the shell scripts in extensions/ (they need bash and jq).
 * Windows has neither for sure, and Claude Code and Codex may run a hook command through cmd,
 * PowerShell or Git Bash. So there the hook command is this binary, and the work the scripts
 * do (read the hook's JSON from stdin, work out the state, call `agents report`) happens here.
 * Each function below mirrors one script; keep them in step.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getAgentsHome } from "./paths.js";

export interface HookPlan {
  /** Arguments for `agents report`, or undefined when nothing is reported. */
  report?: string[];
  /** What the hook prints on stdout (the agent reads it). */
  stdout?: string;
}

type Json = Record<string, any>;

function str(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0 && value !== "null") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function first(input: Json, keys: string[]): string | undefined {
  for (const key of keys) {
    const path = key.split(".");
    let value: any = input;
    for (const part of path) value = value && typeof value === "object" ? value[part] : undefined;
    const text = str(value);
    if (text !== undefined) return text;
  }
  return undefined;
}

function paneSession(env: NodeJS.ProcessEnv): string {
  return env.TMUX_PANE || "default";
}

/** The whole message on one line, whitespace collapsed, cut to `max` characters. */
function oneLine(text: string, max: number): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join(" ")
    .slice(0, max);
}

/** The first non-empty line, whitespace collapsed, cut to `max` characters. */
function firstLine(text: string, max: number): string {
  const line = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
  return line.replace(/\s+/g, " ").trim().slice(0, max);
}

function nonEmptyLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

interface ModelFields {
  model?: string;
  provider?: string;
  modelId?: string;
  modelLabel?: string;
}

function modelFields(input: Json, labelFromModel: boolean): ModelFields {
  const model = first(input, ["model"]);
  let modelId = first(input, ["model_id", "modelId"]);
  let modelLabel = first(input, ["model_label", "modelLabel"]);
  let provider = first(input, ["provider", "model_provider", "modelProvider"]);
  if (!modelId && model) {
    const slash = model.indexOf("/");
    if (slash >= 0) {
      if (!provider) provider = model.slice(0, slash);
      modelId = model.slice(slash + 1);
    } else {
      modelId = model;
    }
    if (labelFromModel && !modelLabel) modelLabel = modelId;
  }
  return { model, provider, modelId, modelLabel };
}

function modelArgs(fields: ModelFields, includeModel: boolean): string[] {
  const args: string[] = [];
  if (includeModel && fields.model) args.push("--model", fields.model);
  if (fields.provider) args.push("--provider", fields.provider);
  if (fields.modelId) args.push("--model-id", fields.modelId);
  if (fields.modelLabel) args.push("--model-label", fields.modelLabel);
  if (fields.provider || fields.modelId || fields.modelLabel) args.push("--model-source", "hook");
  return args;
}

/** Context window use from the statusline bridge file Claude's statusline writes. */
function claudeContextArgs(sessionId: string | undefined, dirs: string[]): string[] {
  if (!sessionId) return [];
  for (const dir of dirs) {
    const file = join(dir, `claude-ctx-${sessionId}.json`);
    if (!existsSync(file)) continue;
    try {
      const bridge = JSON.parse(readFileSync(file, "utf-8"));
      const used = str(bridge.used_tokens);
      if (!used) return [];
      const max = str(bridge.max_tokens);
      return max ? ["--context-tokens", used, "--context-max", max] : ["--context-tokens", used];
    } catch {
      return [];
    }
  }
  return [];
}

export interface HookContext {
  env: NodeJS.ProcessEnv;
  /** Folders that may hold Claude's statusline bridge files. */
  bridgeDirs?: string[];
  /** Folder for Codex's internal-session markers. */
  runtimeTmpDir?: string;
}

function defaultBridgeDirs(): string[] {
  return [...new Set(["/tmp", tmpdir()])];
}

function runtimeTmpDir(env: NodeJS.ProcessEnv): string {
  if (env.AGENTS_TMP_DIR) return env.AGENTS_TMP_DIR;
  if (env.AGENTS_RUNTIME_DIR) return join(env.AGENTS_RUNTIME_DIR, "tmp");
  return join(getAgentsHome(), "runtime", "tmp");
}

// ── Claude Code ─────────────────────────────────────────────────────

/** extensions/claude/state-hook.sh */
export function claudeState(state: string, input: Json, ctx: HookContext): HookPlan {
  if (!state) return {};
  const sessionId = first(input, ["session_id"]);
  const args = ["--agent", "claude", "--state", state, "--session", paneSession(ctx.env)];
  if (sessionId) args.push("--external-session-id", sessionId);
  args.push(...claudeContextArgs(sessionId, ctx.bridgeDirs ?? defaultBridgeDirs()));
  if (state === "working") args.push("--clear-response-preview");
  args.push(...modelArgs(modelFields(input, true), false));
  return { report: args };
}

/** extensions/claude/stop-hook.sh: "question" when the last three lines ask one. */
export function claudeStop(input: Json, ctx: HookContext): HookPlan {
  if (input.stop_hook_active === true || input.stop_hook_active === "true") return {};
  const sessionId = first(input, ["session_id"]);
  const message = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
  const preview = oneLine(message, 320);
  const asks = nonEmptyLines(message).slice(-3).join("\n").includes("?");
  const args = ["--agent", "claude", "--state", asks ? "question" : "idle", "--session", paneSession(ctx.env)];
  if (sessionId) args.push("--external-session-id", sessionId);
  args.push(...claudeContextArgs(sessionId, ctx.bridgeDirs ?? defaultBridgeDirs()));
  args.push(...(preview ? ["--response-preview", preview] : ["--clear-response-preview"]));
  args.push(...modelArgs(modelFields(input, true), false));
  return { report: args };
}

// ── Codex ───────────────────────────────────────────────────────────

const CODEX_SESSION_KEYS = ["session_id", "sessionId", "thread_id", "threadId", "agent_id", "agentId"];
const CODEX_TOKENS_KEYS = [
  "context_tokens", "contextTokens", "token_usage.total", "tokenUsage.total",
  "usage.current_tokens", "usage.currentTokens", "usage.tokens",
];
const CODEX_MAX_KEYS = [
  "context_max", "contextMax", "context_window", "contextWindow", "token_usage.limit", "tokenUsage.limit",
  "usage.token_limit", "usage.tokenLimit", "usage.context_window", "usage.contextWindow",
];
const CODEX_PROMPT_KEYS = [
  "prompt", "user_prompt", "userPrompt", "input", "input_text", "inputText", "message", "text",
  "user_message", "userMessage", "hook_event.input", "hookEvent.input",
];

function firstText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = typeof item === "string" ? item : item && typeof item === "object" ? (item.text ?? item.content) : undefined;
      if (typeof text === "string" && text.length > 0) return text;
    }
    return undefined;
  }
  if (value && typeof value === "object") {
    const text = (value as Json).text ?? (value as Json).content;
    return typeof text === "string" ? text : undefined;
  }
  return undefined;
}

function codexPrompt(input: Json): string {
  for (const key of CODEX_PROMPT_KEYS) {
    let value: any = input;
    for (const part of key.split(".")) value = value && typeof value === "object" ? value[part] : undefined;
    if (value === undefined || value === null) continue;
    return firstLine(firstText(value) ?? "", 160);
  }
  return "";
}

function internalMarker(dir: string, sessionId: string): string {
  return join(dir, `codex-internal-${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}`);
}

function codexCommonArgs(input: Json, ctx: HookContext): string[] {
  const args = [...modelArgs(modelFields(input, false), true)];
  const sessionId = first(input, CODEX_SESSION_KEYS);
  if (sessionId) args.push("--external-session-id", sessionId);
  return args;
}

function codexContextArgs(input: Json): string[] {
  const args: string[] = [];
  const tokens = first(input, CODEX_TOKENS_KEYS);
  const max = first(input, CODEX_MAX_KEYS);
  if (tokens) args.push("--context-tokens", tokens);
  if (max) args.push("--context-max", max);
  return args;
}

/** extensions/codex/report-state.sh */
export function codexState(state: string, input: Json, ctx: HookContext): HookPlan {
  if (!state) return {};
  if (state === "started") {
    // After a compaction a coordinator gets its protocol back on macOS; not on Windows yet.
    if (first(input, ["source"]) === "compact") return {};
    state = "idle";
  }
  const session = paneSession(ctx.env);
  const detail = codexPrompt(input);
  if (detail.startsWith("## Memory Writing Agent:") || detail.startsWith("Memory Writing Agent:")) {
    const sessionId = first(input, CODEX_SESSION_KEYS);
    if (sessionId) {
      const dir = ctx.runtimeTmpDir ?? runtimeTmpDir(ctx.env);
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(internalMarker(dir, sessionId), `${Math.floor(Date.now() / 1000)}\n${session}\n`);
      } catch {}
    }
    return {};
  }
  const args = ["--agent", "codex", "--state", state, "--session", session];
  if (state === "working") args.push("--clear-response-preview");
  args.push(...codexCommonArgs(input, ctx));
  args.push(...(detail ? ["--intent", detail, "--clear-detail"] : ["--clear-detail"]));
  args.push(...codexContextArgs(input));
  return { report: args };
}

/** extensions/codex/stop-hook.sh: "question" when the last line ends with one. */
export function codexStop(input: Json, ctx: HookContext): HookPlan {
  if (input.stop_hook_active === true || input.stop_hook_active === "true") return { stdout: "{}\n" };
  const sessionId = first(input, CODEX_SESSION_KEYS);
  if (sessionId) {
    const marker = internalMarker(ctx.runtimeTmpDir ?? runtimeTmpDir(ctx.env), sessionId);
    if (existsSync(marker)) {
      try { unlinkSync(marker); } catch {}
      return { stdout: "{}\n" };
    }
  }
  const message = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
  const lines = nonEmptyLines(message);
  const lastLine = lines[lines.length - 1] ?? "";
  const preview = oneLine(message, 320);
  const args = ["--agent", "codex", "--session", paneSession(ctx.env)];
  args.push(...(preview ? ["--response-preview", preview] : ["--clear-response-preview"]));
  args.push(...codexCommonArgs(input, ctx));
  args.push(...codexContextArgs(input));
  if (/\?\s*$/.test(lastLine)) {
    const question = firstLine(message, 160);
    args.push("--state", "question", ...(question ? ["--detail", question] : ["--clear-detail"]));
  } else {
    args.push("--state", "idle", "--clear-detail");
  }
  return { report: args, stdout: "{}\n" };
}

// ── Kiro CLI ────────────────────────────────────────────────────────

/** Kiro's text fields: a string, or parts with data, text or content (joined with `join`). */
function kiroText(value: unknown, join: string | undefined): string | undefined {
  if (typeof value === "string") return value;
  const part = (item: any) => typeof item === "string" ? item : item && typeof item === "object" ? (item.data ?? item.text ?? item.content) : undefined;
  if (Array.isArray(value)) {
    const texts = value.map(part).filter((t): t is string => typeof t === "string" && t.length > 0);
    if (texts.length === 0) return undefined;
    return join === undefined ? texts[0] : texts.join(join);
  }
  if (value && typeof value === "object") {
    const text = part(value);
    return typeof text === "string" ? text : undefined;
  }
  return undefined;
}

function firstPresent(input: Json, keys: string[]): unknown {
  for (const key of keys) if (input[key] !== undefined && input[key] !== null) return input[key];
  return undefined;
}

/** extensions/kiro/report-state.sh. `v2` is the hook a v2 agent config embeds: Kiro v3 runs
 *  those too, under PascalCase names, and the global v3 hook already reports them. */
export function kiroReport(v2: boolean, input: Json, ctx: HookContext): HookPlan {
  const event = first(input, ["hook_event_name", "hookEventName"]) ?? "";
  if (v2 && ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"].includes(event)) return {};
  const sessionId = first(input, ["session_id", "sessionId"]);
  const tool = first(input, ["tool_name", "toolName"]) ?? "";
  const prompt = kiroText(firstPresent(input, ["prompt", "user_prompt", "userPrompt", "input", "message"]), undefined)
    || ctx.env.USER_PROMPT || "";
  const assistant = kiroText(firstPresent(input, [
    "assistant_response", "assistantResponse", "last_assistant_message", "lastAssistantMessage", "response",
  ]), "\n") ?? "";

  let state = "idle";
  let detail = "";
  let intent = "";
  let clearDetail = false;
  let preview = "";
  let clearPreview = false;
  switch (event) {
    case "agentSpawn": case "SessionStart":
      clearDetail = true;
      break;
    case "userPromptSubmit": case "UserPromptSubmit":
      state = "working";
      intent = firstLine(prompt, 160);
      clearDetail = true;
      clearPreview = true;
      break;
    case "preToolUse": case "postToolUse": case "PreToolUse": case "PostToolUse":
      state = "working";
      detail = tool.replace(/\s+/g, " ").trim().slice(0, 160);
      break;
    case "stop": case "Stop":
      preview = oneLine(assistant, 320);
      if (!preview) clearPreview = true;
      if (nonEmptyLines(assistant).slice(-3).join("\n").includes("?")) {
        state = "question";
        detail = firstLine(assistant, 160);
      } else {
        clearDetail = true;
      }
      break;
  }

  const args = ["--agent", "kiro", "--state", state, "--session", paneSession(ctx.env)];
  if (sessionId) args.push("--external-session-id", sessionId);
  if (intent) args.push("--intent", intent, "--clear-detail");
  else if (detail) args.push("--detail", detail);
  else if (clearDetail) args.push("--clear-detail");
  if (preview) args.push("--response-preview", preview);
  else if (clearPreview) args.push("--clear-response-preview");
  return { report: args };
}

// ── Dispatch ────────────────────────────────────────────────────────

/** What `agents hook <agent> <kind> [state]` does with the hook's stdin. Unknown hooks do nothing. */
export function planHook(agent: string, kind: string, state: string | undefined, input: Json, ctx: HookContext): HookPlan {
  if (agent === "claude") {
    if (kind === "state") return claudeState(state ?? "", input, ctx);
    if (kind === "stop") return claudeStop(input, ctx);
    // steer (PostToolUse) and compact (SessionStart after a compaction) serve coordinator
    // threads, which Windows does not run yet.
    return {};
  }
  if (agent === "kiro") {
    if (kind === "report") return kiroReport(state === "v2", input, ctx);
    return {};
  }
  if (agent === "codex") {
    if (kind === "state") return codexState(state ?? "", input, ctx);
    if (kind === "stop") return codexStop(input, ctx);
    return {};
  }
  return {};
}

export function parseHookInput(text: string): Json {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** The command an agent's settings run for a native hook: this CLI, then `hook` and `args`.
 *  Forward slashes and quotes only around a path with spaces, so cmd, PowerShell and Git Bash
 *  all run it the same (PowerShell would need `&` before a quoted path). */
export function nativeHookCommand(selfArgv: string[], args: string[]): string {
  const word = (value: string) => {
    const path = value.replace(/\\/g, "/");
    return /\s/.test(path) ? `"${path}"` : path;
  };
  return [...selfArgv.map(word), "hook", ...args].join(" ");
}
