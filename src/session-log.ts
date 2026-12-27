// The session log of an ACP session: what the pane's ACP view drew, in ACP terms, one JSON line
// each, at ~/.local/share/agents-next/sessions/<harness>/<session-id>.jsonl. The pane's ACP host writes it as the
// traffic between a view (or the host itself) and the agent passes through it; a pane opens from
// it without starting its agent, and `agents session-log` reads it (over SSH too).
//
//   {v: 1, n, at, kind, …}
//   start     the first line: session, harness, cwd, and where it goes on from (previous: the
//             pane's session before it, after a /clear, an agent switch or Kiro's copy), the
//             pane, program and task, and how it began (how: {start: "respawn", why})
//   user      a prompt, as sent: text, images (as references), files; steered for one that went
//             into a running turn
//   agent     the agent's message, its chunks joined
//   thought   the agent's thinking, joined likewise
//   tool      a tool call when it settles: title, toolKind, status, locations, rawInput, its
//             content (a diff whole, text to its last 200 lines) and rawOutput
//   plan      the plan's entries as the agent last sent them
//   permission a question for permission: the tool call and the options
//   choice    the option picked for it, or cancelled
//   turnEnd   the end of a prompt's turn: stopReason, ms, counts, and the session's choices
//             (mode, model, effort) then, which a resumed session is given again
//
// One writer per file (the host that has the session); a reader skips a line it cannot parse (a
// torn last line). Lines are only appended. A session from before the log gets one when it is
// first opened through its harness: the host writes what the agent replays (P4), once.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCommonHome } from "./paths.js";
import { neverRan } from "./unrun-step.js";

export const SESSION_LOG_VERSION = 1;
/** Lines of a tool's output the log keeps: the end, where results and errors are. */
export const TOOL_OUTPUT_LINES = 200;
/** A tool's raw output kept whole up to this size; a larger one is kept as its last lines. */
const RAW_OUTPUT_BYTES = 32 * 1024;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const HARNESS = /^[a-z0-9-]{1,40}$/;

export type SessionLogKind = "start" | "user" | "agent" | "thought" | "tool" | "plan" | "permission" | "choice" | "turnEnd";

export interface SessionLogLine {
  v: number;
  n: number;
  at: string;
  kind: SessionLogKind;
  [field: string]: unknown;
}

/** Where the chain of a session goes on from, and how it began. */
export interface SessionLogOrigin {
  previous?: string;
  pane?: string;
  program?: string;
  task?: string;
  how?: { start: string; why?: string };
}

export function sessionLogsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENTS_SESSIONS_DIR || join(getCommonHome(env), "sessions");
}

export function sessionLogPath(harness: string, sessionId: string, root = sessionLogsRoot()): string {
  if (!HARNESS.test(harness)) throw new Error(`not a harness name: ${harness}`);
  if (!SESSION_ID.test(sessionId) || sessionId.startsWith(".")) throw new Error(`not a session id: ${sessionId}`);
  return join(root, harness, `${sessionId}.jsonl`);
}

/** The folder of a log's pictures: `<session>.files/<sha256>.<ext>`. */
export function sessionLogFilesDir(logPath: string): string {
  return logPath.replace(/\.jsonl$/, ".files");
}

/**
 * What a view needs to open a session from its log without the agent: the agent's initialize
 * answer, the session's choices as it last had them (modes, config options, models), its commands
 * and its last usage. Written beside the log, `<session>.meta.json`, as they change.
 */
export interface SessionLogMeta {
  initialize?: Record<string, unknown>;
  opened?: Record<string, unknown>;
  commands?: unknown[];
  usage?: Record<string, unknown>;
  /** The pane's TUI has had the session since: the log may lack its turns, so the session opens
   *  through its harness next time (whose replay fills them in), not from the log. */
  tui?: boolean;
  at?: string;
}

/** The session went back to its TUI: it opens through its harness next time (SessionLogMeta.tui). */
export function markSessionLogInTui(harness: string, sessionId: string, root = sessionLogsRoot()): void {
  try {
    const path = sessionLogPath(harness, sessionId, root);
    const meta = readSessionLogMeta(path);
    if (meta && !meta.tui) writeSessionLogMeta(path, { ...meta, tui: true });
  } catch {
    // It then opens from the log, without what the TUI did.
  }
}

/** The session takes `mode` (its TUI's, as it handed the session over) where its agent offers
 *  it: a view that opens it from its log shows the mode, and its agent is given it when it wakes
 *  (sessionLogChoices). False when the meta has no such mode. */
export function setSessionLogMode(harness: string, sessionId: string, mode: string, root = sessionLogsRoot()): boolean {
  try {
    const path = sessionLogPath(harness, sessionId, root);
    const meta = readSessionLogMeta(path);
    const opened = meta?.opened;
    if (!meta || !opened) return false;
    const valuesOf = (option: Record<string, unknown>) => (Array.isArray(option.options) ? option.options as Array<Record<string, unknown>> : [])
      .flatMap((entry) => Array.isArray(entry.options) ? entry.options as Array<Record<string, unknown>> : [entry]);
    const options = Array.isArray(opened.configOptions) ? opened.configOptions as Array<Record<string, unknown>> : [];
    const inOption = (option: Record<string, unknown>) => option.category === "mode" && valuesOf(option).some((value) => value.value === mode);
    const modes = opened.modes as { currentModeId?: unknown; availableModes?: Array<{ id?: unknown }> } | undefined;
    const inModes = modes?.availableModes?.some((candidate) => candidate.id === mode) === true;
    if (!options.some(inOption) && !inModes) return false;
    const unchanged = options.every((option) => !inOption(option) || option.currentValue === mode) && (!inModes || modes?.currentModeId === mode);
    if (unchanged) return true;
    writeSessionLogMeta(path, {
      ...meta,
      opened: {
        ...opened,
        ...(Array.isArray(opened.configOptions) ? { configOptions: options.map((option) => inOption(option) ? { ...option, currentValue: mode } : option) } : {}),
        ...(inModes ? { modes: { ...modes, currentModeId: mode } } : {}),
      },
    });
    return true;
  } catch {
    return false;
  }
}

