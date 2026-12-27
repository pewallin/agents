// What one turn of an agent used, whatever the agent (Peter, 2026-12-21: "token spend must be
// measurable for the whole project, coordinator and workers, whatever the agent, afterwards").
// The ACP host writes it on the turn's end entry in its record (`usage`), and the turn's start
// entry says why it began (`cause`); `agents project usage` and the diagnostics export add them up.
//
// A turn's usage is what the agent's own files say it used between the turn's start and end:
//   Claude Code  its transcript: `message.usage` on each assistant message, once per message id.
//   Codex        its rollout: `token_count` events' running total at the two edges (input counts
//                the cached part, taken out here; output counts reasoning), and the 5 h limit.
//   Copilot      its events.jsonl: `session.usage_record` per call (1.x), else `assistant.usage`;
//                inputTokens counts the cached part. AIU spend from `copilotUsage.totalNanoAiu`.
//   Pi           its session: `message.usage` on each assistant message.
//   Kiro         credits per prompt turn (kiro-session-usage.ts): the host counts what came.
// An agent that sends ACP `token_usage` updates (a draft RFD, 2026-12) is summed by the host in the
// turn and used before any file. No content is kept: only numbers, the model and where they came
// from. A turn no reader could measure says so (`read: false`, `why`) and still counts.
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnvelopeLine } from "./agent-envelope.js";
import { sessionTranscriptPath } from "./scanner-history.js";

export interface TurnTokens {
  /** Input read at full price (not from the cache). */
  input: number;
  cachedRead: number;
  cacheWrite: number;
  /** Output, reasoning included. */
  output: number;
  /** The part of output that was reasoning, where the agent says it. */
  reasoning: number;
}

export interface TurnUsage {
  agent: string;
  model?: string;
  tokens?: TurnTokens;
  /** What the agent says the turn cost (ACP usage_update), in its currency. */
  cost?: { amount: number; currency: string };
  /** What `cost` holds besides this turn: the compaction before it, whose cost Claude says only
   *  with its next turn's. */
  costWith?: "compaction";
  /** Kiro's spend. */
  credits?: number;
  /** Spend in another unit (Copilot's AIU). */
  spend?: { amount: number; unit: string };
  /** How much of the agent's own usage limit is used after the turn (Codex's 5 h window). */
  limit?: { window: string; usedPct: number };
  source?: string;
  read: boolean;
  why?: string;
}

/** The summary of the CLI's line that lets an agent go on by itself (app-control/resume.ts). */
export const RESUME_SUMMARY = "Goes on after it was cut off";

/** How the summary of a line about an agent's own background command begins (background-work.ts). */
export const BACKGROUND_SUMMARY = "A background command";

/** Why a turn began (D3 of the proposal). */
export type TurnCause =
  | "user" | "start" | "done" | "blocked" | "question" | "answer" | "message" | "note" | "note-woke"
  | "failure" | "stall" | "resume" | "compact" | "rest-compact" | "background" | "agents";

export const emptyTokens = (): TurnTokens => ({ input: 0, cachedRead: 0, cacheWrite: 0, output: 0, reasoning: 0 });

export function addTokens(into: TurnTokens, from: Partial<TurnTokens> | undefined): TurnTokens {
  if (!from) return into;
  into.input += from.input ?? 0;
  into.cachedRead += from.cachedRead ?? 0;
  into.cacheWrite += from.cacheWrite ?? 0;
  into.output += from.output ?? 0;
  into.reasoning += from.reasoning ?? 0;
  return into;
}

export const tokenTotal = (tokens: TurnTokens | undefined): number => tokens ? tokens.input + tokens.cachedRead + tokens.cacheWrite + tokens.output : 0;

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const record = (value: unknown): Record<string, any> | undefined => (value && typeof value === "object" ? value as Record<string, any> : undefined);
const when = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : NaN);
const inside = (at: number, from: number, to: number) => Number.isFinite(at) && at >= from && at <= to;

export function jsonLines(file: string): unknown[] {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a line being written */ }
  }
  return out;
}

/** The lines of a file from a little before `from` (ms) on: a session's file can be tens of MB and a
 *  turn is at its end, so it is read from the end in growing pieces until a line is older. */
export function jsonLinesSince(file: string, from: number): unknown[] {
  let size = 0;
  try { size = statSync(file).size; } catch { return []; }
  let piece = 1 << 20;
  for (;;) {
    const start = Math.max(0, size - piece);
    const buffer = Buffer.alloc(size - start);
    let fd: number | undefined;
    try {
      fd = openSync(file, "r");
      readSync(fd, buffer, 0, buffer.length, start);
    } catch { return []; } finally { if (fd !== undefined) closeSync(fd); }
    const lines = buffer.toString("utf8").split("\n");
    if (start > 0) lines.shift(); // cut in the middle
    const out: unknown[] = [];
    let oldest = Infinity;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const value = JSON.parse(line);
        out.push(value);
        const at = when(record(value)?.timestamp);
        if (Number.isFinite(at)) oldest = Math.min(oldest, at);
      } catch { /* a line being written */ }
    }
    if (start === 0 || oldest < from) return out;
    piece *= 4;
  }
}

