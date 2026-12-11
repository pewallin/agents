// Delete From Here (Peter, 2026-12-11): a thread's or coordinator's agent forgets a message and
// everything after it. Its session is copied, cut just before the prompt that brought the message,
// and the thread goes on in the copy; the old session stays as it was (Undo goes back to it).
// Each agent keeps its sessions its own way, so each has its own cut, done while it rests:
//
//   Claude   the Claude Agent SDK's forkSession up to the message before the prompt (the SDK the
//            pinned ACP adapter installs; the CLI never carries it)
//   Codex    its app-server's thread/fork, through the turn before the prompt's
//   Pi       a new session file holding the active branch up to the entry before the prompt
//
// Any other agent (Copilot, Kiro, OpenCode), or a cut that finds no such prompt, answers why: the
// caller starts that agent afresh instead, told the record without what was deleted.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeAgentName } from "./agent-registry.js";
import { sessionTranscriptPath } from "./scanner-history.js";

/** What finds the prompt that brought the message in the agent's session: the envelope id its
 *  line carries (id="m-…", the user's messages), else its words as the line has them, else the
 *  nth line of a kind from the end (the coordinator's messages to a thread say only who wrote). */
export interface PromptNeedle {
  id?: string;
  text?: string;
  /** The coordinator's messages: the `count`th prompt from the end that is one. */
  fromCoordinator?: number;
}

export type CutResult = { session: string } | { why: string };

/** The words of a message as its delivered line has them (agent-envelope.ts): one line, `<` as `‹`. */
export function lineWords(text: string, length = 60): string {
  return text.replace(/\s+/g, " ").replace(/</g, "‹").trim().slice(0, length);
}

function lastIndex<T>(items: readonly T[], test: (item: T, index: number) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) if (test(items[index], index)) return index;
  return -1;
}

/** Which of `prompts` (the agent's own prompts, oldest first) brought the message: the latest that
 *  matches, or -1. */
export function promptIndex(prompts: string[], needle: PromptNeedle): number {
  if (needle.id) {
    const marker = `id="${needle.id}"`;
    const at = lastIndex(prompts, (prompt) => prompt.includes(marker));
    if (at >= 0) return at;
  }
  if (needle.text) {
    const words = lineWords(needle.text);
    if (words) {
      const at = lastIndex(prompts, (prompt) => prompt.replace(/\s+/g, " ").includes(words));
      if (at >= 0) return at;
    }
  }
  if (needle.fromCoordinator && needle.fromCoordinator > 0) {
    let seen = 0;
    for (let index = prompts.length - 1; index >= 0; index--) {
      if (/kind="message"[^>]*from="coordinator"|from="coordinator"[^>]*kind="message"|From your coordinator:/.test(prompts[index])) {
        seen += 1;
        if (seen === needle.fromCoordinator) return index;
      }
    }
  }
  return -1;
}

/** Cuts `session` of `agent` before the prompt that brought the message: the new session, or why
 *  it could not. `cwd` is the project's folder (Claude keeps sessions by folder). */