export function sessionLogMetaPath(logPath: string): string {
  return logPath.replace(/\.jsonl$/, ".meta.json");
}

/** What to set again on a session its agent opened anew, from the meta: a request per choice. */
export function sessionLogChoices(meta: SessionLogMeta | undefined): Array<{ method: string; params: Record<string, unknown> }> {
  const opened = meta?.opened;
  if (!opened) return [];
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  for (const option of Array.isArray(opened.configOptions) ? opened.configOptions as Array<Record<string, unknown>> : []) {
    if (typeof option.id === "string" && (typeof option.currentValue === "string" || typeof option.currentValue === "boolean")) {
      requests.push({ method: "session/set_config_option", params: { configId: option.id, value: option.currentValue } });
    }
  }
  const modes = opened.modes as { currentModeId?: unknown } | undefined;
  if (requests.length === 0 && typeof modes?.currentModeId === "string") requests.push({ method: "session/set_mode", params: { modeId: modes.currentModeId } });
  const models = opened.models as { currentModelId?: unknown } | undefined;
  if (!requests.some((request) => request.params.configId === "model") && typeof models?.currentModelId === "string") {
    requests.push({ method: "session/set_model", params: { modelId: models.currentModelId } });
  }
  return requests;
}

export function readSessionLogMeta(logPath: string): SessionLogMeta | undefined {
  try {
    const value = JSON.parse(readFileSync(sessionLogMetaPath(logPath), "utf8")) as SessionLogMeta;
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeSessionLogMeta(logPath: string, meta: SessionLogMeta): void {
  const path = sessionLogMetaPath(logPath);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ ...meta, at: new Date().toISOString() }), { mode: 0o600 });
  renameSync(temporary, path);
}

/**
 * A log as the ACP updates a view draws it from: what the agent would replay on `session/load`.
 * A picture is read back from beside the log; one gone is left out.
 */
export function sessionLogUpdates(lines: SessionLogLine[], logPath?: string): Array<Record<string, unknown>> {
  const files = logPath ? sessionLogFilesDir(logPath) : undefined;
  const picture = (value: unknown): Record<string, unknown> | undefined => {
    const image = value as { type?: unknown; ref?: unknown; mimeType?: unknown; uri?: unknown; name?: unknown } | undefined;
    if (image?.type === "file" && typeof image.uri === "string") return { type: "resource_link", uri: image.uri, name: typeof image.name === "string" ? image.name : image.uri.split("/").pop() ?? image.uri };
    if (image?.type !== "image" || typeof image.ref !== "string" || !files || /[\\/]/.test(image.ref)) return undefined;
    try {
      return { type: "image", mimeType: typeof image.mimeType === "string" ? image.mimeType : "image/png", data: readFileSync(join(files, image.ref)).toString("base64") };
    } catch {
      return undefined;
    }
  };
  const updates: Array<Record<string, unknown>> = [];
  const blocks = (kind: string, text: unknown, extra: unknown) => {
    if (typeof text === "string" && text) updates.push({ sessionUpdate: kind, content: { type: "text", text } });
    for (const item of Array.isArray(extra) ? extra : []) {
      const content = picture(item);
      if (content) updates.push({ sessionUpdate: kind, content });
    }
  };
  for (const line of lines) {
    if (line.kind === "user") blocks("user_message_chunk", line.text, line.attachments);
    else if (line.kind === "agent") blocks("agent_message_chunk", line.text, line.images);
    else if (line.kind === "thought") blocks("agent_thought_chunk", line.text, undefined);
    else if (line.kind === "plan") updates.push({ sessionUpdate: "plan", entries: Array.isArray(line.entries) ? line.entries : [] });
    else if (line.kind === "tool") {
      updates.push({
        sessionUpdate: "tool_call",
        toolCallId: line.id,
        title: typeof line.title === "string" ? line.title : "",
        ...(typeof line.toolKind === "string" ? { kind: line.toolKind } : {}),
        status: line.status,
        ...(Array.isArray(line.locations) ? { locations: line.locations } : {}),
        ...(line.rawInput !== undefined ? { rawInput: line.rawInput } : {}),
        ...(Array.isArray(line.content) ? { content: (line.content as Array<Record<string, unknown>>).filter((block) => !(block?.type === "content" && (block.content as { type?: unknown } | undefined)?.type === "image")) } : {}),
        ...(line.rawOutput !== undefined ? { rawOutput: line.rawOutput } : {}),
      });
    }
  }
  return updates;
}

/** The lines of a log, those after `after` (an `n`) only; a line that does not parse is skipped. */
export function parseSessionLog(text: string, after = -1): SessionLogLine[] {
  const lines: SessionLogLine[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      const value = JSON.parse(raw) as SessionLogLine;
      if (value && typeof value === "object" && typeof value.kind === "string" && typeof value.n === "number" && value.n > after) lines.push(value);
    } catch {
      // A torn line (the writer stopped in it): the next line starts afresh.
    }
  }
  return lines;
}

/** The log of `sessionId` under any harness, if there is one. */
export function findSessionLog(sessionId: string, root = sessionLogsRoot()): { harness: string; path: string } | undefined {
  if (!SESSION_ID.test(sessionId) || sessionId.startsWith(".")) return undefined;
  let harnesses: string[];
  try {
    harnesses = readdirSync(root);
  } catch {
    return undefined;
  }
  for (const harness of harnesses) {
    const path = join(root, harness, `${sessionId}.jsonl`);
    if (HARNESS.test(harness) && existsSync(path)) return { harness, path };
  }
  return undefined;
}