const notRead = (agent: string, why: string, source?: string): TurnUsage => ({ agent, read: false, why, ...(source ? { source } : {}) });

/** Claude Code: its assistant messages in the turn's time, each once. */
export function claudeTurnUsage(entries: unknown[], from: number, to: number): TurnUsage {
  const byMessage = new Map<string, Record<string, any>>();
  let model: string | undefined;
  entries.forEach((entry, index) => {
    const line = record(entry);
    const message = record(line?.message);
    if (line?.type !== "assistant" || !record(message?.usage) || !inside(when(line.timestamp), from, to)) return;
    byMessage.set(String(message?.id ?? `#${index}`), message!.usage);
    if (typeof message?.model === "string" && message.model !== "<synthetic>") model = message.model;
  });
  if (byMessage.size === 0) return notRead("claude", "no assistant message in the turn's time", "claude-transcript");
  const tokens = emptyTokens();
  for (const usage of byMessage.values()) {
    addTokens(tokens, { input: num(usage.input_tokens), cachedRead: num(usage.cache_read_input_tokens), cacheWrite: num(usage.cache_creation_input_tokens), output: num(usage.output_tokens) });
  }
  return { agent: "claude", ...(model ? { model } : {}), tokens, source: "claude-transcript", read: true };
}

/** Codex: the change of its rollout's running total between the turn's edges. */
export function codexTurnUsage(entries: unknown[], from: number, to: number): TurnUsage {
  let before: Record<string, any> | undefined;
  let after: Record<string, any> | undefined;
  let limits: Record<string, any> | undefined;
  let model: string | undefined;
  let inTurn = false;
  for (const entry of entries) {
    const line = record(entry);
    const payload = record(line?.payload);
    const at = when(line?.timestamp);
    if (!Number.isFinite(at) || at > to) continue;
    if (line?.type === "turn_context" && typeof payload?.model === "string") model = payload.model;
    if (payload?.type !== "token_count") continue;
    const total = record(record(payload.info)?.total_token_usage);
    if (total) {
      if (at < from) before = total;
      else { after = total; inTurn = true; }
    }
    if (at >= from && record(payload.rate_limits)) limits = record(payload.rate_limits);
  }
  if (!inTurn || !after) return notRead("codex", "no token_count in the turn's time", "codex-rollout");
  const take = (total: Record<string, any> | undefined) => {
    const cached = num(total?.cached_input_tokens);
    return { input: Math.max(0, num(total?.input_tokens) - cached), cachedRead: cached, cacheWrite: num(total?.cache_write_input_tokens), output: num(total?.output_tokens), reasoning: num(total?.reasoning_output_tokens) };
  };
  const end = take(after);
  const start = take(before);
  const tokens: TurnTokens = {
    input: Math.max(0, end.input - start.input),
    cachedRead: Math.max(0, end.cachedRead - start.cachedRead),
    cacheWrite: Math.max(0, end.cacheWrite - start.cacheWrite),
    output: Math.max(0, end.output - start.output),
    reasoning: Math.max(0, end.reasoning - start.reasoning),
  };
  const primary = record(limits?.primary);
  const limit = primary && typeof primary.used_percent === "number"
    ? { window: typeof primary.window_minutes === "number" ? `${Math.round(primary.window_minutes / 60)}h` : "primary", usedPct: primary.used_percent }
    : undefined;
  return { agent: "codex", ...(model ? { model } : {}), tokens, ...(limit ? { limit } : {}), source: "codex-rollout", read: true };
}