export async function cutSession(agent: string, session: string, cwd: string | undefined, needle: PromptNeedle, options: { claudeSdk?: () => Promise<string | undefined>; codex?: string } = {}): Promise<CutResult> {
  const name = normalizeAgentName(agent) ?? "";
  try {
    if (name === "claude") return await cutClaude(session, cwd, needle, options.claudeSdk ?? claudeSdkEntry);
    if (name === "codex") return await cutCodex(session, needle, options.codex ?? "codex");
    if (name === "pi") return cutPi(session, needle);
  } catch (error) {
    return { why: `its session could not be cut: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { why: `${agentTitle(name)} cannot forget one message in its session` };
}

function agentTitle(name: string): string {
  return { copilot: "Copilot", kiro: "Kiro", opencode: "OpenCode" }[name] ?? (name ? name.charAt(0).toUpperCase() + name.slice(1) : "Its agent");
}

const NOT_FOUND = "the message was not found in its session";
const FIRST = "the message was the first thing its session got";

// ---------------------------------------------------------------- Claude

/** The Claude Agent SDK's entry: the one the pinned adapter installed (a compiled CLI), else the one
 *  beside the adapter in node_modules. */
export async function claudeSdkEntry(): Promise<string | undefined> {
  const { pinnedClaudeAcpVersion, ensureClaudeAcpInstalled, claudeAcpInstallDir, CLAUDE_ACP_PACKAGE } = await import("./claude-acp-adapter.js");
  const { isCompiledBinary } = await import("./paths.js");
  const version = pinnedClaudeAcpVersion();
  if (isCompiledBinary() && version) {
    await ensureClaudeAcpInstalled(version);
    const sdk = join(claudeAcpInstallDir(version), "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");
    return existsSync(sdk) ? sdk : undefined;
  }
  const require = createRequire(import.meta.url);
  try {
    const adapter = require.resolve(`${CLAUDE_ACP_PACKAGE}/package.json`);
    return createRequire(adapter).resolve("@anthropic-ai/claude-agent-sdk");
  } catch {
    try { return require.resolve("@anthropic-ai/claude-agent-sdk"); } catch { return undefined; }
  }
}

/** The script run beside the SDK: lists the session's messages, or forks it up to one. */
const CLAUDE_SCRIPT = `
const [sdk, mode, session, dir, upTo] = process.argv.slice(2);
const { getSessionMessages, forkSession } = await import(sdk);
const where = dir ? { dir } : {};
if (mode === "list") {
  const messages = await getSessionMessages(session, where);
  const text = (message) => {
    const content = message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.filter((part) => part && part.type === "text").map((part) => part.text).join("\\n");
    return "";
  };
  process.stdout.write(JSON.stringify(messages.filter((entry) => !entry.parent_tool_use_id).map((entry) => ({ uuid: entry.uuid, type: entry.type, text: entry.type === "user" ? text(entry.message) : "" }))));
} else {
  const forked = await forkSession(session, { ...where, upToMessageId: upTo });
  process.stdout.write(JSON.stringify(forked));
}
`;

function runScript(script: string, args: string[], timeoutMs = 60_000): Promise<string> {
  const folder = mkdtempSync(join(tmpdir(), "agents-cut-"));
  const file = join(folder, "cut.mjs");
  writeFileSync(file, script);
  return new Promise<string>((resolve, reject) => {
    // A compiled CLI runs it with its own Bun (BUN_BE_BUN), as it runs the adapter.
    const child = spawn(process.execPath, [file, ...args], { env: { ...process.env, BUN_BE_BUN: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err = (err + chunk).slice(-2_000); });
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      rmSync(folder, { recursive: true, force: true });
      if (code === 0) resolve(out);
      else reject(new Error(err.trim().split("\n").at(-1) || `exit ${code}`));
    });
  });
}

async function cutClaude(session: string, cwd: string | undefined, needle: PromptNeedle, sdkEntry: () => Promise<string | undefined>): Promise<CutResult> {
  const sdk = await sdkEntry();
  if (!sdk) return { why: "Claude's session tools are not installed" };
  const messages = JSON.parse(await runScript(CLAUDE_SCRIPT, [sdk, "list", session, cwd ?? ""])) as Array<{ uuid: string; type: string; text: string }>;
  const users = messages.flatMap((message, index) => (message.type === "user" && message.text ? [index] : []));
  const at = promptIndex(users.map((index) => messages[index].text), needle);
  if (at < 0) return { why: NOT_FOUND };
  const before = messages[users[at] - 1];
  if (!before) return { why: FIRST };
  const forked = JSON.parse(await runScript(CLAUDE_SCRIPT, [sdk, "fork", session, cwd ?? "", before.uuid])) as { sessionId?: string };
  return forked.sessionId ? { session: forked.sessionId } : { why: "Claude made no copy of the session" };
}

// ---------------------------------------------------------------- Codex

interface CodexTurn { id?: string; items?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }> }

/** A short conversation with `codex app-server` over stdio: initialize, then `use`. */
async function withCodexAppServer<T>(codex: string, use: (request: (method: string, params: unknown) => Promise<any>) => Promise<T>, timeoutMs = 30_000): Promise<T> {
  const child = spawn(codex, ["app-server"], { stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let next = 1;
  let rest = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try { message = JSON.parse(line); } catch { continue; }
      if (typeof message.id !== "number" || !pending.has(message.id)) continue;
      const waiting = pending.get(message.id)!;
      pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message ?? "codex app-server error"));
      else waiting.resolve(message.result);
    }
  });
  const request = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const failed = new Promise<never>((_, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`codex app-server ended (${code})`)));
  });
  const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
  try {
    return await Promise.race([(async () => {
      await request("initialize", { clientInfo: { name: "agents-cut", version: "1" } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
      return await use(request);
    })(), failed]);
  } finally {
    clearTimeout(timer);
    child.kill("SIGTERM");
  }
}

function codexPromptText(turn: CodexTurn): string {
  return (turn.items ?? []).filter((item) => item.type === "userMessage").flatMap((item) => (item.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "")).join("\n");
}

async function cutCodex(thread: string, needle: PromptNeedle, codex: string): Promise<CutResult> {
  return await withCodexAppServer(codex, async (request) => {
    const read = await request("thread/read", { threadId: thread, includeTurns: true }) as { thread?: { turns?: CodexTurn[] } };
    const turns = (read.thread?.turns ?? []).filter((turn) => codexPromptText(turn));
    const at = promptIndex(turns.map(codexPromptText), needle);
    if (at < 0) return { why: NOT_FOUND };
    const before = turns[at - 1];
    if (!before?.id) return { why: FIRST };
    const forked = await request("thread/fork", { threadId: thread, lastTurnId: before.id }) as { thread?: { id?: string } };
    return forked.thread?.id ? { session: forked.thread.id } : { why: "Codex made no copy of the thread" };
  });
}

// ---------------------------------------------------------------- Pi

interface PiEntry { type?: string; id?: string; parentId?: string | null; message?: { role?: string; content?: unknown } }

function piText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((part) => part?.type === "text").map((part) => String(part.text ?? "")).join("\n");
  return "";
}

/** Pi keeps a session as a tree in one file; its model sees the branch from the last entry to the
 *  root. The copy holds that branch up to the entry before the prompt, in a file of its own beside
 *  the old one, which names it as its parent (as Pi's own /fork does). */
export function cutPi(session: string, needle: PromptNeedle, find: (agent: string, id: string) => string | undefined = sessionTranscriptPath, now = new Date()): CutResult {
  const file = find("pi", session);
  if (!file) return { why: "its session file was not found" };
  const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim());
  const parsed = lines.map((line) => { try { return JSON.parse(line) as PiEntry; } catch { return undefined; } });
  const header = parsed[0];
  if (header?.type !== "session") return { why: "its session file has no header" };
  const byID = new Map<string, number>();
  parsed.forEach((entry, index) => { if (entry?.id && index > 0) byID.set(entry.id, index); });
  const leaf = lastIndex(parsed, (entry, index) => index > 0 && Boolean(entry?.id));
  const branch: number[] = [];
  for (let index: number | undefined = leaf; index !== undefined && index > 0; ) {
    branch.unshift(index);
    const parent: string | null | undefined = parsed[index]?.parentId;
    index = parent ? byID.get(parent) : undefined;
  }
  const users = branch.filter((index) => parsed[index]?.type === "message" && parsed[index]?.message?.role === "user");
  const at = promptIndex(users.map((index) => piText(parsed[index]!.message!.content)), needle);
  if (at < 0) return { why: NOT_FOUND };
  const keep = branch.slice(0, branch.indexOf(users[at]));
  if (!keep.some((index) => parsed[index]?.type === "message" && parsed[index]?.message?.role !== "system")) return { why: FIRST };
  const id = randomUUID();
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const target = join(dirname(file), `${stamp}_${id}.jsonl`);
  const copy = [JSON.stringify({ ...header, id, timestamp: now.toISOString(), parentSession: file }), ...keep.map((index) => lines[index])];
  writeFileSync(target, `${copy.join("\n")}\n`, { mode: 0o600 });
  return { session: id };
}