export function readSessionLog(sessionId: string, options: { after?: number; root?: string } = {}): { session: string; harness: string; path: string; lines: SessionLogLine[] } | undefined {
  const found = findSessionLog(sessionId, options.root);
  if (!found) return undefined;
  let text = "";
  try { text = readFileSync(found.path, "utf8"); } catch { /* gone since */ }
  return { session: sessionId, ...found, lines: parseSessionLog(text, options.after) };
}

/** When each prompt's turn began and ended, oldest first, from a session's log: a view's history
 *  replayed through its harness has no times, so a page opened again takes them from here (C5).
 *  A steered prompt belongs to the turn it went into; a turn still under way has no end. */
export interface LoggedTurn {
  startedAt: number;
  endedAt?: number;
  /** The file edits its tool calls made, as their diffs: what the turn changed. */
  diffs?: Array<{ path: string; oldText: string | null; newText: string }>;
}

export function turnTimes(lines: SessionLogLine[]): LoggedTurn[] {
  const turns: LoggedTurn[] = [];
  for (const line of lines) {
    const at = Date.parse(line.at);
    if (!Number.isFinite(at)) continue;
    if (line.kind === "user" && line.steered !== true) turns.push({ startedAt: at });
    else if (line.kind === "turnEnd") {
      const open = turns.at(-1);
      if (open && open.endedAt === undefined) open.endedAt = at;
    } else if (line.kind === "tool" && Array.isArray(line.content)) {
      const open = turns.at(-1);
      if (!open || open.endedAt !== undefined) continue;
      for (const entry of line.content as Array<Record<string, unknown>>) {
        if (entry?.type !== "diff" || typeof entry.path !== "string" || typeof entry.newText !== "string") continue;
        (open.diffs ??= []).push({ path: entry.path, oldText: typeof entry.oldText === "string" ? entry.oldText : null, newText: entry.newText });
      }
    }
  }
  return turns;
}

/** The sessions a session goes on from, oldest first, ending with it: each log's start line
 *  names the one before it (`previous`). A session with no log ends the chain. */
export function sessionLogChain(sessionId: string, root = sessionLogsRoot()): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = sessionId;
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.unshift(current);
    const log = readSessionLog(current, { root });
    const start = log?.lines.find((line) => line.kind === "start");
    current = typeof start?.previous === "string" ? start.previous : undefined;
  }
  return chain;
}

/** The last `n` of a log, or -1 for none; and whether its end is torn (no newline). */
function lastNumber(path: string): { n: number; torn: boolean } {
  let text: string;
  try {
    const size = statSync(path).size;
    if (size === 0) return { n: -1, torn: false };
    text = readFileSync(path, "utf8");
  } catch {
    return { n: -1, torn: false };
  }
  const lines = parseSessionLog(text);
  return { n: lines.length > 0 ? lines[lines.length - 1].n : -1, torn: !text.endsWith("\n") };
}

/** The last `limit` lines of a text. */
export function lastLines(text: string, limit = TOOL_OUTPUT_LINES): string {
  const lines = text.split("\n");
  return lines.length <= limit ? text : [`… ${lines.length - limit} lines before`, ...lines.slice(-limit)].join("\n");
}

const IMAGE_EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg" };

/** One session's log, appended to by the host that has the session. */
export class SessionLogWriter {
  private n: number;

  constructor(readonly path: string, readonly sessionId: string, readonly harness: string) {
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    const last = lastNumber(path);
    this.n = last.n;
    // A line torn by a writer that stopped in it ends here; the next starts on a line of its own.
    if (last.torn) appendFileSync(path, "\n");
  }

  /** Whether the log has lines already (a session opened from the log rather than replayed). */
  get hasLines(): boolean {
    return this.n >= 0;
  }

  get lastN(): number {
    return this.n;
  }

  append(kind: SessionLogKind, fields: Record<string, unknown>, at = new Date()): SessionLogLine {
    this.n += 1;
    const line: SessionLogLine = { v: SESSION_LOG_VERSION, n: this.n, at: at.toISOString(), kind, ...fields };
    appendFileSync(this.path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    return line;
  }

  /** An image as a reference to a file beside the log, written once by its content. */
  image(mimeType: unknown, data: unknown): Record<string, unknown> | undefined {
    if (typeof data !== "string" || !data) return undefined;
    const type = typeof mimeType === "string" ? mimeType : "image/png";
    const name = `${createHash("sha256").update(data).digest("hex").slice(0, 32)}.${IMAGE_EXTENSIONS[type] ?? "bin"}`;
    const directory = sessionLogFilesDir(this.path);
    const file = join(directory, name);
    try {
      if (!existsSync(file)) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(file, Buffer.from(data, "base64"), { mode: 0o600 });
      }
    } catch {
      return { type: "image", mimeType: type, ref: null };
    }
    return { type: "image", mimeType: type, ref: name };
  }
}

/** What the log's lines go to: the file, or a buffer while an agent replays a session the log
 *  has already. */
interface LogSink {
  readonly lastN: number;
  append(kind: SessionLogKind, fields: Record<string, unknown>, at?: Date): unknown;
  image(mimeType: unknown, data: unknown): Record<string, unknown> | undefined;
}

class ReplayBuffer implements LogSink {
  readonly lines: Array<{ kind: SessionLogKind; fields: Record<string, unknown> }> = [];
  constructor(private readonly file: SessionLogWriter) {}
  get lastN(): number { return this.file.lastN; }
  append(kind: SessionLogKind, fields: Record<string, unknown>): void { this.lines.push({ kind, fields }); }
  image(mimeType: unknown, data: unknown): Record<string, unknown> | undefined { return this.file.image(mimeType, data); }
}

type Id = string | number;
interface Message {
  id?: Id | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: unknown;
}