/** Copilot: its per-call usage events in the turn's time. */
export function copilotTurnUsage(entries: unknown[], from: number, to: number): TurnUsage {
  const records: Array<Record<string, any>> = [];
  const assistant: Array<Record<string, any>> = [];
  for (const entry of entries) {
    const event = record(entry);
    if (!inside(when(event?.timestamp), from, to)) continue;
    const data = record(event?.data) ?? {};
    if (event?.type === "session.usage_record") records.push(record(data.usage) ?? data);
    else if (event?.type === "assistant.usage") assistant.push(data);
  }
  // 1.x writes a record per call; older ones only assistant.usage (some with tokens, some not).
  const calls = records.length ? records : assistant;
  if (calls.length === 0) return notRead("copilot", "no usage events in the turn's time", "copilot-events");
  const tokens = emptyTokens();
  let measured = false;
  let nanoAiu: number | undefined;
  let model: string | undefined;
  for (const call of calls) {
    const cacheRead = num(call.cacheReadTokens ?? call.cachedInputTokens);
    const cacheWrite = num(call.cacheWriteTokens);
    if (typeof call.inputTokens === "number" || typeof call.outputTokens === "number") measured = true;
    addTokens(tokens, { input: Math.max(0, num(call.inputTokens) - cacheRead - cacheWrite), cachedRead: cacheRead, cacheWrite, output: num(call.outputTokens), reasoning: num(call.reasoningTokens) });
    const aiu = record(call.copilotUsage)?.totalNanoAiu;
    if (typeof aiu === "number") nanoAiu = (nanoAiu ?? 0) + aiu;
    if (typeof call.model === "string") model = call.model;
  }
  const spend = nanoAiu !== undefined ? { amount: Math.round(nanoAiu / 1e7) / 100, unit: "AIU" } : undefined;
  if (!measured && !spend) return notRead("copilot", "its usage events carry no tokens", "copilot-events");
  return { agent: "copilot", ...(model ? { model } : {}), ...(measured ? { tokens } : {}), ...(spend ? { spend } : {}), source: "copilot-events", read: true };
}

/** Pi: its assistant messages in the turn's time. */
export function piTurnUsage(entries: unknown[], from: number, to: number): TurnUsage {
  const tokens = emptyTokens();
  let cost = 0;
  let seen = false;
  let model: string | undefined;
  for (const entry of entries) {
    const line = record(entry);
    const message = record(line?.message);
    const usage = record(message?.usage);
    if (message?.role !== "assistant" || !usage || !inside(when(line?.timestamp), from, to)) continue;
    seen = true;
    addTokens(tokens, { input: num(usage.input), cachedRead: num(usage.cacheRead), cacheWrite: num(usage.cacheWrite), output: num(usage.output) });
    cost += num(record(usage.cost)?.total);
    if (typeof message?.model === "string") model = message.model;
  }
  if (!seen) return notRead("pi", "no assistant message in the turn's time", "pi-session");
  return { agent: "pi", ...(model ? { model } : {}), tokens, ...(cost > 0 ? { cost: { amount: cost, currency: "USD" } } : {}), source: "pi-session", read: true };
}