function parse(line: string): Message | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === "object" ? value as Message : undefined;
  } catch {
    return undefined;
  }
}

interface PendingTool {
  id: string;
  title?: string;
  toolKind?: string;
  status?: string;
  locations?: unknown[];
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown[];
  startedAt: number;
}

interface OpenLog {
  file: SessionLogWriter;
  /** Where lines go now: the file, or the replay buffer. */
  writer: LogSink;
  /** The agent replays a session the log has already: what it replays is not written again. */
  replaying: "write" | "skip" | undefined;
  /** The message or thought being streamed, joined until something else comes. */
  text?: { kind: "agent" | "thought" | "user"; text: string; images: unknown[]; replay: boolean };
  tools: Map<string, PendingTool>;
  turn?: { startedAt: number; tools: number; edits: number; failed: number; prompt: string; steps: string[]; reply: string };
  /** The session's choices as the agent last said (config options, mode, model), for turnEnd. */
  config: Record<string, string>;
  lastPlan?: string;
  /** How the session began (a respawn and why), for its first turn's line. */
  how?: { start: string; why?: string };
  meta: SessionLogMeta;
}

export interface SessionLogTapOptions {
  harness: string;
  cwd?: string;
  root?: string;
  /** Where a session's chain goes on from, asked once when its log is first made. */
  origin?: (sessionId: string) => SessionLogOrigin;
  /** A log was made or opened for a session (the host keeps the pane's last session). */
  onSession?: (sessionId: string) => void;
  /** A prompt's turn ended: what it was asked, its steps (tool titles, a failed one marked) and
   *  its answer (the turn's last message), for a coordinator's conversation (conversation.ts). */
  onTurn?: (turn: SessionLogTurn) => void;
  /** A prompt's turn began (the thread record's `turn start`, threads rework step 2). */
  onTurnStart?: (sessionId: string, prompt: string) => void;
  log?: (message: string) => void;
}

export interface SessionLogTurn {
  sessionId: string;
  prompt: string;
  startedAt: Date;
  ms: number;
  steps: string[];
  reply: string;
  stopReason?: string;
  /** Why the prompt failed, when the agent answered it with an error. */
  error?: string;
  /** The JSON-RPC code of that error (ACP's authRequired is -32000). */
  errorCode?: number;
  config: Record<string, string>;
}

/**
 * Writes the session logs of what passes between clients and their agents in one host. A host
 * makes one tap and gives it every line, with the stream it is on (a view's bridge, or the host's
 * own session): request ids are per stream.
 */
export class SessionLogTap {
  private readonly logs = new Map<string, OpenLog>();
  /** Per stream: requests in flight that the log needs answered (prompts, loads, news, steers,
   *  and the agent's permission questions). */
  private readonly requests = new Map<string, { method: string; sessionId?: string; prompt?: unknown[]; toolCallId?: string; options?: unknown[] }>();

  /** Per stream: the agent's initialize answer, for the meta of the sessions it opens. */
  private readonly initialized = new Map<string, Record<string, unknown>>();
  /** Sessions being loaded that have no log yet: one is made when the agent shows it has them. */
  private readonly loading = new Set<string>();

  constructor(private readonly options: SessionLogTapOptions) {}

  private hasLog(sessionId: string): boolean {
    try {
      return existsSync(sessionLogPath(this.options.harness, sessionId, this.options.root));
    } catch {
      return false;
    }
  }

  /** The log of a session being loaded, made now that the agent shows it has the session. */
  private loaded(sessionId: string): OpenLog | undefined {
    if (!this.loading.delete(sessionId)) return this.logs.get(sessionId);
    const open = this.open(sessionId);
    if (open) open.replaying = "write";
    return open;
  }

  /** A line from a client to the agent. */
  clientLine(stream: string, line: string): void {
    const message = parse(line);
    if (!message) return;
    try { this.fromClient(stream, message); } catch (error) { this.fail(error); }
  }

  /** A line from the agent to a client. */
  agentLine(stream: string, line: string): void {
    const message = parse(line);
    if (!message) return;
    try { this.fromAgent(stream, message); } catch (error) { this.fail(error); }
  }

  /** A turn the agent began by itself (a background command of its ended, background-work.ts): no
   *  prompt opens it, so `why` stands in its place, as the line that would have. */
  ownTurnStart(sessionId: string, why: string): void {
    const open = this.logs.get(sessionId);
    if (!open || open.turn) return;
    open.turn = { startedAt: Date.now(), tools: 0, edits: 0, failed: 0, prompt: why, steps: [], reply: "" };
    try { this.options.onTurnStart?.(sessionId, why); } catch (error) { this.fail(error); }
  }

  ownTurnEnd(sessionId: string, stopReason: string): void {
    const open = this.logs.get(sessionId);
    if (!open?.turn) return;
    this.endTurn(open, sessionId, stopReason);
  }

  /** A stream ended (its view closed, its agent exited): what it streamed is written. */
  streamGone(stream: string): void {
    for (const key of [...this.requests.keys()]) if (key.startsWith(`${stream}\u0000`)) this.requests.delete(key);
    this.initialized.delete(stream);
    for (const open of this.logs.values()) { this.flushAll(open); this.saveMeta(open); }
  }

  /** Everything still being streamed, written now (the host closes). */
  flush(): void {
    for (const open of this.logs.values()) { this.flushAll(open); this.saveMeta(open); }
  }

  /** The log of a session this tap writes, if it has opened one. */
  writerOf(sessionId: string): SessionLogWriter | undefined {
    return this.logs.get(sessionId)?.file;
  }

  private fail(error: unknown): void {
    this.options.log?.(`session log: ${error instanceof Error ? error.message : String(error)}`);
  }

  private key(stream: string, id: Id): string {
    return `${stream}\u0000${String(id)}`;
  }

  private open(sessionId: string): OpenLog | undefined {
    const known = this.logs.get(sessionId);
    if (known) return known;
    let path: string;
    try {
      path = sessionLogPath(this.options.harness, sessionId, this.options.root);
    } catch {
      return undefined;
    }
    const writer = new SessionLogWriter(path, sessionId, this.options.harness);
    let how: OpenLog["how"];
    if (!writer.hasLines) {
      const origin = this.options.origin?.(sessionId) ?? {};
      const previous = origin.previous && origin.previous !== sessionId ? origin.previous : undefined;
      writer.append("start", {
        session: sessionId,
        harness: this.options.harness,
        ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
        ...(previous ? { previous } : {}),
        ...(origin.pane ? { pane: origin.pane } : {}),
        ...(origin.program ? { program: origin.program } : {}),
        ...(origin.task ? { task: origin.task } : {}),
        ...(origin.how ? { how: origin.how } : {}),
      });
      how = origin.how;
    }
    const open: OpenLog = { file: writer, writer, replaying: undefined, tools: new Map(), config: {}, meta: readSessionLogMeta(path) ?? {}, ...(how ? { how } : {}) };
    this.logs.set(sessionId, open);
    this.options.onSession?.(sessionId);
    return open;
  }

  private fromClient(stream: string, message: Message): void {
    const id = message.id;
    const params = message.params ?? {};
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (message.method === undefined) {
      // An answer from the client: to a permission question of the agent's.
      if (id === undefined || id === null) return;
      const asked = this.requests.get(this.key(stream, id));
      if (!asked || asked.method !== "session/request_permission") return;
      this.requests.delete(this.key(stream, id));
      const open = asked.sessionId ? this.logs.get(asked.sessionId) : undefined;
      if (!open) return;
      const outcome = (message.result as { outcome?: { outcome?: unknown; optionId?: unknown } } | undefined)?.outcome;
      const optionId = typeof outcome?.optionId === "string" ? outcome.optionId : undefined;
      const option = (asked.options as Array<{ optionId?: unknown; kind?: unknown }> | undefined)?.find((entry) => entry.optionId === optionId);
      this.flushText(open);
      open.writer.append("choice", {
        request: String(id),
        ...(asked.toolCallId ? { toolCallId: asked.toolCallId } : {}),
        outcome: outcome?.outcome === "selected" ? "selected" : "cancelled",
        ...(optionId ? { optionId } : {}),
        ...(typeof option?.kind === "string" ? { optionKind: option.kind } : {}),
      });
      return;
    }
    if (id === undefined || id === null) return;
    if (message.method === "initialize") {
      this.requests.set(this.key(stream, id), { method: "initialize" });
    } else if (message.method === "session/new") {
      this.requests.set(this.key(stream, id), { method: "session/new" });
    } else if ((message.method === "session/load" || message.method === "session/resume") && sessionId) {
      this.requests.set(this.key(stream, id), { method: "session/load", sessionId });
      // A session the log has already: the agent's replay of it is not written twice. One with
      // no log gets one once the agent shows it has the session (its replay or its answer): a
      // load that fails (a session never written) leaves no log behind.
      const known = this.logs.get(sessionId) ?? (this.hasLog(sessionId) ? this.open(sessionId) : undefined);
      if (known) {
        known.replaying = known.file.lastN > 0 ? "skip" : "write";
        if (known.replaying === "skip") known.writer = new ReplayBuffer(known.file);
      } else {
        this.loading.add(sessionId);
      }
    } else if ((message.method === "session/prompt" || message.method === "_session/steering") && sessionId) {
      const prompt = Array.isArray(params.prompt) ? params.prompt as unknown[] : [];
      this.requests.set(this.key(stream, id), { method: message.method, sessionId, prompt });
      if (message.method === "session/prompt") {
        const open = this.open(sessionId);
        if (!open) return;
        this.flushAll(open);
        this.writeUser(open, prompt, false);
        const text = (prompt as Array<{ type?: unknown; text?: unknown }>).filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text as string).join("\n");
        open.turn = { startedAt: Date.now(), tools: 0, edits: 0, failed: 0, prompt: text, steps: [], reply: "" };
        try { this.options.onTurnStart?.(sessionId, text); } catch (error) { this.fail(error); }
      }
    } else if (message.method === "session/set_config_option" && sessionId && typeof params.configId === "string" && typeof params.value === "string") {
      const open = this.logs.get(sessionId);
      if (!open) return;
      open.config[params.configId] = params.value;
      // An agent does not say a value its client set: the meta keeps it for a view and a resume.
      const opened = open.meta.opened;
      if (opened && Array.isArray(opened.configOptions)) {
        opened.configOptions = (opened.configOptions as Array<Record<string, unknown>>).map((option) => option.id === params.configId ? { ...option, currentValue: params.value } : option);
      }
      // Written at once: a project's page shows the level its session has (record-watch).
      this.saveMeta(open);
    } else if (message.method === "session/set_mode" && sessionId && typeof params.modeId === "string") {
      const open = this.logs.get(sessionId);
      if (!open) return;
      open.config.mode = params.modeId;
      const modes = open.meta.opened?.modes as Record<string, unknown> | undefined;
      if (open.meta.opened && modes) open.meta.opened.modes = { ...modes, currentModeId: params.modeId };
      this.saveMeta(open);
    } else if (message.method === "session/set_model" && sessionId && typeof params.modelId === "string") {
      const open = this.logs.get(sessionId);
      if (!open) return;
      open.config.model = params.modelId;
      const models = open.meta.opened?.models as Record<string, unknown> | undefined;
      if (open.meta.opened && models) open.meta.opened.models = { ...models, currentModelId: params.modelId };
    }
  }

  private fromAgent(stream: string, message: Message): void {
    const id = message.id;
    if (message.method === "session/update") {
      const sessionId = typeof message.params?.sessionId === "string" ? message.params.sessionId : undefined;
      const open = sessionId ? this.loaded(sessionId) : undefined;
      if (!open) return;
      this.update(open, message.params?.update as Record<string, unknown> | undefined, open.replaying !== undefined);
      return;
    }
    if (message.method === "session/request_permission" && id !== undefined && id !== null) {
      const params = message.params ?? {};
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
      const open = sessionId ? this.logs.get(sessionId) : undefined;
      if (!open) return;
      const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
      const options = Array.isArray(params.options) ? params.options : [];
      this.requests.set(this.key(stream, id), {
        method: "session/request_permission",
        sessionId,
        toolCallId: typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : undefined,
        options,
      });
      this.flushText(open);
      open.writer.append("permission", {
        request: String(id),
        ...(typeof toolCall.toolCallId === "string" ? { toolCallId: toolCall.toolCallId } : {}),
        ...(typeof toolCall.title === "string" ? { title: toolCall.title } : {}),
        ...(typeof toolCall.kind === "string" ? { toolKind: toolCall.kind } : {}),
        ...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}),
        options: options.map((option) => {
          const { optionId, name, kind } = option as Record<string, unknown>;
          return { optionId, name, kind };
        }),
      });
      return;
    }
    if (message.method !== undefined || id === undefined || id === null) return;
    const key = this.key(stream, id);
    const asked = this.requests.get(key);
    if (!asked) return;
    this.requests.delete(key);
    if (asked.method === "initialize") {
      if (message.result) this.initialized.set(stream, message.result);
    } else if (asked.method === "session/new") {
      const sessionId = message.result?.sessionId;
      if (typeof sessionId !== "string") return;
      const open = this.open(sessionId);
      if (open) this.opened(open, stream, message.result);
    } else if (asked.method === "session/load" && asked.sessionId) {
      if (message.error) this.loading.delete(asked.sessionId);
      const open = message.error ? this.logs.get(asked.sessionId) : this.loaded(asked.sessionId);
      if (!open) return;
      if (open.replaying) this.flushAll(open);
      if (open.writer instanceof ReplayBuffer) this.reconcile(open, open.writer);
      open.writer = open.file;
      open.replaying = undefined;
      if (!message.error) this.opened(open, stream, message.result);
    } else if (asked.method === "_session/steering" && asked.sessionId) {
      const open = this.logs.get(asked.sessionId);
      const outcome = message.result?.outcome;
      if (!open || message.error || outcome === "promptRequired") return;
      this.flushAll(open);
      this.writeUser(open, asked.prompt ?? [], false, true);
    } else if (asked.method === "session/prompt" && asked.sessionId) {
      const open = this.logs.get(asked.sessionId);
      if (!open) return;
      const stopReason = message.result?.stopReason;
      this.endTurn(open, asked.sessionId, typeof stopReason === "string" ? stopReason : undefined, message.error);
    }
  }

  private endTurn(open: OpenLog, sessionId: string, stopReason: string | undefined, error?: unknown): void {
    this.flushAll(open, true);
    const turn = open.turn;
    open.turn = undefined;
    open.writer.append("turnEnd", {
      stopReason: stopReason ?? (error ? "error" : null),
      ...(error ? { error: errorText(error) } : {}),
      ...(turn ? { ms: Date.now() - turn.startedAt, tools: turn.tools, edits: turn.edits, failed: turn.failed } : {}),
      ...(Object.keys(open.config).length > 0 ? { config: { ...open.config } } : {}),
      ...(open.how ? { how: open.how } : {}),
      // The agent's usage as it last said it (ACP usage_update: tokens in context, the cost so
      // far), so what each turn cost, a wake's against the user's, can be read back later.
      ...(open.meta.usage ? { usage: open.meta.usage } : {}),
    });
    open.how = undefined;
    this.saveMeta(open);
    if (!turn) return;
    try {
      this.options.onTurn?.({
        sessionId, prompt: turn.prompt, startedAt: new Date(turn.startedAt), ms: Date.now() - turn.startedAt,
        steps: turn.steps, reply: turn.reply, stopReason,
        ...(error ? { error: errorText(error), ...(errorCode(error) !== undefined ? { errorCode: errorCode(error) } : {}) } : {}), config: { ...open.config },
      });
    } catch (failure) {
      this.fail(failure);
    }
  }

  /** A session the agent opened on `stream`: its choices, and the meta a view opens it with. */
  private opened(open: OpenLog, stream: string, result: Record<string, unknown> | undefined): void {
    this.followOpened(open, result);
    // The agent replayed it (a load) or made it: the log is whole again.
    delete open.meta.tui;
    const initialize = this.initialized.get(stream);
    if (initialize) open.meta.initialize = initialize;
    if (result) {
      const { sessionId: _sessionId, ...opened } = result;
      open.meta.opened = opened;
    }
    this.saveMeta(open);
  }

  private saveMeta(open: OpenLog): void {
    if (!open.meta.initialize && !open.meta.opened) return;
    try {
      writeSessionLogMeta(open.file.path, open.meta);
    } catch (error) {
      this.fail(error);
    }
  }

  /**
   * A replay of a session the log has already: the turns it has after the log's last prompt (the
   * pane's TUI had the session meanwhile) are written; the rest is in the log.
   */
  private reconcile(open: OpenLog, buffer: ReplayBuffer): void {
    let logged = 0;
    try {
      logged = parseSessionLog(readFileSync(open.file.path, "utf8")).filter((line) => line.kind === "user").length;
    } catch {
      return;
    }
    let users = 0;
    let from = -1;
    for (const [index, line] of buffer.lines.entries()) {
      if (line.kind !== "user") continue;
      users += 1;
      if (users === logged + 1) { from = index; break; }
    }
    if (from < 0) return;
    for (const line of buffer.lines.slice(from)) open.file.append(line.kind, line.fields);
  }

  /** The choices a session opened with (its config options, mode and model). */
  private followOpened(open: OpenLog, result: Record<string, unknown> | undefined): void {
    if (!result) return;
    for (const option of Array.isArray(result.configOptions) ? result.configOptions as Array<Record<string, unknown>> : []) {
      if (typeof option.id === "string" && typeof option.currentValue === "string") open.config[option.id] = option.currentValue;
    }
    const modes = result.modes as { currentModeId?: unknown } | undefined;
    if (typeof modes?.currentModeId === "string" && open.config.mode === undefined) open.config.mode = modes.currentModeId;
    const models = result.models as { currentModelId?: unknown } | undefined;
    if (typeof models?.currentModelId === "string" && open.config.model === undefined) open.config.model = models.currentModelId;
  }

  private followConfig(open: OpenLog, update: Record<string, unknown> | undefined): void {
    const opened = open.meta.opened;
    if (update?.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
      open.config.mode = update.currentModeId;
      const modes = opened?.modes as Record<string, unknown> | undefined;
      if (opened && modes) opened.modes = { ...modes, currentModeId: update.currentModeId };
      this.saveMeta(open);
    } else if (update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.followOpened(open, { configOptions: update.configOptions });
      if (opened) opened.configOptions = update.configOptions;
      this.saveMeta(open);
    } else if (update?.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
      open.meta.commands = update.availableCommands;
      this.saveMeta(open);
    } else if (update?.sessionUpdate === "usage_update") {
      const { sessionUpdate: _kind, ...usage } = update;
      open.meta.usage = usage;
    }
  }

  private update(open: OpenLog, update: Record<string, unknown> | undefined, replay: boolean): void {
    const kind = update?.sessionUpdate;
    if (!update || typeof kind !== "string") return;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "user_message_chunk") {
      const textKind = kind === "agent_message_chunk" ? "agent" : kind === "agent_thought_chunk" ? "thought" : "user";
      // A live turn's own prompt is written as it was sent; an agent that echoes it adds nothing.
      if (textKind === "user" && !replay) return;
      if (open.text && open.text.kind !== textKind) this.flushText(open);
      const content = update.content as { type?: unknown; text?: unknown; mimeType?: unknown; data?: unknown; uri?: unknown; name?: unknown } | undefined;
      open.text ??= { kind: textKind, text: "", images: [], replay };
      if (content?.type === "text" && typeof content.text === "string") open.text.text += content.text;
      else if (content?.type === "image") {
        const image = open.writer.image(content.mimeType, content.data);
        if (image) open.text.images.push(image);
      } else if ((content?.type === "resource_link" || content?.type === "resource") && textKind === "user") {
        const resource = (content as { resource?: { uri?: unknown } }).resource;
        const uri = typeof content.uri === "string" ? content.uri : typeof resource?.uri === "string" ? resource.uri : undefined;
        if (uri) open.text.images.push({ type: "file", uri, ...(typeof content.name === "string" ? { name: content.name } : {}) });
      }
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      this.flushText(open);
      const toolCallId = update.toolCallId;
      if (typeof toolCallId !== "string") return;
      let tool = open.tools.get(toolCallId);
      if (neverRan(update)) {
        if (tool && open.turn) open.turn.tools -= 1;
        open.tools.delete(toolCallId);
        return;
      }
      if (!tool) {
        tool = { id: toolCallId, startedAt: Date.now() };
        open.tools.set(toolCallId, tool);
        if (open.turn) open.turn.tools += 1;
      }
      if (typeof update.title === "string") tool.title = update.title;
      if (typeof update.kind === "string") tool.toolKind = update.kind;
      if (typeof update.status === "string") tool.status = update.status;
      if (Array.isArray(update.locations)) tool.locations = update.locations;
      if (update.rawInput !== undefined) tool.rawInput = update.rawInput;
      if (update.rawOutput !== undefined) tool.rawOutput = update.rawOutput;
      if (Array.isArray(update.content)) tool.content = update.content;
      if (tool.status === "completed" || tool.status === "failed") this.writeTool(open, tool);
      return;
    }
    if (kind === "plan") {
      this.flushText(open);
      const entries = Array.isArray(update.entries) ? update.entries : [];
      const text = JSON.stringify(entries);
      if (text === open.lastPlan) return;
      open.lastPlan = text;
      open.writer.append("plan", { entries });
      return;
    }
    this.followConfig(open, update);
  }

  private writeUser(open: OpenLog, prompt: unknown[], replay: boolean, steered = false): void {
    let text = "";
    const attachments: unknown[] = [];
    for (const block of prompt as Array<Record<string, unknown>>) {
      if (block?.type === "text" && typeof block.text === "string") text += text ? `\n${block.text}` : block.text;
      else if (block?.type === "image") {
        const image = open.writer.image(block.mimeType, block.data);
        if (image) attachments.push(image);
      } else if (block?.type === "resource_link" && typeof block.uri === "string") {
        attachments.push({ type: "file", uri: block.uri, ...(typeof block.name === "string" ? { name: block.name } : {}) });
      } else if (block?.type === "resource") {
        const resource = block.resource as { uri?: unknown; text?: unknown } | undefined;
        if (typeof resource?.uri === "string") attachments.push({ type: "file", uri: resource.uri });
      }
    }
    open.writer.append("user", {
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(steered ? { steered: true } : {}),
      ...(replay ? { replay: true } : {}),
    });
  }

  private flushText(open: OpenLog): void {
    const text = open.text;
    if (!text) return;
    open.text = undefined;
    if (!text.text && text.images.length === 0) return;
    if (text.kind === "user") {
      open.writer.append("user", { text: text.text, ...(text.images.length > 0 ? { attachments: text.images } : {}), replay: true });
      return;
    }
    open.writer.append(text.kind, { text: text.text, ...(text.images.length > 0 ? { images: text.images } : {}), ...(text.replay ? { replay: true } : {}) });
    // The turn's answer is its last message: what it ends with.
    if (text.kind === "agent" && !text.replay && open.turn && text.text.trim()) open.turn.reply = text.text.trim();
  }

  /** The text being streamed, and with `tools` the calls that never said they settled. */
  private flushAll(open: OpenLog, tools = false): void {
    this.flushText(open);
    if (!tools && !open.replaying) return;
    for (const tool of [...open.tools.values()]) this.writeTool(open, tool);
  }

  private writeTool(open: OpenLog, tool: PendingTool): void {
    open.tools.delete(tool.id);
    const content = (tool.content ?? []).map(trimContent);
    const edits = content.some((block) => (block as { type?: unknown }).type === "diff") || tool.toolKind === "edit";
    if (open.turn) {
      if (edits) open.turn.edits += 1;
      if (tool.status === "failed") open.turn.failed += 1;
      if (!open.replaying) open.turn.steps.push(`${tool.status === "failed" ? "✗ " : ""}${tool.title ?? tool.toolKind ?? "tool"}`);
    }
    open.writer.append("tool", {
      id: tool.id,
      ...(tool.title !== undefined ? { title: tool.title } : {}),
      ...(tool.toolKind !== undefined ? { toolKind: tool.toolKind } : {}),
      status: tool.status ?? "pending",
      ...(tool.locations && tool.locations.length > 0 ? { locations: tool.locations } : {}),
      ...(tool.rawInput !== undefined ? { rawInput: tool.rawInput } : {}),
      ...(content.length > 0 ? { content } : {}),
      ...(tool.rawOutput !== undefined ? { rawOutput: trimRaw(tool.rawOutput) } : {}),
      ...(open.replaying ? { replay: true } : { ms: Date.now() - tool.startedAt }),
    });
  }
}