export const agentKind = (agent: string): string => {
  const kind = agent.toLowerCase().replace(/^.*\//, "");
  return kind.startsWith("kiro") ? "kiro" : kind;
};

/** Where an agent keeps its session's file, by session id (a found one is kept). */
const found = new Map<string, string>();
export function sessionFile(agent: string, session: string): string | undefined {
  const key = `${agentKind(agent)}:${session}`;
  const known = found.get(key);
  if (known && existsSync(known)) return known;
  const file = agentKind(agent) === "copilot"
    ? join(process.env.COPILOT_HOME || join(homedir(), ".copilot"), "session-state", session, "events.jsonl")
    : sessionTranscriptPath(agentKind(agent), session);
  if (file && existsSync(file)) found.set(key, file);
  return file && existsSync(file) ? file : undefined;
}

/** A turn's usage from the agent's own files, between `from` and `to` (ms). Kiro is counted by the
 *  host (credits that came in the turn), so here it says it cannot. */
export function turnUsageFromFiles(agent: string, session: string, from: number, to: number, file = sessionFile(agent, session), after = 0): TurnUsage {
  const kind = agentKind(agent);
  const readers: Record<string, (entries: unknown[], from: number, to: number) => TurnUsage> = {
    claude: claudeTurnUsage, codex: codexTurnUsage, copilot: copilotTurnUsage, pi: piTurnUsage,
  };
  const reader = readers[kind];
  if (!reader) return notRead(kind, kind === "kiro" ? "Kiro's credits are counted at the turn's end" : `${kind} keeps no usage the CLI can read`);
  if (!file) return notRead(kind, "its session file was not found");
  // Codex's total before the turn is its last count before it: read from well before.
  // A second's slack at the start, but never into the turn before (`after`: when it ended): a turn
  // that began at once had that one's last call counted in it too.
  const start = Math.max(from - 1_000, Math.min(after, from));
  return reader(jsonLinesSince(file, from - 1_000 - (kind === "codex" ? 600_000 : 0)), start, to + 1_000);
}

/** A turn's usage as the host saw it: summed ACP token_usage updates first, else the agent's
 *  files; the cost the agent said (its running total's change), Kiro's new credits. */
export function turnUsage(options: {
  agent: string; session: string; from: number; to: number;
  acpTokens?: TurnTokens; acpModel?: string; cost?: { amount: number; currency: string }; credits?: number;
  file?: string;
  /** When the turn before ended (ms). */
  after?: number;
  costWith?: "compaction";
}): TurnUsage {
  const kind = agentKind(options.agent);
  let usage: TurnUsage = options.acpTokens
    ? { agent: kind, ...(options.acpModel ? { model: options.acpModel } : {}), tokens: options.acpTokens, source: "acp-token-usage", read: true }
    : kind === "kiro" ? notRead(kind, "no credits came in the turn", "kiro-credits") : turnUsageFromFiles(kind, options.session, options.from, options.to, options.file ?? sessionFile(kind, options.session), options.after);
  if (kind === "kiro" && typeof options.credits === "number") usage = { agent: kind, credits: Math.round(options.credits * 1000) / 1000, source: "kiro-credits", read: true };
  if (options.cost && options.cost.amount > 0) usage = { ...usage, cost: options.cost, ...(options.costWith ? { costWith: options.costWith } : {}), read: true, ...(usage.read ? {} : { why: undefined }) };
  if (usage.read) delete usage.why;
  return usage;
}

/** Why a turn began, from the line that opened it: no envelope is someone typing; the CLI's lines
 *  say what they carry. The file a line names has a note beside it (`<file>.json`, deliveryLine)
 *  with each message's kind and, for a thread's note, whether the screener woke the coordinator
 *  for it; a line without one is read from its envelopes. */
export function turnCause(prompt: string, options: { compacting?: { by?: string }; read?: (file: string) => string | undefined } = {}): TurnCause {
  if (options.compacting) return options.compacting.by === "rest" ? "rest-compact" : "compact";
  const line = parseEnvelopeLine(prompt);
  if (!line) return /^\s*\/compact\b/.test(prompt) ? "compact" : "user";
  const read = options.read ?? ((file: string) => { try { return readFileSync(file, "utf8"); } catch { return undefined; } });
  type Event = { kind: string; from?: string; words?: string; summary?: string; screened?: string };
  let events: Event[] = [line];
  if (line.file) {
    let noted: { entries?: Event[] } | undefined;
    try { noted = JSON.parse(read(`${line.file}.json`) ?? ""); } catch { noted = undefined; }
    if (Array.isArray(noted?.entries) && noted!.entries.length) events = noted!.entries.filter((event) => typeof event?.kind === "string");
    else if (line.kind === "messages" || (line.count ?? 0) > 1) {
      for (const match of (read(line.file) ?? "").matchAll(/<agents-event ([^>]*)>\n?([^\n]*)/g)) {
        const attributes: Record<string, string> = {};
        for (const pair of match[1].matchAll(/([a-z-]+)="([^"]*)"/g)) attributes[pair[1]] = pair[2];
        if (attributes.kind) events.push({ kind: attributes.kind, from: attributes.from, words: attributes.words, summary: match[2] });
      }
    }
  }
  // Its own background command ended, or was stopped as it rested (background-work.ts).
  if (events.some((event) => event.from === "agents" && event.summary?.startsWith(BACKGROUND_SUMMARY))) return "background";
  const has = (test: (event: Event) => boolean) => events.some(test);
  if (has((event) => event.from === "user" || event.words === "verbatim")) return "user";
  if (has((event) => event.kind === "start")) return "start";
  const wake = events.find((event) => event.kind === "wake");
  if (wake) {
    const said = wake.summary ?? "";
    if (/ is blocked\b/.test(said)) return "blocked";
    if (/ asks you\b/.test(said)) return "question";
    if (/ has gone quiet\b| has not begun\b| has not taken\b| has been quiet\b/.test(said)) return "stall";
    if (/ stopped without| ended in its turn| pane closed\b/.test(said)) return "failure";
    return "done";
  }
  if (has((event) => event.kind === "note" && event.summary === RESUME_SUMMARY)) return "resume";
  if (has((event) => event.kind === "question")) return "question";
  if (has((event) => event.kind === "answer")) return "answer";
  if (has((event) => event.kind === "message")) return "message";
  if (has((event) => event.kind === "thread" && event.screened === "wake")) return "note-woke";
  if (has((event) => event.kind === "thread")) return "note";
  return "agents";
}

/** The causes in the order a report lists them, with the words it uses. */
export const CAUSE_NAMES: Record<TurnCause, string> = {
  user: "you wrote",
  start: "start or resume",
  done: "thread done",
  blocked: "thread blocked",
  question: "question",
  answer: "answer",
  message: "message",
  note: "note, let in",
  "note-woke": "note, screener woke",
  failure: "failure",
  stall: "stall",
  resume: "went on after its limit",
  compact: "compaction asked for",
  "rest-compact": "rest compaction",
  background: "background command",
  agents: "the CLI's own line",
};

/** The Kiro credits of a session so far, one per prompt turn. */
export { readKiroTurnCredits } from "./kiro-session-usage.js";

/** For tests: forget found files. */
export function forgetSessionFiles(): void { found.clear(); }