/** A tool's content block as the log keeps it: a diff whole, text to its last lines, a picture as
 *  a reference (no bytes), a terminal by its id. */
function trimContent(block: unknown): unknown {
  const value = block as { type?: unknown; content?: { type?: unknown; text?: unknown; mimeType?: unknown } };
  if (value?.type === "content" && value.content?.type === "text" && typeof value.content.text === "string") {
    return { ...value, content: { ...value.content, text: lastLines(value.content.text) } };
  }
  if (value?.type === "content" && value.content?.type === "image") {
    return { type: "content", content: { type: "image", mimeType: value.content.mimeType, ref: null } };
  }
  return block;
}

function trimRaw(raw: unknown): unknown {
  if (typeof raw === "string") return lastLines(raw);
  let text: string;
  try { text = JSON.stringify(raw); } catch { return null; }
  if (text.length <= RAW_OUTPUT_BYTES) return raw;
  return { truncated: true, tail: lastLines(text.slice(-RAW_OUTPUT_BYTES)) };
}

function errorCode(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "number" ? code : undefined;
}

function errorText(error: unknown): string {
  const message = (error as { message?: unknown } | undefined)?.message;
  return typeof message === "string" ? message.slice(0, 500) : "error";
}

/** One session of a chain as `agents session-log` gives it. */
export interface SessionLogEntry {
  session: string;
  harness?: string;
  /** How the session joined its thread (sessions.jsonl: spawn, adopt, changed, respawn). */
  via?: string;
  /** No log: a session from before the log, or one only its TUI had. */
  missing?: true;
  lines: SessionLogLine[];
}

/** The logs of sessions in order, each with the sessions it goes on from first. */
export function sessionLogEntries(sessions: Array<{ session: string; via?: string }>, options: { after?: number; root?: string } = {}): SessionLogEntry[] {
  const entries: SessionLogEntry[] = [];
  const seen = new Set<string>();
  for (const { session, via } of sessions) {
    for (const id of sessionLogChain(session, options.root)) {
      if (seen.has(id)) continue;
      seen.add(id);
      const log = readSessionLog(id, { root: options.root, after: id === session ? options.after : undefined });
      entries.push(log
        ? { session: id, harness: log.harness, ...(id === session && via ? { via } : {}), lines: log.lines }
        : { session: id, ...(id === session && via ? { via } : {}), missing: true, lines: [] });
    }
  }
  return entries;
}

/** A log line as one line of plain text. */
export function sessionLogText(line: SessionLogLine): string {
  const one = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
  switch (line.kind) {
    case "start": return `— session ${one(line.session)} (${one(line.harness)})${line.previous ? ` after ${one(line.previous)}` : ""}${(line.how as { why?: string } | undefined)?.why ? `: ${one((line.how as { why?: string }).why)}` : ""}`;
    case "user": return `> ${String(line.text ?? "")}`;
    case "agent": return String(line.text ?? "");
    case "thought": return `(thinking) ${one(line.text).slice(0, 200)}`;
    case "tool": return `  [${one(line.status)}] ${one(line.title ?? line.toolKind ?? "tool")}`;
    case "plan": return `  plan: ${(Array.isArray(line.entries) ? line.entries : []).map((entry) => `${(entry as { status?: string }).status === "completed" ? "✓" : "○"} ${one((entry as { content?: string }).content)}`).join("; ")}`;
    case "permission": return `  ? asks to ${one(line.title)}`;
    case "choice": return `  ${line.outcome === "selected" ? `→ ${one(line.optionKind ?? line.optionId)}` : "→ cancelled"}`;
    case "turnEnd": return `  · turn ended (${one(line.stopReason)}${typeof line.ms === "number" ? `, ${Math.round(line.ms / 1000)} s` : ""}${typeof line.tools === "number" ? `, ${line.tools} tools` : ""})`;
    default: return "";
  }
}
