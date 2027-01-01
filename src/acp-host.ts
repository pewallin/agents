// The ACP host of an agent pane (`agents acp-session`): a loopback web server that serves the
// prebuilt ACP web view and gives each WebSocket client its own process of the agent's ACP
// adapter, bridged frame per line. It knows nothing of any one agent: what to start comes from
// the agent table in acp-host-cli.ts (for Codex, codex-acp on the pane's own app-server, so the
// web view and the TUI share the thread live).
//
// Only this machine reaches it (127.0.0.1), and only a page with the pane's token can open the
// agent: the WebSocket needs the token, an Origin of this server and a Host of this server. The
// token is in the pane's metadata file (0600), which is how the app finds the host's address.
import { WorkSteps } from "./app-control/work-step.js";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, extname, join, normalize, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { getBuildInfo, getSelfArgv, getSharedCLIPath, getStateDir } from "./paths.js";
import { windowsSpawnOfArgv } from "./windows-spawn.js";
import { WebSocketServer, type WebSocket } from "ws";
import { HostedSession, type HostedView } from "./acp-hosted-session.js";
import { AcpLaunchSettingsApplier, type AcpLaunchSettings } from "./acp-launch-settings.js";
import { AcpUsageFill } from "./acp-usage-fill.js";
import { AcpPlanRecorder, readPlanFile, threadStepsPath, type PlanStep } from "./acp-plan.js";
import { acpHostEndedPath, acpHostMetadataPath, acpHostPlanPath, acpHostPromptPath } from "./acp-host-paths.js";
import { isOwnRecord } from "./coordinator-record.js";
import { KiroSteering } from "./kiro-steering.js";
import { AcpCompaction, asksToCompact, COMPACTION_TITLE, compactionWay } from "./acp-compaction.js";
import type { StateUsage } from "./scanner-state-runtime.js";
import { harnessName, MessageQueue, steerInboxDirectory } from "./acp-queue.js";
import { TerminalReader, type TerminalQuestion } from "./terminal-question.js";
import { replayTimed } from "./replay-times.js";
import { answeredInWords, appendEntry, appendRun, COMPACTING_FILE, readRecord, readRuns, recordDir, saysToUser, updateRun } from "./app-control/record.js";
import { appendThreadMessage, appendThreadTurn, endsOnQuietMark, notifyOptionValue, QUIET_MARK, readThread, seedMarker, seedThread, showsAtLeast, takeTurnNotify, takeTurnQuiet, threadUpdates } from "./app-control/conversation.js";
import { ClaudeBackground, backgroundWaitMs, commandsUnder, endCommands, stoppedForCoordinator, stoppedLine, writeBackground, type BackgroundTask } from "./background-work.js";
import { ENVELOPE_CLOSE, envelopeLine, envelopeOpening, parseEnvelopeLine } from "./agent-envelope.js";
import { PACKED_HEADERS, packedAsset } from "./packed-asset.js";
import { isPlumbingAsk, skillFolders } from "./plumbing-asks.js";
import type { Rule } from "./approvals/always-rule.js";
import { allowedRows, forget } from "./approvals/always.js";
import { AlwaysLine, ruleOfOption, type AlwaysPlace } from "./approvals/always-line.js";
import { proven, requestHash } from "./approvals/proof.js";
import { keptElsewhere, saysNo, takesPassword } from "./approvals/rule.js";
import { askWords } from "./permission-ask.js";
import { askedLine } from "./asked.js";
import { askedOfElicitation, ELICITATION_METHOD, elicitationAnswer, elicitationSaid } from "./elicitation.js";
import type { PaneRecord } from "./app-control/types.js";
import { appControlSkillDirectory } from "./app-control/self.js";
import { markSessionLogInTui, sessionLogChain, setSessionLogMode, readSessionLog, readSessionLogMeta, sessionLogChoices, sessionLogPath, sessionLogUpdates, SessionLogTap, turnTimes, type SessionLogTapOptions, type SessionLogTurn } from "./session-log.js";
import { appControlTarget, openPageBeside, paneText, ReviewStore, sessionPanes, type AppControlTarget } from "./acp-bridge.js";
import { changesSince, commitChanges, commitInfo, gitCommandSummary, pictureFile, readText, linkInfo, paneStates, peekFile, programDirectories, readBeads, resolveNames, saveAttachment, snapshotTree, treeDiff, versionsBetween, workRoots } from "./acp-peek.js";
import { sendPicture } from "./picture-response.js";

/** How long a closing host waits for its clients and requests to end before it drops them. */
const CLOSE_WITHIN_MS = 2_000;

export interface AcpHostMetadata {
  url: string;
  token: string;
  processId: number;
  /** ACP registry id of the agent the host serves. */
  agent: string;
  /**
   * live: the view shares the agent's session with its TUI (Codex, on the pane's app-server).
   * handoff: one of them has the session at a time; the view takes it over (POST /api/handoff)
   * and gives it back (POST /api/return, or Enter in the pane).
   */
  mode: "live" | "handoff";
}

/** A project record's own choice for its agent (agent-settings.ts), as session settings. */
export interface RecordSettings { model?: string; effort?: string; approvals?: string }

export interface AcpHostOptions {
  paneId: string;
  /** The agent the host serves: its ACP registry id and the name the view shows. */
  agent: { id: string; name: string };
  runtimeTempDir: string;
  /** Directory with the built web view (index.html, assets/). */
  webRoot: string;
  /** The working directory sessions are loaded with: the pane's. */
  cwd: string;
  /** How to start the agent's ACP adapter for one client. */
  agentCommand: { command: string; args: string[]; env: NodeJS.ProcessEnv };
  /** For an agent that cannot share its session: the pane's TUI hands it over and back. */
  handoff?: AcpHandoffControl;
  /** Every line between a client and its adapter, for the pane's plain-text transcript. */
  onAgentLine?: (line: string) => void;
  onClientLine?: (line: string) => void;
  /** Called when what the view's clients see changes: a permission waits (with what it asks
   *  for), a prompt runs, or neither. */
  onActivity?: (state: "needs-you" | "working" | "idle", waitingOn?: string) => void;
  /** Where the app's control socket is; defaults to the one the agents CLI uses. */
  appControl?: AppControlTarget;
  /** Keep one agent process started ahead of the next client. */
  warmSpare?: boolean;
  /** The warm spare may open the host's own session (startHostedSession); otherwise that session
   *  gets a process started for it. */
  spareCanHost?: boolean;
  /** What the pane's TUI command sets on each session that the adapter takes no option for
   *  (acp-launch-settings.ts). */
  launchSettings?: AcpLaunchSettings;
  /** The permission mode the pane's TUI showed when it handed its session over: each session
   *  the host opens takes it, over the one the command says (the user may have changed it). */
  tuiMode?: () => string | undefined;
  /** The view may turn allowing every tool call on and off (`_agents/allow_all`): an agent whose
   *  command can run tools without asking (Kiro's -a, OpenCode's --auto). It starts as
   *  `launchSettings.allowAll` says. */
  offersAllowAll?: boolean;
  /** The model, effort and approval level the pane's project record has chosen for its agent
   *  (Project Agent Settings), read as each session opens and as a resting one wakes: they are
   *  set on the session over the command's and over what it had, the level as the agent's own
   *  permissions option or its mode (acp-launch-settings settingRequest). Nothing for a pane of
   *  no record. */
  recordSettings?: () => RecordSettings | undefined;
  port?: number;
  /** The address and token of a host of this pane that ended without closing (it crashed): a
   *  view still open on it reconnects to this one. */
  reuse?: { port: number; token: string };
  log?: (message: string) => void;
  /** The agent's own log files: their last lines go into the diagnostics. */
  agentLogFiles?: string[];
  /** The pane's agent state file (state/<agent>-<pane>.json, the agent's hooks write it): the
   *  same truth the app shows, sent to the views, so a turn the TUI runs shows in them too. */
  agentStateFile?: string;
  /** The session the pane's agent has open now, for a view that has no session id yet (Codex: the
   *  thread its TUI has loaded, from the pane's app-server), and whether it is on disk yet. */
  /** The session the pane's agent has open now, for the view's /thread/current: Codex's thread,
   *  or a hand-off agent's. A null id is none yet: the view starts one. */
  currentSession?: () => Promise<{ id: string | null; persisted: boolean; busy?: boolean } | undefined>;
  /** For an agent that reports no usage over ACP: a session's context and spend as the pane's
   *  header shows them, given to the views as the agent's usage_update (acp-usage-fill.ts). */
  sessionUsage?: (sessionId: string) => StateUsage;
  /** The agent name of the pane's conversations in `agents history` (its state agent: claude,
   *  kiro, …), for the view's /resume. */
  historyAgent?: string;
  /**
   * The agent may rest (it takes its session up again cleanly, docs/acp-view-client.md): the
   * host's own session is opened from its session log with no agent process, the agent starts
   * when a view asks it for anything (the first keystroke), and stops after `idleMs` at its
   * prompt, or when the app asks (`POST /api/rest`, as it quits), unless it works, a permission
   * waits, or a view of it has the focus. Needs `sessionLog`.
   */
  rest?: { idleMs: number; /** Called as the agent is about to stop; what it returns, once it has. */ onRest?: (sessionId: string) => (() => void) | void };
  /** The host's own session would not open again, and a new one took its place (hostedPrompt):
   *  the pane's hand-off follows it, and gives what the new session is told before the line it
   *  was to take (a home subagent's seed from its record). */
  sessionReplaced?: (lost: string, replacement: string) => Promise<string | undefined>;
  /** Writes the session logs of what the views and the host's own session draw (session-log.ts):
   *  the agent's harness name, and where a session's chain goes on from. */
  sessionLog?: Omit<SessionLogTapOptions, "cwd" | "log" | "onTurn">;
  /** The program the pane coordinates now, if it does: the user's prompts from a view and each
   *  turn's answer go into its conversation (<program>/thread.jsonl, conversation.ts). */
  coordinatorProgram?: () => string | undefined;
  /** The folders a coordinator may read without asking besides its project's record: the protocol
   *  the app ships. */
  coordinatorReads?: () => readonly string[];
  /** Tells the app of a coordinator's turn that notifies the user (session-log-pane paneNotify). */
  onNotify?: (value: string) => void;
  /** The thread the pane is, if it is a worker of a project (its task in its program): its own
   *  page (presentation=thread) shows its brief. */
  ownThread?: () => { program: string; task: string } | undefined;
  /** The pane's conversations; defaults to `agents history` for the pane (paneHistory). */
  history?: (limit: number) => Promise<PaneHistory>;
}

/** The pane's conversations with its agent, as the view's /resume lists them: what `agents
 *  history --pane` says of this agent, the same list as Agents Next's Conversations. */
export interface PaneHistory {
  agent: string;
  currentSessionId: string | null;
  hasMore: boolean;
  sessions: Array<{
    sessionId: string;
    title: string;
    /** Seconds since 1970. */
    updatedAt: number;
    current?: boolean;
    resumeTarget?: string;
    resumeTargetKind?: string;
    /** Another pane (or process) has it open (session-holders.ts). */
    openIn?: { pane?: string; session?: string; window?: string; pid?: number };
  }>;
}

interface HistoryGroupPayload {
  agent?: unknown;
  tmuxPaneId?: unknown;
  currentSessionId?: unknown;
  hasMore?: unknown;
  sessions?: unknown;
}

/** The group of `agents history --json` output for `agent` in `paneId`: the pane's own, else the
 *  agent's group for the folder. */
export function pickPaneHistory(output: string, paneId: string, agent: string): PaneHistory {
  let groups: HistoryGroupPayload[] = [];
  try {
    const value = JSON.parse(output) as unknown;
    if (Array.isArray(value)) groups = value as HistoryGroupPayload[];
  } catch {
    throw new Error("agents history answered no JSON");
  }
  const ofAgent = groups.filter((group) => group.agent === agent);
  const group = ofAgent.find((entry) => entry.tmuxPaneId === paneId) ?? ofAgent[0];
  const sessions = Array.isArray(group?.sessions) ? group.sessions as PaneHistory["sessions"] : [];
  return {
    agent,
    currentSessionId: typeof group?.currentSessionId === "string" ? group.currentSessionId : null,
    hasMore: group?.hasMore === true,
    sessions: sessions
      .filter((session) => typeof session?.sessionId === "string" && typeof session.title === "string")
      .map((session) => ({
        sessionId: session.sessionId,
        title: session.title,
        updatedAt: Number(session.updatedAt) || 0,
        ...(session.current ? { current: true } : {}),
        ...(session.resumeTarget ? { resumeTarget: session.resumeTarget } : {}),
        ...(session.resumeTargetKind ? { resumeTargetKind: session.resumeTargetKind } : {}),
        ...(session.openIn ? { openIn: session.openIn } : {}),
      })),
  };
}

/** The history with the session the host has open as the current one: what the pane's view
 *  shows, which the agent's hooks may not have reported (Kiro's run in its TUI only). */
export function withCurrentSession(history: PaneHistory, sessionId: string | null | undefined): PaneHistory {
  if (!sessionId) return history;
  return {
    ...history,
    currentSessionId: sessionId,
    sessions: history.sessions.map((session) => {
      const { current: _current, openIn: _openIn, ...rest } = session;
      return session.sessionId === sessionId ? { ...rest, current: true } : session.current ? rest : session;
    }),
  };
}

/** `agents history --json --pane <pane> --agent <agent>`, run as its own process: it scans every
 *  pane, which the host's event loop is not held up by. */
export function paneHistory(paneId: string, agent: string, limit: number): Promise<PaneHistory> {
  const [command, ...prefix] = getSelfArgv();
  const args = [...prefix, "history", "--json", "--pane", paneId, "--agent", agent, "--limit", String(Math.max(1, Math.min(100, limit)))];
  return new Promise((resolveHistory, reject) => {
    execFile(command, args, { encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, AGENTS_NO_AUTO_SETUP: "1" } }, (error, stdout) => {
      if (error) { reject(new Error(`agents history failed: ${error.message}`)); return; }
      try { resolveHistory(pickPaneHistory(stdout, paneId, agent)); } catch (failure) { reject(failure); }
    });
  });
}

export interface AcpHandoffControl {
  /** Whether the view has the session now; before that no client may open the agent. */
  inView(): boolean;
  /** Takes the session over from the TUI: answers 409 with a reason while the agent works. */
  /** Gives the view the session (or "current": the one the TUI has, none if it has none yet). The
   *  answer names the session the view opens; a null session is none: the view starts one. */
  handOff(sessionId: string): Promise<{ status: number; message?: string; session?: string | null; retry?: boolean }>;
  giveBack(): Promise<void>;
  /** The agent refused a turn for want of a login: the pane's terminal offers it (Enter logs in).
   *  False when the pane cannot (its TUI has the session). */
  needsLogin?(): boolean;
  /** What the pane's terminal asks while it offers or runs the login, for the view to show it. */
  loginQuestion?(): TerminalQuestion | null;
}

/**
 * What the pane's agent is doing as its view clients see it: a prompt in flight is work, a
 * permission request waiting on an answer needs the person. Read from the traffic the host
 * carries, so the app can ask (`GET /api/state`) without speaking ACP.
 */
export class AcpActivity {
  private readonly prompts = new Set<string>();
  /** The permission requests waiting, each with what it asks for (its tool call's title). */
  private readonly asks = new Map<string, string>();
  /** The agent works on a turn it began by itself (background-work.ts). */
  ownTurn = false;

  clientLine(client: number, line: string): void {
    const message = parseMessage(line);
    if (!message) return;
    if (message.method === "session/prompt" && message.id !== undefined) this.prompts.add(`${client}:${message.id}`);
    else if (message.method === undefined && message.id !== undefined) this.asks.delete(`${client}:${message.id}`);
  }

  agentLine(client: number, line: string): void {
    const message = parseMessage(line);
    if (!message || message.id === undefined) return;
    if (message.method === "session/request_permission" || message.method === ELICITATION_METHOD) this.asks.set(`${client}:${message.id}`, message.permission || "");
    else if (message.method === undefined) this.prompts.delete(`${client}:${message.id}`);
  }

  clientGone(client: number): void {
    for (const keys of [this.prompts, this.asks]) {
      for (const key of [...keys.keys()]) if (key.startsWith(`${client}:`)) keys.delete(key);
    }
  }

  get state(): "needs-you" | "working" | "idle" {
    if (this.asks.size > 0) return "needs-you";
    return this.prompts.size > 0 || this.ownTurn ? "working" : "idle";
  }

  /** What the latest permission request waiting asks for ("git push origin main"), if any. */
  get waitingOn(): string | undefined {
    return [...this.asks.values()].reverse().find(Boolean);
  }
}

function parseMessage(line: string): { id?: string; method?: string; permission?: string } | undefined {
  try {
    const value = JSON.parse(line) as { id?: unknown; method?: unknown; params?: { toolCall?: { title?: unknown }; message?: unknown } };
    const title = value.method === "session/request_permission" ? value.params?.toolCall?.title : value.method === ELICITATION_METHOD ? value.params?.message : undefined;
    return {
      id: value.id === undefined || value.id === null ? undefined : String(value.id),
      method: typeof value.method === "string" ? value.method : undefined,
      // One line, without the Markdown code marks agents put around a command or a path.
      permission: typeof title === "string" ? title.replace(/`/g, "").replace(/\s+/g, " ").trim().slice(0, 160) || undefined : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Whether a line a view sends is a prompt of the user's (`session/prompt`). */
export function isPromptLine(line: string): boolean {
  return parseMessage(line)?.method === "session/prompt";
}

/** The cost a record's usage.json last gave its run `run`: kept by an update without one (Claude's
 *  in a turn). Another run's only when `run` goes on in the same session: the agent's figure is its
 *  session's running total, which goes on too (2026-12-22: the first turn after each rest was given
 *  all the session had cost, $11.06 for a turn of $0.91). */
export function keptCost(dir: string, run: string, session?: string): { amount: number; currency: string } | undefined {
  try {
    const usage = JSON.parse(readFileSync(join(dir, "usage.json"), "utf8")) as { run?: unknown; cost?: { amount?: unknown; currency?: unknown } };
    const cost = usage.cost;
    if (!cost || typeof cost.amount !== "number" || typeof cost.currency !== "string") return undefined;
    if (usage.run !== run) {
      const runs = readRuns(dir);
      const before = runs.find((entry) => entry.id === usage.run)?.session;
      const now = session || runs.find((entry) => entry.id === run)?.session;
      if (!before || before !== now) return undefined;
    }
    return { amount: cost.amount, currency: cost.currency };
  } catch {
    return undefined;
  }
}

/** Notes when the user sent a prompt from the pane's view, for the coordination supervisor: a
 *  worker's question for the user closes with their next prompt. Lines the host sends itself (a
 *  worker's brief, a coordinator's message) do not pass here. */
export function recordViewPrompt(path: string, at: Date = new Date()): void {
  try {
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ at: at.toISOString() })}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    // Only a hint for the supervisor.
  }
}

export interface AcpHost {
  readonly url: string;
  readonly token: string;
  readonly metadataPath: string;
  /** Ends every client and its adapter process; the host and its warm spare stay. */
  closeClients(): void;
  /** The session went back to the pane's TUI: it opens through its harness next time. */
  sessionInTui(sessionId: string): void;
  close(): Promise<void>;
  /** Starts a session the host holds itself (acp-hosted-session.ts): a view of the pane then
   *  attaches to it, and prompts (POST /api/prompt) go to it. Resolves with its id. */
  startHostedSession(existing?: string): Promise<string>;
  /** Prompts the host's own session; resolves when the turn ends. */
  hostedPrompt(text: string): Promise<void>;
  /** Resolves when a view attaches to the host's session, or after `timeoutMs`. */
  viewAttached(timeoutMs: number): Promise<boolean>;
  /** The agent's login was made again in the pane's terminal: the turn it refused goes again. */
  loggedIn(): Promise<void>;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

export { acpHostMetadataPath, acpHostRuntimeTempDir } from "./acp-host-paths.js";

export function readAcpHostMetadata(path: string): AcpHostMetadata | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<AcpHostMetadata>;
    if (typeof value.url === "string" && typeof value.token === "string" && typeof value.processId === "number"
      && typeof value.agent === "string") {
      return value as AcpHostMetadata;
    }
  } catch {}
  return undefined;
}

export function tokensMatch(expected: string, given: string | null | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The host names this server answers to; anything else (DNS rebinding) is refused. */
/** The host answers only loopback addresses (no other name, so no DNS rebinding), on any port:
 *  the phone reaches it through an SSH tunnel whose local port is another. The pane's token is
 *  what lets a client in. */
export function isLoopbackHost(host: string | undefined): boolean {
  return /^(127\.0\.0\.1|localhost):\d{1,5}$/.test(host ?? "");
}

export function isLoopbackOrigin(origin: string | undefined): boolean {
  return /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(origin ?? "");
}

/** The last lines of a log file, or why there are none. */
/** A permission's tool call as its record card keeps it: title, kind, locations, and its input
 *  with long text cut (a file write's content), so the page can say what it would do. */
export function recordedToolCall(value: unknown): { title?: string; kind?: string; rawInput?: unknown; locations?: Array<{ path: string }>; cut?: boolean } {
  const call = value && typeof value === "object" ? value as { title?: unknown; kind?: unknown; rawInput?: unknown; locations?: unknown } : {};
  // What is left out is said (`cut`): whoever allows it must know that there is more.
  let left = false;
  const most = <T>(items: T[]): T[] => { if (items.length > 50) left = true; return items.slice(0, 50); };
  const cut = (input: unknown, depth = 0, longest = 2000): unknown => {
    if (typeof input === "string") { if (input.length > longest) left = true; return input.length > longest ? `${input.slice(0, longest)}…` : input; }
    if (input && typeof input === "object" && depth > 3) { left = true; return "…"; }
    if (Array.isArray(input)) return most(input).map((item) => cut(item, depth + 1, longest));
    // A command is what is decided on: kept far longer than a file's content.
    if (input && typeof input === "object") return Object.fromEntries(most(Object.entries(input)).map(([key, item]) => [key, cut(item, depth + 1, depth === 0 && key === "command" ? 20_000 : undefined)]));
    return input;
  };
  const rawInput = call.rawInput !== undefined && call.rawInput !== null ? cut(call.rawInput) : undefined;
  const locations = Array.isArray(call.locations)
    ? call.locations.flatMap((location: { path?: unknown }) => typeof location?.path === "string" ? [{ path: location.path }] : []).slice(0, 20) : [];
  return {
    ...(typeof call.title === "string" && call.title.trim() ? { title: call.title.trim().slice(0, 2000) } : {}),
    ...(typeof call.kind === "string" ? { kind: call.kind } : {}),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(locations.length > 0 ? { locations } : {}),
    ...(left ? { cut: true } : {}),
  };
}

/** What a permission card asks, as the record has it: a yes that is proven is for exactly this. */
type PermissionAsked = { text: string; options: string[]; kinds?: string[]; tool: ReturnType<typeof recordedToolCall>; rule?: Rule };

export function tailOf(file: string, lines: number): string[] {
  try {
    const size = statSync(file).size;
    const length = Math.min(size, 256 * 1024);
    const buffer = Buffer.alloc(length);
    const fd = openSync(file, "r");
    try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
    return buffer.toString("utf8").split("\n").filter(Boolean).slice(-lines);
  } catch (error) {
    return [`(${error instanceof Error ? error.message : String(error)})`];
  }
}

/** What the view's "Copy diagnostics" gets: the host's recent log and the last ACP messages. */
export class HostDiagnostics {
  private readonly logLines: string[] = [];
  private readonly messages: string[] = [];
  agentInfo: unknown;

  constructor(private readonly limits = { log: 200, messages: 80, messageLength: 2_000 }) {}

  log(message: string): void {
    this.logLines.push(`${new Date().toISOString()} ${message}`);
    if (this.logLines.length > this.limits.log) this.logLines.shift();
  }

  /** `direction` is "view→agent" or "agent→view". */
  message(client: number, direction: string, line: string): void {
    const text = line.length > this.limits.messageLength ? `${line.slice(0, this.limits.messageLength)}…` : line;
    this.messages.push(`${new Date().toISOString()} view ${client} ${direction} ${text}`);
    if (this.messages.length > this.limits.messages) this.messages.shift();
    if (direction === "agent→view" && this.agentInfo === undefined && line.includes("\"agentInfo\"")) {
      try { this.agentInfo = (JSON.parse(line) as { result?: { agentInfo?: unknown } }).result?.agentInfo; } catch { /* not JSON */ }
    }
  }

  snapshot(): { agentInfo: unknown; log: string[]; messages: string[] } {
    return { agentInfo: this.agentInfo, log: [...this.logLines], messages: [...this.messages] };
  }
}

/** Whether a turn ended quiet by its last text alone ("·"). Not when it said something to the user:
 *  a post or a question since it began (agents end every turn on "·" once told to), or an answer
 *  above the mark in that text, which a thread is then asked to post instead of losing it. */
function endedQuiet(text: string, dir: string, startedAt: Date): boolean {
  if (!endsOnQuietMark(text) || saysToUser(text.trim().slice(0, -QUIET_MARK.length))) return false;
  const from = startedAt.getTime() - 500;
  return !readRecord(dir).some((entry) => (entry.kind === "post" || (entry.kind === "card" && entry.ask !== "permission" && !entry.terminal)) && Date.parse(entry.at) >= from);
}

export async function startAcpHost(options: AcpHostOptions): Promise<AcpHost> {
  const diagnostics = new HostDiagnostics();
  const log = (message: string) => { diagnostics.log(message); options.log?.(message); };
  const token = options.reuse?.token ?? randomBytes(32).toString("base64url");
  const webRoot = resolve(options.webRoot);
  const metadataPath = acpHostMetadataPath(options.runtimeTempDir, options.paneId);
  const children = new Set<ChildProcess>();
  const activity = new AcpActivity();
  const plan = new AcpPlanRecorder(acpHostPlanPath(metadataPath), () => options.ownThread?.());
  const promptPath = acpHostPromptPath(metadataPath);
  const reviews = new ReviewStore();
  // A coordinator's pane: its conversation with the user is kept apart from its sessions.
  const coordinatorTurn = (turn: SessionLogTurn): boolean => {
    const program = options.coordinatorProgram?.();
    if (!program) return false;
    const woke = parseEnvelopeLine(turn.prompt);
    // Quiet unless the coordinator chose to notify in this turn (R7); a turn that ends with
    // nothing to say never notifies. A turn it ended with `agents quiet` is hidden and never
    // notifies, whatever its last message says (Kiro narrates even when told to end empty).
    // Quiet hides only a turn a wake began: an answer to the user's own message always shows (a
    // Kiro that answered the user and then ran `agents quiet` hid its answer, 2026-12-02).
    const quietMarked = takeTurnQuiet(program, turn.startedAt) || endedQuiet(turn.reply, recordDir(program), turn.startedAt);
    const quiet = quietMarked && woke !== undefined && woke.from !== "user";
    if (quietMarked && !quiet) log("the coordinator ended a turn the user's message began with agents quiet; its answer shows");
    const marked = takeTurnNotify(program, turn.startedAt);
    const notify = marked && turn.reply.trim() && !quiet ? marked : undefined;
    if (marked && !notify) log(`the coordinator marked a turn to notify that ended ${quiet ? "quiet" : "without an answer"}; it stays quiet`);
    const entry = appendThreadTurn(program, {
      startedAt: turn.startedAt.toISOString(),
      ...(options.historyAgent ? { agent: options.historyAgent } : {}),
      ...(turn.config.model ? { model: turn.config.model } : {}),
      session: turn.sessionId,
      how: { start: "continue" },
      ...(woke ? { wokeBy: woke.summary } : {}),
      ms: turn.ms,
      steps: turn.steps,
      ...(turn.reply ? { reply: turn.reply } : {}),
      ...(notify ? { notify } : {}),
      ...(quiet ? { quiet: true } : {}),
    });
    if (notify) options.onNotify?.(notifyOptionValue(entry.id, entry.at, notify));
    // A view that loads the pane again shows the conversation, this turn in it (once seeded).
    const history = conversationHistory(turn.sessionId);
    if (history && hosted?.sessionId === turn.sessionId) hosted.replaceHistory(history);
    return quiet;
  };
  /** The logs of a session and the sessions it went on from in the pane, oldest first. */
  const chainLogs = (sessionId: string) => {
    const root = options.sessionLog?.root;
    const sessions = sessionLogChain(sessionId, root);
    return { sessions, logs: sessions.map((id) => readSessionLog(id, { root })?.lines ?? []) };
  };
  /**
   * A coordinator's pane drawn from its conversation (thread.jsonl), once that is seeded from its
   * sessions' logs and shows at least what they show; undefined otherwise, and the pane shows its
   * sessions (earlierSessionsHistory and the session's own history).
   */
  const conversationHistory = (sessionId: string): string[] | undefined => {
    const program = options.coordinatorProgram?.();
    if (!program || !existsSync(seedMarker(program))) return undefined;
    const thread = readThread(program, { withReplies: true });
    if (!showsAtLeast(thread, chainLogs(sessionId).logs)) return undefined;
    return threadUpdates(thread).map((update) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }));
  };
  /** Seeds the coordinator's conversation once from the logs of its sessions (P4). */
  const seedConversation = (sessionId: string) => {
    const program = options.coordinatorProgram?.();
    if (!program || existsSync(seedMarker(program))) return;
    try {
      const { sessions, logs } = chainLogs(sessionId);
      // A session from before its log has the times of its transcript, not of the replay.
      const timed = logs.map((lines, index) => replayTimed(lines, sessions[index], { program, harness: options.sessionLog?.harness, cwd: options.cwd }));
      if (seedThread(program, timed, sessions)) log(`seeded the coordinator's conversation from ${sessions.length} session log(s)`);
    } catch (error) {
      log(`the coordinator's conversation was not seeded: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  /**
   * What a coordinator's pane shows before its session's own history: the sessions it went on
   * from in the pane (a run that started fresh), each from its log, drawn as the current session's
   * updates. Never less than the session's own history: thread.jsonl holds only the conversation
   * since the build that writes it, so a pane drawn from it alone lost everything before (Peter,
   * 2026-11-26: the history was gone after a wake).
   */
  const earlierSessionsHistory = (sessionId: string): string[] => {
    if (!options.coordinatorProgram?.()) return [];
    const root = options.sessionLog?.root;
    return sessionLogChain(sessionId, root).slice(0, -1).flatMap((earlier) => {
      const log = readSessionLog(earlier, { root });
      return log ? sessionLogUpdates(log.lines, log.path) : [];
    }).map((update) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }));
  };
  // The thread record (threads rework, step 2): the pane's agent session is one subagent (a run) of
  // the coordinator or thread it works for, and each of its turns a start and an end there.
  const ownRecord = (): string | undefined => {
    const program = options.coordinatorProgram?.();
    if (program) return recordDir(program);
    const own = options.ownThread?.();
    return own ? recordDir(own.program, own.task) : undefined;
  };
  // A subagent the CLI started in the agents' home carries its run (@agents_run); any other pane's
  // agent session is a run of its own.
  let homeRun: string | undefined | null = null;
  const runOf = (sessionId: string) => {
    if (homeRun === null) {
      // Only inside tmux (the pane the host runs in); never a guess at another server.
      if (!process.env.TMUX) homeRun = undefined;
      else try {
        homeRun = execFileSync("tmux", ["show-options", "-p", "-q", "-v", "-t", options.paneId, "@agents_run"], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
      } catch {
        homeRun = undefined;
      }
    }
    return homeRun ?? `run-${sessionId}`;
  };
  /** What a thread's agent writes in its turn, until it does something else: text to the user that
   *  it works on after (a tool, thinking) wakes its coordinator once (enqueueWorkerWrote). Text that
   *  ends its turn is its answer, which it posts. */
  let writing = "";
  /** What the agent wrote to the user in this turn (by saysToUser), when: what it did not post by
   *  the turn's end it is asked to post (askToPost). */
  let saidInTurn: Array<{ at: number; text: string }> = [];
  /** The turn under way is the host's own ask to post: it is not asked again after it. */
  let askedToPost = false;
  /** When the turn under way began: a turn that posted (or asked the user) since then is not
   *  asked to post what it wrote. */
  let turnStartedAt = 0;
  /** When the agent last began a tool in this turn: text that ends a turn right after a post or a
   *  question (Claude sums up what it posted) is said already. */
  let lastToolAt = 0;
  /** Why a hook refused its tools in this turn, when one errored: the turn then failed, whatever
   *  the agent said after (Peter's work Mac, 2026-12-07: a stray Copilot hook errored, every tool
   *  was denied, even \`agents post\`, and the page stayed silent). */
  let hookRefused: string | undefined;
  /** Whether a turn is under way (a prompt went to the agent and its end has not come). What the
   *  agent says outside one is no news: a session/load replays the whole session as updates, and
   *  each paragraph of it went to the coordinator again as written just now (Peter's work Mac,
   *  2026-12-07: some thirty old lines queued for it at once when the app started again). */
  let turnOpen = false;
  let compactedInTurn = false;
  /** The compaction's step in this turn, as the agent shows it: how it went, and why not. */
  let compactStep: { id: unknown; status?: string; error?: string } | undefined;
  /** When the turn before this one ended: what its agent's file says until then is that turn's. */
  let lastTurnEndedAt = 0;
  /** What the turn under way began from, to say what it used when it ends (turn-usage.ts): the
   *  agent's running cost, Kiro's credits so far, and the ACP token_usage updates it sent. The
   *  module loads beside the host (it reads the agents' files), so the host's start waits on none
   *  of it. */
  let usageAtStart: { cost?: number; kiroTurns?: number; afterCompaction?: boolean } = {};
  /** What the session had cost when a compaction took usage.json, and its size with it. */
  let costHeld: { session: string; cost: { amount: number; currency: string } } | undefined;
  const sessionCost = (dir: string, sessionId: string) =>
    keptCost(dir, runOf(sessionId), sessionId) ?? (costHeld?.session === sessionId ? costHeld.cost : undefined);
  let acpTurnTokens: { tokens: import("./turn-usage.js").TurnTokens; model?: string } | undefined;
  let usageReaders: typeof import("./turn-usage.js") | undefined;
  void import("./turn-usage.js").then((module) => { usageReaders = module; }).catch(() => undefined);
  /** What a failed turn met, and how the agent's own file says a turn ended (agent-trouble.ts). */
  let troubles: typeof import("./agent-trouble.js") | undefined;
  void import("./agent-trouble.js").then((module) => { troubles = module; }).catch(() => undefined);
  const usageAgent = () => options.historyAgent ?? options.agent.id;
  /** What the turn of `sessionId` used, read when it ends; nothing when the host cannot say. */
  const turnUsageNow = (dir: string, sessionId: string): import("./turn-usage.js").TurnUsage | undefined => {
    if (!usageReaders || !sessionId || !turnStartedAt) return undefined;
    try {
      const agent = usageReaders.agentKind(usageAgent());
      const kept = sessionCost(dir, sessionId);
      // The agent's cost is its session's running total: the turn's is the change. Where the total
      // before the turn is not known, neither is the turn's; one that is less has begun again.
      const before = usageAtStart.cost;
      const spent = !kept || before === undefined ? 0 : kept.amount < before ? kept.amount : kept.amount - before;
      const cost = kept && spent > 0 ? { amount: Math.round(spent * 10_000) / 10_000, currency: kept.currency } : undefined;
      let credits: number | undefined;
      if (agent === "kiro" && usageAtStart.kiroTurns !== undefined) {
        const turns = usageReaders.readKiroTurnCredits(sessionId);
        if (turns.length > usageAtStart.kiroTurns) credits = turns.slice(usageAtStart.kiroTurns).reduce((sum, value) => sum + value, 0);
      }
      return usageReaders.turnUsage({ agent, session: sessionId, from: turnStartedAt, to: Date.now(), after: lastTurnEndedAt, ...(cost && usageAtStart.afterCompaction ? { costWith: "compaction" as const } : {}), ...(acpTurnTokens ? { acpTokens: acpTurnTokens.tokens, acpModel: acpTurnTokens.model } : {}), ...(cost ? { cost } : {}), ...(credits !== undefined ? { credits } : {}) });
    } catch (error) {
      log(`reading the turn's usage: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };
  /** A line the host prompts its own session with, while it may ask again (hostedPrompt): an
   *  attempt its agent refused for want of the session is no turn, and Stop ends the waiting. */
  let promptRetry: { cancelled: boolean } | undefined;
  /** The attempt under way asks again: its turn began with the first. */
  let promptAgain = false;
  /** A coordinator whose context was compacted lost what it knew of its threads: it gets where
   *  each open one stands with its next line (Peter, 2026-12-08). */
  const reseedThreads = () => {
    const program = options.coordinatorProgram?.();
    if (!program || !process.env.TMUX) return;
    let uuid = "";
    try { uuid = execFileSync("tmux", ["show-options", "-p", "-q", "-v", "-t", options.paneId, "@agents_uuid"], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { uuid = ""; }
    if (!uuid) return;
    void Promise.all([import("./app-control/messages.js"), import("./app-control/threads.js")]).then(([messages, threads]) => {
      if (messages.enqueueThreadsNow(program, uuid, threads.threadsDigest(program))) log("the coordinator's context was compacted: its threads' digest waits for its next line");
    }).catch((error) => log(`the threads' digest after a compaction: ${error instanceof Error ? error.message : String(error)}`));
  };
  const noteWriting = (line: string) => {
    if (!homeRun || !turnOpen) return;
    const message = parseJson(line) as { method?: unknown; params?: { update?: Record<string, unknown> } } | undefined;
    const update = message?.method === "session/update" ? message.params?.update : undefined;
    if (!update) return;
    const kind = update.sessionUpdate;
    if ((kind === "tool_call" || kind === "tool_call_update") && update.status === "failed") hookRefused ??= hookRefusal(update);
    // The agent compacted its context in the turn (by itself, or asked to).
    if (kind === "tool_call" && update.title === COMPACTION_TITLE) {
      compactedInTurn = true;
      compactStep = { id: update.toolCallId };
    }
    if ((kind === "tool_call" || kind === "tool_call_update") && compactStep && update.toolCallId === compactStep.id && typeof update.status === "string") {
      compactStep.status = update.status;
      if (update.status === "failed") {
        compactedInTurn = false;
        const said = (Array.isArray(update.content) ? update.content as Array<{ content?: { text?: unknown } }> : []).map((piece) => piece?.content?.text).find((text): text is string => typeof text === "string");
        compactStep.error = said?.replace(/^Compaction failed:\s*/i, "").trim() || undefined;
      }
    }
    if (kind === "agent_message_chunk") {
      const content = update.content as { type?: unknown; text?: unknown } | undefined;
      if (content?.type === "text" && typeof content.text === "string") writing += content.text;
      return;
    }
    if (kind !== "tool_call" && kind !== "agent_thought_chunk") return;
    if (kind === "tool_call") lastToolAt = Date.now();
    const text = writing;
    writing = "";
    const own = options.ownThread?.();
    // Its agent's error line (Copilot's quota) is the turn's failure, said on its page, not words for the user.
    if (!own || !saysToUser(text) || agentErrorReply({ reply: text })) return;
    saidInTurn.push({ at: Date.now(), text });
    let parent = "";
    try {
      parent = execFileSync("tmux", ["show-options", "-p", "-q", "-v", "-t", options.paneId, "@agents_parent"], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch { parent = ""; }
    // Loaded when needed: the supervisor's modules import much of the CLI, which the host does not.
    void Promise.all([import("./app-control/messages.js"), import("./app-control/supervisor-control.js")]).then(([messages, supervisor]) => {
      messages.enqueueWorkerWrote(own.program, parent || "coordinator", own.task, text);
      supervisor.ensureSupervisor(own.program);
      log(`told the coordinator that ${own.task} wrote to the user while still working`);
    }).catch((error) => log(`telling the coordinator what the agent wrote: ${error instanceof Error ? error.message : String(error)}`));
  };
  const recordTurnStart = (sessionId: string, prompt = "") => {
    turnOpen = true;
    if (!promptAgain) turnStartedAt = Date.now();
    compactedInTurn = false;
    compactStep = undefined;
    writing = "";
    saidInTurn = [];
    lastToolAt = 0;
    // Asked again: the turn the page shows began with the first attempt.
    if (promptAgain) return;
    const dir = ownRecord();
    if (!dir) return;
    const known = readRuns(dir).find((run) => run.id === runOf(sessionId));
    if (known && !known.session) updateRun(dir, known.id, { session: sessionId });
    // A session that has offered no commands by its first turn does not compact (an old Copilot
    // offers none); a list that comes later still says it does (noteNow).
    if (known && known.compacts === undefined) updateRun(dir, known.id, { compacts: false });
    if (!known) {
      appendRun(dir, { id: runOf(sessionId), agent: options.historyAgent ?? options.agent.id, session: sessionId, start: "fresh", startedAt: new Date().toISOString() });
    }
    // A turn the CLI's own note or a wake began answers no message of the user's: its page does not
    // give it the one that waits (that one's turn is still to come).
    const opened = parseEnvelopeLine(prompt);
    const woke = opened?.from === "agents" && (opened.kind === "note" || opened.kind === "wake");
    // Why it began, and where its usage starts from (turn-usage.ts).
    const cause = usageReaders?.turnCause(prompt, asksToCompact(prompt) ? { compacting: compactionAsked(dir) } : {});
    acpTurnTokens = undefined;
    const turns = readRecord(dir).filter((entry) => entry.kind === "turn");
    const fresh = known?.start !== "continued" && !turns.some((entry) => entry.run === runOf(sessionId));
    const ended = turns.filter((entry) => entry.phase === "end").at(-1);
    usageAtStart = {
      cost: sessionCost(dir, sessionId)?.amount ?? (fresh ? 0 : undefined),
      // Claude says a compaction's cost only with its next turn's.
      ...(ended?.outcome === "compacted" && !ended.usage?.cost ? { afterCompaction: true } : {}),
    };
    if (usageReaders && usageReaders.agentKind(usageAgent()) === "kiro") {
      try { usageAtStart.kiroTurns = usageReaders.readKiroTurnCredits(sessionId).length; } catch { /* unread */ }
    }
    appendEntry(dir, { kind: "turn", run: runOf(sessionId), phase: "start", ...(woke ? { woke: true } : {}), ...(cause ? { cause } : {}) });
    workSteps.reset();
  };
  /** The compaction asked for of the record's agent (by the page, or before a rest), until it is done. */
  const compactionAsked = (dir: string): { by?: string; at?: string } | undefined => {
    try { return JSON.parse(readFileSync(join(dir, COMPACTING_FILE), "utf8")) as { by?: string; at?: string }; } catch { return undefined; }
  };
  const ownTurnEnd = (turn: SessionLogTurn) => {
    try {
      return troubles?.sessionTurnEnd(usageAgent(), turn.sessionId, turn.startedAt.getTime());
    } catch (error) {
      log(`reading how the turn ended: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };
  const recordTurnEnd = (turn: SessionLogTurn, quiet: boolean) => {
    turnOpen = false;
    // A turn the agent refused for want of a login: the pane's terminal offers the login, and
    // the turn goes again once it is made (loggedIn). Said on the page as what it is.
    const login = turnWantsLogin(turn);
    if (login) {
      loginRetry = turn.prompt;
      const offered = options.handoff?.needsLogin?.() ?? false;
      log(`${options.agent.name} is not logged in (${turn.error ?? "no reason"})${offered ? ": the pane's terminal offers the login" : ""}`);
    }
    // The text that ended the turn is its answer: to the user when it says something to them.
    // Its time is its last tool's: a post or question that tool made covers it.
    if (homeRun && options.ownThread?.() && saysToUser(writing)) saidInTurn.push({ at: lastToolAt || Date.now(), text: writing });
    const lastText = writing;
    lastToolAt = 0;
    writing = "";
    const said = saidInTurn;
    saidInTurn = [];
    const asked = askedToPost;
    askedToPost = false;
    const dir = ownRecord();
    if (!dir) return;
    // A thread that ended a turn with `agents quiet`: nothing for the user, so no ask to post and no
    // reminder. Only a turn something other than the user's own message began (as for a coordinator).
    if (!quiet && options.ownThread?.()) {
      const marked = takeTurnQuiet(dir, turn.startedAt) || endedQuiet(lastText, dir, turn.startedAt);
      const woke = parseEnvelopeLine(turn.prompt);
      quiet = marked && woke !== undefined && woke.from !== "user";
      if (marked && !quiet) log("the thread ended a turn the user's message began with agents quiet; it is asked for its answer");
    }
    // An agent that sends no usage of its own (Kiro): what its state says after the turn.
    try {
      const usage = options.sessionUsage?.(turn.sessionId);
      if (usage?.contextTokens || usage?.spend !== undefined) noteUsage(turn.sessionId, usage.contextTokens ?? 0, usage.contextMax, usage.spend !== undefined ? { amount: usage.spend, currency: usage.spendUnit ?? "" } : undefined);
    } catch { /* the page's warning only */ }
    // A compaction: housekeeping, said quietly whichever way it went, never a failed turn. Its prompt
    // tells it, not the mark: Compact pressed while a turn runs waits for that turn's end, which was
    // then taken for the compaction's (the user's own question ended as "Not compacted", unanswered).
    // The mark stays for the compaction still to come; an older one's never came.
    const compacts = asksToCompact(turn.prompt);
    if (compacts || Date.parse(compactionAsked(dir)?.at ?? "") < turn.startedAt.getTime()) rmSync(join(dir, COMPACTING_FILE), { force: true });
    if (compacts) {
      // An agent may end the turn as any other and have compacted nothing: at its usage limit Claude
      // did so in 0.4 s, and the page said Compacted over a context as large as before (2026-12-22).
      const claude = /^claude/.test(usageAgent());
      const filed = turn.error ? undefined : ownTurnEnd(turn);
      const why = turn.error
        ?? (turn.stopReason === "refusal" || turn.stopReason === "cancelled" ? turn.stopReason : undefined)
        ?? (compactStep?.status === "failed" ? compactStep.error ?? "its compaction failed" : undefined)
        ?? (filed?.outcome === "failed" ? filed.text ?? "its compaction failed" : undefined)
        ?? agentErrorReply(turn)
        // Claude shows a step for each compaction it makes: with none, its answer says why.
        ?? (claude && homeRun && !compactStep ? turn.reply.trim().split("\n")[0] || "it compacted nothing" : undefined);
      const failed = why !== undefined;
      // What the gauge and the warning read is from before the compaction unless the agent said
      // its size since: they go until it says it again.
      try {
        const usage = JSON.parse(readFileSync(join(dir, "usage.json"), "utf8")) as { at?: string };
        if (!failed && (!usage.at || Date.parse(usage.at) <= turn.startedAt.getTime())) {
          const cost = sessionCost(dir, turn.sessionId);
          if (cost) costHeld = { session: turn.sessionId, cost };
          rmSync(join(dir, "usage.json"), { force: true });
        }
      } catch { /* none */ }
      const compactUsage = turnUsageNow(dir, turn.sessionId);
      lastTurnEndedAt = Date.now();
      if (claude && !failed && compactUsage && !compactUsage.read) compactUsage.why = "Claude says a compaction's cost with its next turn's";
      appendEntry(dir, { kind: "turn", run: runOf(turn.sessionId), phase: "end", outcome: failed ? "compact-failed" : "compacted", ...(why ? { why: why.slice(0, 300) } : {}), ...(compactUsage ? { usage: compactUsage } : {}) });
      compactedInTurn = false;
      if (!failed) reseedThreads();
      return;
    }
    if (compactedInTurn) {
      compactedInTurn = false;
      reseedThreads();
    }
    const refused = hookRefused;
    hookRefused = undefined;
    // A turn the agent ended with `agents quiet` has done its part: an error its agent answers
    // after that is no failure of the work. Kiro answers "Internal error" when the turn's last
    // message is empty, as a quiet turn's is (Peter's work Mac, 2026-12-19: every quiet turn of
    // his Kiro coordinator showed as failed).
    const quietError = quiet && turn.error && !login ? turn.error : undefined;
    if (quietError) log(`the turn ended quiet; its agent then answered an error, left out of its record: ${quietError}`);
    // An agent that answers a failed model call with the error as its reply (Copilot's "Error: You
    // have exceeded your monthly quota", end_turn): a failed turn, said as what it is, never a quiet
    // ok turn that is reminded to post (2026-12-19: the user's messages went unanswered in silence).
    const replied = turn.error ? undefined : agentErrorReply(turn);
    // What its own session file says, first: a turn that ran out of usage can end as any other over
    // ACP, with the error as its answer (agent-trouble.ts).
    const own = quiet || turn.stopReason === "cancelled" ? undefined : ownTurnEnd(turn);
    const filed = own?.outcome === "failed" && own.text ? `${options.agent.name}: ${own.text}` : undefined;
    const error = quietError ? undefined : filed ?? turn.error ?? (replied ? `${options.agent.name}: ${replied}` : undefined);
    const outcome = error || turn.stopReason === "refusal" || refused ? "failed" : turn.stopReason === "cancelled" ? "stopped" : quiet ? "quiet" : "ok";
    const why = login ? `${options.agent.name} is not logged in (${turn.error})` : error ?? (refused ? `a ${options.agent.name} hook errored and refused its tools: ${refused}` : outcome === "failed" ? turn.stopReason : undefined);
    const trouble = !error ? undefined : login ? { kind: "login" as const } : own?.trouble ?? troubles?.troubleOf(error);
    const usage = turnUsageNow(dir, turn.sessionId);
    lastTurnEndedAt = Date.now();
    appendEntry(dir, { kind: "turn", run: runOf(turn.sessionId), phase: "end", outcome, ...(why ? { why: why.slice(0, 300) } : {}), ...(login ? { login: true } : {}), ...(trouble ? { trouble } : {}), ...(usage ? { usage } : {}) });
    // A question the agent has had the user's answer to in words is answered: it no longer waits.
    const answered = answeredInWords(readRecord(dir));
    if (answered) appendEntry(dir, { kind: "answer", card: answered.card });
    // A quiet turn has nothing for the user: it is not asked to post what it wrote.
    if (outcome === "ok") askToPost(dir, said, asked);
  };
  /** What the agent wrote to the user in its turn and posted nothing after (Peter, 2026-12-04: a
   *  Kiro turn ended on its plan and a question, the page said only "Worked 1m"): the agent is asked
   *  once, in a wake the page does not show, to post it in its own words or ask; a turn that was
   *  that ask and still posted nothing tells its coordinator what it wrote instead. */
  const askToPost = (dir: string, said: Array<{ at: number; text: string }>, asked: boolean) => {
    const own = options.ownThread?.();
    if (!own || said.length === 0) return;
    // A turn that posted, or asked the user, has said its piece: what it wrote besides is not held
    // against it, before or after the post. Its last words often restate the post, and the ask
    // then made it post twice or go quiet over its own answer (Peter's work Mac, 2026-12-11).
    const posted = readRecord(dir).filter((entry) => entry.kind === "post" || (entry.kind === "card" && entry.ask !== "permission" && !entry.terminal));
    if (posted.some((entry) => Date.parse(entry.at) >= turnStartedAt - 500)) return;
    const unposted = said;
    if (asked) {
      let parent = "";
      try { parent = execFileSync("tmux", ["show-options", "-p", "-q", "-v", "-t", options.paneId, "@agents_parent"], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { parent = ""; }
      void Promise.all([import("./app-control/messages.js"), import("./app-control/supervisor-control.js")]).then(([messages, supervisor]) => {
        messages.enqueueWorkerWrote(own.program, parent || "coordinator", own.task, unposted.map((piece) => piece.text.trim()).join("\n\n"));
        supervisor.ensureSupervisor(own.program);
        log(`${own.task} posted nothing when asked; told its coordinator what it wrote`);
      }).catch((error) => log(`telling the coordinator what the agent wrote: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    askedToPost = true;
    const quoted = unposted.map((piece) => `> ${piece.text.trim().split("\n")[0].slice(0, 160)}`).join("\n");
    trackedPrompt(`${envelopeOpening({ kind: "note", from: "agents" })}
The user does not see what you write in a turn, only what you post. In the turn that just ended you wrote this to them and did not post it:
${quoted}
Post it now in your own words with \`agents post\` (add \`--notify waiting\` when you wait on them, and say what you wait for), or ask with \`agents ask --user\`. The post stands on its own: when they are to decide, include what the decision rests on (the plan, the options and your pick) or link the file or PR that holds it; never point at "above" or your session, which they cannot see. Post nothing else; if it is said already, or it is only how the work goes with nothing in it for them, end this turn without a word.
${ENVELOPE_CLOSE}`);
    log(`asked ${own.task} to post what it wrote to the user (${unposted.length} piece${unposted.length === 1 ? "" : "s"})`);
  };
  /** The agent went in its turn (it crashed or was killed): the turn ends interrupted on its page,
   *  with how it ended, so the page never shows it working on. */
  /** How a turn the host asked again for ended, when no answer of the agent's says it: Stop
   *  while it waited, or no session to be had. */
  const recordRetryEnd = (sessionId: string | undefined, outcome: "stopped" | "failed", why: string) => {
    const dir = ownRecord();
    if (!dir || !sessionId) return;
    const run = runOf(sessionId);
    const last = readRecord(dir).filter((entry) => entry.kind === "turn" && entry.run === run).at(-1);
    if (last?.kind !== "turn" || last.phase !== "start") return;
    appendEntry(dir, { kind: "turn", run, phase: "end", outcome, why: why.slice(0, 300) });
  };
  const recordAgentGone = (sessionId: string | undefined, how: string) => {
    const dir = ownRecord();
    if (!dir || !sessionId) return;
    const run = runOf(sessionId);
    const last = readRecord(dir).filter((entry) => entry.kind === "turn" && entry.run === run).at(-1);
    if (last?.kind !== "turn" || last.phase !== "start") return;
    const usage = turnUsageNow(dir, sessionId);
    appendEntry(dir, { kind: "turn", run, phase: "end", outcome: "interrupted", why: `${options.agent.name} exited in its turn (${how})`, ...(usage ? { usage } : {}) });
  };
  /** What a subagent in the agents' home does right now, for its page's work line (variant B,
   *  Peter 2026-12-03): the tool it runs, or that it thinks or writes, in <record>/now.json. The
   *  session's log has a tool only once it is done; this has it while it runs. */
  let nowStep: string | undefined;
  const workSteps = new WorkSteps();
  /** How full a home subagent's context is, and what its session has cost, for its page's warning
   *  (the app's rule: past 150k tokens every request costs more) and its field's gauge, as the
   *  ACP view shows them: <record>/usage.json. */
  const noteUsage = (sessionId: string, tokens: number, size?: number, cost?: { amount: number; currency: string }) => {
    const dir = ownRecord();
    if (!dir || !homeRun || (!(tokens > 0) && !cost)) return;
    const run = runOf(sessionId);
    // Claude reports its cost with a turn's result only: the updates between keep the run's last
    // cost, as the ACP view does, so the field's figures never lose it while a turn runs (and
    // the row beside them never shifts).
    const kept = cost ?? sessionCost(dir, sessionId);
    // The context more than halved from a large size in the same run: the agent compacted it (by
    // its own rule near the limit: Copilot in the background, Pi, Kiro), which only Claude's and
    // Codex's steps say. A coordinator then gets its threads' digest again (reseedThreads).
    try {
      if (shrankByCompaction(JSON.parse(readFileSync(join(dir, "usage.json"), "utf8")), run, tokens)) compactedInTurn = true;
    } catch { /* none before */ }
    writeFileSync(join(dir, "usage.json"), `${JSON.stringify({ run, tokens, ...(size && size > 0 ? { size } : {}), ...(kept ? { cost: kept } : {}), at: new Date().toISOString() })}\n`);
  };
  const noteNow = (line: string) => {
    // Known from the first line on: a session says which commands it has before its first turn.
    if (homeRun === null) runOf("");
    // A record's turns say what they used wherever the agent runs (a coordinator in a pane of the
    // user's too); the rest is for subagents in the agents' home.
    if (!homeRun && !line.includes('"token_usage"')) return;
    const message = parseJson(line) as { method?: unknown; params?: { sessionId?: unknown; update?: Record<string, unknown> } } | undefined;
    const update = message?.method === "session/update" ? message.params?.update : undefined;
    if (!update) return;
    const kind = update.sessionUpdate;
    // Per call usage, where the agent sends it (ACP token_usage, a draft RFD of 2026-12): summed for
    // the turn under way, and used before the agent's files when it ends.
    if (kind === "token_usage") {
      if (!turnOpen) return;
      const value = (key: string) => (typeof update[key] === "number" && Number.isFinite(update[key] as number) ? update[key] as number : 0);
      const cachedRead = value("cachedReadTokens");
      const cacheWrite = value("cachedWriteTokens");
      acpTurnTokens ??= { tokens: { input: 0, cachedRead: 0, cacheWrite: 0, output: 0, reasoning: 0 } };
      // Input counts the cached part when the total does not add it again.
      const total = value("totalTokens");
      const inclusive = total > 0 && Math.abs(total - (value("inputTokens") + value("outputTokens") + value("thoughtTokens"))) < Math.abs(total - (value("inputTokens") + cachedRead + cacheWrite + value("outputTokens") + value("thoughtTokens")));
      acpTurnTokens.tokens.input += inclusive ? Math.max(0, value("inputTokens") - cachedRead - cacheWrite) : value("inputTokens");
      acpTurnTokens.tokens.cachedRead += cachedRead;
      acpTurnTokens.tokens.cacheWrite += cacheWrite;
      acpTurnTokens.tokens.output += value("outputTokens");
      acpTurnTokens.tokens.reasoning += value("thoughtTokens");
      if (typeof update.model === "string") acpTurnTokens.model = update.model;
      return;
    }
    if (!homeRun) return;
    // Whether its session can be asked to compact (Compact when resting): `compact` among the
    // commands it offers (the host adds it for Kiro and OpenCode). Noted once per change.
    if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
      const compacts = (update.availableCommands as Array<{ name?: unknown }>).some((command) => command?.name === "compact");
      const sessionId = typeof message?.params?.sessionId === "string" ? message.params.sessionId : "";
      const dir = ownRecord();
      if (dir && sessionId) {
        const run = runOf(sessionId);
        const known = readRuns(dir).find((entry) => entry.id === run);
        if (known && known.compacts !== compacts) updateRun(dir, run, { compacts });
      }
      return;
    }
    if (kind === "usage_update") {
      const cost = update.cost as { amount?: unknown; currency?: unknown } | null | undefined;
      if (typeof update.used === "number") noteUsage(typeof message?.params?.sessionId === "string" ? message.params.sessionId : "", update.used, typeof update.size === "number" ? update.size : undefined,
        cost && typeof cost.amount === "number" && typeof cost.currency === "string" ? { amount: cost.amount, currency: cost.currency } : undefined);
      return;
    }
    // In plain words by the tool's kind, steps of one kind in a row counted (work-step.ts).
    const step = workSteps.next(update);
    if (!step) return;
    writeNow(typeof message?.params?.sessionId === "string" ? message.params.sessionId : "", step);
  };
  const writeNow = (sessionId: string, step: string) => {
    if (!homeRun || step === nowStep) return;
    nowStep = step;
    const dir = ownRecord();
    if (!dir) return;
    writeFileSync(join(dir, "now.json"), `${JSON.stringify({ run: runOf(sessionId), step: step.replace(/\s+/g, " ").trim().slice(0, 120), at: new Date().toISOString() })}\n`);
  };
  // A subagent in the agents' home asks for permission where nobody sees its terminal or a view:
  // its thread gets a card with the agent's options, and the user's pick on its page answers it.
  const permissionCards = new Map<string, { dir: string; askId: string; sessionId: string; options: Array<{ optionId: string; name: string }>; asked: PermissionAsked }>();
  let answerPermission: ((askId: string, optionId: string | null) => boolean) | undefined;
  let permissionTimer: NodeJS.Timeout | undefined;
  const settlePermissionCards = () => {
    for (const [card, waiting] of [...permissionCards]) {
      const answer = readRecord(waiting.dir).find((entry) => entry.kind === "answer" && entry.card === card) as { choice?: string; text?: string } | undefined;
      if (!answer) continue;
      const picked = waiting.options.find((option) => option.name === (answer.choice ?? answer.text));
      // Where a yes takes the computer's password (a project kept on another computer, or all of them)
      // one in the record is not enough: whoever wrote it showed none. It is asked again, as it stands still.
      const program = programOf(waiting.dir);
      if (picked && takesPassword(program) && !saysNo(waiting.asked, picked.name) && !proven(requestHash(program, { card, ...waiting.asked }, picked.name))) {
        log(`"${picked.name}" on a permission card came without this computer's password: asked again`);
        permissionCards.delete(card);
        askOnCard(waiting);
        continue;
      }
      answerPermission?.(waiting.askId, picked?.optionId ?? null);
      log(`the user ${picked ? `picked "${picked.name}"` : "answered no option"} on a permission card`);
      permissionCards.delete(card);
      // The work line goes back to the step it was on, unless another card still waits.
      const back = workSteps.resumed();
      if (back && ![...permissionCards.values()].some((other) => other.sessionId === waiting.sessionId)) writeNow(waiting.sessionId, back);
    }
    if (permissionCards.size === 0 && permissionTimer) { clearInterval(permissionTimer); permissionTimer = undefined; }
  };
  /** A question answered in a view or dropped with its turn: its card closes, so the page asks
   *  nothing that no longer waits. */
  const permissionSettled = (askId: string) => {
    for (const [card, waiting] of permissionCards) {
      if (waiting.askId !== askId) continue;
      permissionCards.delete(card);
      if (!readRecord(waiting.dir).some((entry) => entry.kind === "answer" && entry.card === card)) appendEntry(waiting.dir, { kind: "answer", card });
      const back = workSteps.resumed();
      if (back && ![...permissionCards.values()].some((other) => other.sessionId === waiting.sessionId)) writeNow(waiting.sessionId, back);
    }
    if (permissionCards.size === 0 && permissionTimer) { clearInterval(permissionTimer); permissionTimer = undefined; }
  };
  // What the agent asks the user with its own question tool: a question on its page like one it asks
  // with `agents ask`, whose answer goes back to the tool that waits for it. One whose agent is gone
  // stays open, and its answer then goes as a message (record-send.ts).
  const toolQuestions = new Map<string, { dir: string; askId: string; sessionId: string; params: Record<string, unknown>; seen: number }>();
  let answerQuestion: ((askId: string, result: { action: "accept" | "decline"; content?: unknown }) => boolean) | undefined;
  let questionTimer: NodeJS.Timeout | undefined;
  const questionGone = (card: string, sessionId: string) => {
    toolQuestions.delete(card);
    const back = workSteps.resumed();
    if (back && ![...toolQuestions.values()].some((other) => other.sessionId === sessionId)) writeNow(sessionId, back);
    if (toolQuestions.size === 0 && questionTimer) { clearInterval(questionTimer); questionTimer = undefined; }
  };
  const settleQuestions = () => {
    for (const [card, waiting] of [...toolQuestions]) {
      // It may wait for days: the record is read only when something was written in it.
      const written = statSync(join(waiting.dir, "conversation.jsonl")).mtimeMs;
      if (written === waiting.seen) continue;
      waiting.seen = written;
      const answer = readRecord(waiting.dir).find((entry) => entry.kind === "answer" && entry.card === card);
      if (answer?.kind !== "answer") continue;
      // Closed without an answer (another question took its place, the thread was resolved): the agent goes on without one.
      const said = [answer.text ?? "", ...(answer.files ?? []).map((file) => `@${file}`)].filter(Boolean).join("\n");
      answerQuestion?.(waiting.askId, said ? elicitationAnswer(waiting.params, said) : { action: "decline" });
      log(said ? "the user answered the agent's question" : `the agent's question closed: ${answer.closed ?? "no answer"}`);
      questionGone(card, waiting.sessionId);
    }
  };
  const questionCard = async (askId: string, params: Record<string, unknown>) => {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const run = runOf(sessionId);
    const dir = homeRun ? ownRecord() : undefined;
    const questions = askedOfElicitation(params);
    if (!dir || !questions) return;
    const { recordCoordinatorQuestion, recordUserQuestion } = await import("./app-control/questions.js");
    const own = options.ownThread?.();
    const paneOption = (name: string) => {
      try { return execFileSync("tmux", ["show-options", "-p", "-q", "-v", "-t", options.paneId, name], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
    };
    const asked = { questions, native: { run } };
    const card = own
      ? recordUserQuestion(own.program, { task: own.task, program: own.program, uuid: paneOption("@agents_uuid") || run, parent: paneOption("@agents_parent") } as PaneRecord, askedLine(questions), undefined, undefined, asked)
      : recordCoordinatorQuestion(programOf(dir), askedLine(questions), undefined, asked);
    toolQuestions.set(card, { dir, askId, sessionId, params, seen: 0 });
    writeNow(sessionId, workSteps.waiting());
    questionTimer ??= setInterval(() => { try { settleQuestions(); } catch (error) { log(`a question: ${error instanceof Error ? error.message : String(error)}`); } }, 1000);
  };
  /** One answered in a view of the session, or stopped with its turn, says so on the page; one gone
   *  with its agent stays open there. */
  const questionSettled = async (askId: string, how: "answered" | "stopped" | "gone", result: unknown) => {
    for (const [card, waiting] of [...toolQuestions]) {
      if (waiting.askId !== askId) continue;
      questionGone(card, waiting.sessionId);
      if (how === "gone" || readRecord(waiting.dir).some((entry) => entry.kind === "answer" && entry.card === card)) continue;
      const said = how === "answered" ? elicitationSaid(waiting.params, result) : undefined;
      const { answerUserQuestions, closeCoordinatorQuestion, closeUserQuestions } = await import("./app-control/questions.js");
      const own = options.ownThread?.();
      if (said && own) answerUserQuestions(own.program, { task: own.task }, Date.now(), said, { pressed: true });
      else if (said) appendEntry(waiting.dir, { kind: "answer", card, text: said, pressed: true });
      else if (own) closeUserQuestions(own.program, own.task, "Stopped");
      else closeCoordinatorQuestion(programOf(waiting.dir), "Stopped");
    }
  };
  /** Where a subagent's own plumbing lives: its CLI, its project, the skills it reads. */
  const programOf = (dir: string) => dir.includes(`${sep}tasks${sep}`) ? resolve(dir, "..", "..") : dir;
  const plumbingPlaces = (dir: string) => {
    const program = programOf(dir);
    const cli = getSharedCLIPath();
    return { cli, program, readable: skillFolders(cli, appControlSkillDirectory()) };
  };
  /** The project it works in. */
  const ownProgram = () => options.coordinatorProgram?.() ?? options.ownThread?.()?.program;
  /** Whether a yes takes this computer's password there: then a view of it gives none, and no looser level. */
  const wantsPassword = (): boolean => {
    const program = ownProgram();
    return program !== undefined && takesPassword(program);
  };
  /** Where what the user always allows this agent counts: in its project, or in its folder outside one. */
  const alwaysPlace = (): AlwaysPlace => {
    const program = ownProgram();
    return { scope: program ?? options.cwd, project: program !== undefined, password: wantsPassword() };
  };
  const agentName = options.agent.name;
  const askOnCard = (waiting: { dir: string; askId: string; sessionId: string; options: Array<{ optionId: string; name: string }>; asked: PermissionAsked }) => {
    // Never the same twice: a yes that is proven is for this card alone.
    const card = `perm-${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`;
    appendEntry(waiting.dir, { kind: "card", card, ask: "permission", run: runOf(waiting.sessionId), ...waiting.asked });
    permissionCards.set(card, waiting);
  };
  const permissionCard = (askId: string, params: Record<string, unknown>) => {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    runOf(sessionId);
    const dir = homeRun ? ownRecord() : undefined;
    if (!dir) return;
    const options = (Array.isArray(params.options) ? params.options : []).flatMap((option: { optionId?: unknown; name?: unknown }) =>
      typeof option?.optionId === "string" && typeof option?.name === "string" ? [{ optionId: option.optionId, name: option.name }] : []);
    // The project's own plumbing (its agents CLI, the agents MCP tools, its own files) is allowed
    // once without the user, who is asked only about the agent's work.
    const allowOnce = options.find((option) => /^allow/i.test(option.optionId) || /^allow$|^yes$|allow once/i.test(option.name))
      ?? (Array.isArray(params.options) ? (params.options as Array<{ optionId?: string; kind?: string }>).find((option) => option?.kind === "allow_once") : undefined);
    if (allowOnce?.optionId && isPlumbingAsk(params.toolCall as never, plumbingPlaces(dir))) {
      const title = (params.toolCall as { title?: unknown } | undefined)?.title;
      setImmediate(() => {
        if (answerPermission?.(askId, allowOnce.optionId!)) log(`allowed the project's own plumbing: ${String(title ?? "").slice(0, 120)}`);
        else log(`could not allow the project's own plumbing: ${String(title ?? "").slice(0, 120)}`);
      });
      return;
    }
    // The question in plain words (what the app and a coordinator read), and the tool call and
    // option kinds the page draws the chat view's card from.
    const tool = recordedToolCall(params.toolCall);
    const kinds = (Array.isArray(params.options) ? params.options : []).flatMap((option: { optionId?: unknown; name?: unknown; kind?: unknown }) =>
      typeof option?.optionId === "string" && typeof option?.name === "string" ? [typeof option.kind === "string" ? option.kind : ""] : []);
    const rule = (Array.isArray(params.options) ? params.options : []).map(ruleOfOption).find(Boolean);
    askOnCard({ dir, askId, sessionId, options, asked: { text: askWords(tool, agentName).question, options: options.map((option) => option.name), tool, ...(kinds.some(Boolean) ? { kinds } : {}), ...(rule ? { rule } : {}) } });
    // Its work line says it waits on the user, not the step it asks to take.
    writeNow(sessionId, workSteps.waiting());
    permissionTimer ??= setInterval(() => { try { settlePermissionCards(); } catch (error) { log(`a permission card: ${error instanceof Error ? error.message : String(error)}`); } }, 1000);
  };
  const sessionLog = options.sessionLog ? new SessionLogTap({
    ...options.sessionLog, cwd: options.cwd, log,
    onTurnStart: (sessionId, prompt) => { try { recordTurnStart(sessionId, prompt); } catch (error) { log(`the thread record: ${error instanceof Error ? error.message : String(error)}`); } },
    onTurn: (turn) => {
      // An attempt the agent refused for want of the session is no turn: the host asks again,
      // and the page goes on showing the line as worked on (hostedPrompt).
      if (promptRetry && sessionMissing(turn.error)) {
        turnOpen = false;
        log(`${options.agent.name} has no session ${turn.sessionId} for the line (${turn.error})`);
        return;
      }
      let quiet = false;
      try { quiet = coordinatorTurn(turn); } catch (error) { log(`the coordinator's conversation: ${error instanceof Error ? error.message : String(error)}`); }
      try { recordTurnEnd(turn, quiet); } catch (error) { log(`the thread record: ${error instanceof Error ? error.message : String(error)}`); }
    },
  }) : undefined;
  /** The user's prompt from a view of a coordinator's pane, as a message of its conversation; a
   *  line the CLI typed (an envelope) is a wake, not the user's. */
  const userPrompt = (line: string) => {
    const program = options.coordinatorProgram?.();
    if (!program) return;
    const prompt = (parseJson(line)?.params as { prompt?: unknown } | undefined)?.prompt;
    const text = Array.isArray(prompt) ? prompt.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n").trim() : "";
    if (!text || parseEnvelopeLine(text)) return;
    try { appendThreadMessage(program, { text, via: "pane" }); } catch (error) { log(`the coordinator's conversation: ${error instanceof Error ? error.message : String(error)}`); }
  };
  /** The pane's screen, read only when it changed (the view asks every second or so). */
  const terminal = new TerminalReader(options.paneId);
  const events = new Set<ServerResponse>();
  const broadcast = (name: string, data: unknown) => {
    const event = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const listener of events) listener.write(event);
  };
  // What the views send while the agent works (acp-queue.ts): the steer inbox is the one the
  // agent's own hook or extension reads, so the agent's environment names the pane.
  const queue = new MessageQueue(steerInboxDirectory(options.agentCommand.env));
  queue.onChange(() => broadcast("queue", { items: queue.list() }));
  queue.onSteered((message, state) => broadcast("steered", { id: message.id, text: message.text, state }));
  let lastActivity = activity.state;
  let lastWaitingOn = activity.waitingOn;
  const activityChanged = () => {
    const state = activity.state;
    lastBusyAt = Date.now();
    const waitingOn = activity.waitingOn;
    if (state === lastActivity && waitingOn === lastWaitingOn) return;
    const stateChanged = state !== lastActivity;
    lastActivity = state;
    lastWaitingOn = waitingOn;
    if (!stateChanged) {
      options.onActivity?.(state, waitingOn);
      return;
    }
    if (state === "idle") {
      queue.turnEnded();
      // No view to send what waits (a worker the host runs on its own): the host prompts it.
      if (events.size === 0 && hosted?.alive) {
        for (const item of queue.list()) {
          if (item.state !== "queued" || !queue.take(item.id)) continue;
          void hostedPrompt(item.text).catch((error: unknown) => log(`queued prompt failed: ${error instanceof Error ? error.message : String(error)}`));
        }
      }
    }
    options.onActivity?.(state, waitingOn);
  };
  // The agent's own state as its hooks report it, sent to the views as it changes.
  let agentState: string | undefined;
  const readAgentState = () => {
    if (!options.agentStateFile) return undefined;
    try {
      const value = JSON.parse(readFileSync(options.agentStateFile, "utf8")) as { state?: unknown };
      return typeof value.state === "string" ? value.state : undefined;
    } catch {
      return undefined;
    }
  };
  const agentStateChanged = () => {
    const next = readAgentState();
    if (next === agentState) return;
    agentState = next;
    const event = `event: agent-state\ndata: ${JSON.stringify({ state: next ?? null })}\n\n`;
    for (const listener of events) listener.write(event);
  };
  if (options.agentStateFile) {
    agentState = readAgentState();
    watchFile(options.agentStateFile, { interval: 500 }, agentStateChanged);
    // The watch compares with its own first look, which comes a moment from now: a change before
    // that is no change to it, so the file is read once more after it.
    setTimeout(agentStateChanged, 1000).unref();
  }
  let nextClient = 1;
  let spare: ChildProcess | undefined;
  let closed = false;
  let hosted: HostedSession | undefined;
  /** The view of the host's own session (one at a time): attached to the agent while it runs,
   *  answered from the session log while it rests. */
  let hostedView: HostedViewConnection | undefined;
  /** The host's own session while its agent rests: no process, the log has it. */
  let resting: { sessionId: string } | undefined;
  let waking: Promise<HostedSession> | undefined;
  /** What the session's agent has running in the background, where it says so itself. */
  let backgroundTasks: BackgroundTask[] | undefined;
  let hostedPid: number | undefined;
  /** When the host's own session last did anything or was asked anything (rest counts from it). */
  let lastBusyAt = Date.now();
  const attachWaiters = new Set<() => void>();
  // One turn at a time: a line that comes while the agent works waits for its turn to end, as a
  // line typed into its TUI would.
  let hostedTurns: Promise<void> = Promise.resolve();
  /** The prompt of the turn the agent refused for want of a login: it goes again once logged in. */
  let loginRetry: string | undefined;
  /** What a session that took the place of one that would not open is told before its next line:
   *  where its record stands (sessionReplaced). */
  let seedNext: string | undefined;
  const withSeed = (text: string) => {
    const seed = seedNext;
    seedNext = undefined;
    return seed ? `${seed}\n\n${text}` : text;
  };
  /**
   * A prompt the agent refuses for want of the session (open, as far as the host knows) is not the
   * agent's turn failing: the agent lost it. It starts again on the session, and where that will
   * not open, a new session takes its place, told where things stand; only a line no session can
   * take fails. A line never goes before the session is open (HostedSession.ready): Copilot refused
   * one sent while it loaded as "Session … not found" (Peter's work Mac, 2026-12-10).
   */
  const hostedPrompt = (text: string, taken?: () => void): Promise<void> => {
    if (!hosted?.alive && !resting) return Promise.reject(new Error("the host holds no session"));
    lastBusyAt = Date.now();
    const turn = hostedTurns.then(async () => {
      // A resting agent starts for it.
      let session = await awake();
      const retry = { cancelled: false };
      let reopened = false;
      // The line as the agent is to get it: with the seed of a session that took the place of its
      // own, once there is one.
      let line = text;
      promptRetry = retry;
      try {
        for (let attempt = 0; ; attempt += 1) {
          if (!session.alive) throw new Error("the agent exited");
          promptAgain = attempt > 0;
          try {
            line = withSeed(line);
            // The view shows the line once, not again with the second attempt.
            const stopReason = await session.prompt(line, taken, attempt === 0);
            log(`hosted turn ended (${stopReason ?? "no reason"})`);
            return;
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            if (!sessionMissing(reason)) throw error;
            const sessionId = session.sessionId;
            if (reopened) {
              recordRetryEnd(sessionId, "failed", `${options.agent.name} could not open its session: ${reason}`);
              throw error;
            }
            reopened = true;
            session = await reopen(session, reason);
            if (retry.cancelled) { recordRetryEnd(session.sessionId ?? sessionId, "stopped", "stopped while its session was opened again"); return; }
          }
        }
      } finally {
        if (promptRetry === retry) promptRetry = undefined;
        promptAgain = false;
      }
    });
    hostedTurns = turn.catch(() => undefined);
    return turn;
  };
  /** The view of the host's own session goes on with the session the host holds now; a new one
   *  that took the place of its session it opens afresh (its page asks which the host has). */
  const followView = (replaced: boolean) => {
    const connection = hostedView;
    if (!connection) return;
    connection.live?.detach();
    connection.live = undefined;
    if (replaced) {
      hostedView = undefined;
      connection.ws.close(1001, "the session was replaced");
      return;
    }
    if (hosted?.alive) connection.live = hosted.attach(connection.send, undefined, true);
  };
  /** Starts a new session in place of `lost`, which would not open: the record's run follows it,
   *  and its first line is told where things stand (seedNext). Throws when none starts. */
  const replaceSession = async (lost: string, why: string): Promise<HostedSession> => {
    log(`session ${lost} cannot be had (${why}): a new session takes its place`);
    try {
      await startHosted(undefined);
    } catch (error) {
      const failed = hosted;
      hosted = undefined;
      await failed?.stop().catch(() => undefined);
      throw error;
    }
    const session = hosted!;
    resting = undefined;
    try {
      seedNext = await options.sessionReplaced?.(lost, session.sessionId!);
    } catch (error) {
      log(`the new session's seed: ${error instanceof Error ? error.message : String(error)}`);
    }
    followView(true);
    return session;
  };
  /** The agent says it has no session it had open: it starts again on it, and where it cannot
   *  open it, a new session takes its place. */
  const reopen = async (lost: HostedSession, why: string): Promise<HostedSession> => {
    const sessionId = lost.sessionId;
    log(`${options.agent.name} has no session ${sessionId} (${why}): it starts again on it`);
    if (hosted === lost) hosted = undefined;
    await lost.stop().catch(() => undefined);
    if (sessionId) {
      try {
        await startHosted(sessionId);
        followView(false);
        return hosted!;
      } catch (error) {
        log(`session ${sessionId} did not open again: ${error instanceof Error ? error.message : String(error)}`);
        const failed = hosted;
        hosted = undefined;
        await failed?.stop().catch(() => undefined);
      }
    }
    return await replaceSession(sessionId ?? "", why);
  };
  /** The host's own session with its agent running: a resting one starts, and one whose session
   *  would not open again is replaced by a new one (as a pane does that cannot open its last). */
  const awake = async (): Promise<HostedSession> => {
    if (hosted?.alive) return hosted;
    const lost = resting?.sessionId;
    try {
      return await wake();
    } catch (error) {
      if (!lost || closed) throw error;
      return await replaceSession(lost, error instanceof Error ? error.message : String(error));
    }
  };

  /** The prompts that came in through POST /api/prompt, the last few: whether the agent took them.
   *  Who sent one asks (GET /api/prompt?id=), since the agent may be hung, or refuse it. */
  const prompts = new Map<string, { state: "sent" | "taken" | "failed"; reason?: string }>();
  const trackedPrompt = (text: string): string => {
    const id = randomBytes(9).toString("base64url");
    prompts.set(id, { state: "sent" });
    for (const old of [...prompts.keys()].slice(0, -50)) prompts.delete(old);
    const entry = () => prompts.get(id)?.state;
    void hostedPrompt(text, () => { if (entry() === "sent") prompts.set(id, { state: "taken" }); }).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      log(`hosted prompt failed: ${reason}`);
      // A turn that failed after the agent took the prompt is the agent's: it is not sent again.
      if (entry() === "sent") prompts.set(id, { state: "failed", reason });
    });
    return id;
  };

  const startAgent = (): ChildProcess => {
    // On Windows an adapter that is an npm shim (.cmd) starts through cmd.exe (windows-spawn.ts).
    const plan = process.platform === "win32"
      ? windowsSpawnOfArgv(options.agentCommand.command, options.agentCommand.args, options.agentCommand.env)
      : { file: options.agentCommand.command, args: options.agentCommand.args, verbatim: false };
    const child = spawn(plan.file, plan.args, {
      windowsVerbatimArguments: plan.verbatim,
      windowsHide: true,
      env: options.agentCommand.env,
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.add(child);
    child.once("exit", () => children.delete(child));
    child.once("error", (error) => log(`agent failed to start: ${error.message}`));
    child.stderr?.on("data", (data: Buffer) => log(`agent ${child.pid}: ${data.toString().trimEnd()}`));
    return child;
  };
  const takeAgent = (keepSpare = true): ChildProcess => {
    const ready = spare && spare.exitCode === null && spare.signalCode === null ? spare : undefined;
    spare = undefined;
    const child = ready ?? startAgent();
    if (keepSpare && options.warmSpare && !closed) setImmediate(() => { if (!closed && !spare) spare = startAgent(); });
    return child;
  };

  /** Says that the agent of the host's session ended by itself, or that it runs (or is wanted) no more. */
  const endedPath = acpHostEndedPath(metadataPath);
  const setEnded = (ended: boolean): void => {
    try {
      if (!ended) { rmSync(endedPath, { force: true }); return; }
      mkdirSync(join(options.runtimeTempDir, "acp-session"), { recursive: true, mode: 0o700 });
      const temporary = `${endedPath}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify({ at: new Date().toISOString() })}\n`, { mode: 0o600 });
      renameSync(temporary, endedPath);
    } catch {
      // Only what its thread's row says.
    }
  };
  setEnded(false);

  const historySource = options.history ?? (options.historyAgent ? (limit: number) => paneHistory(options.paneId, options.historyAgent!, limit) : undefined);
  const server: Server = createServer((request, response) => {
    const port = (server.address() as { port: number }).port;
    if (!isLoopbackHost(request.headers.host)) {
      response.writeHead(403).end("forbidden host");
      return;
    }
    if (request.method === "POST" && (request.url === "/api/handoff" || request.url === "/api/return")) {
      handleControl(request, response, token, options.handoff);
      return;
    }
    // Stop Turn from the app's pane menu (S4): the turn of the session the host holds stops
    // (session/cancel); 409 when the host holds none (the pane's terminal has it: Esc there).
    if (request.method === "POST" && (request.url === "/api/cancel" || request.url?.startsWith("/api/cancel?"))) {
      const auth = request.headers.authorization?.replace(/^Bearer\s+/i, "");
      if (!tokensMatch(token, auth)) {
        response.writeHead(401, { "Cache-Control": "no-store" }).end();
        return;
      }
      const wanted = new URL(request.url, "http://127.0.0.1").searchParams.get("session");
      const session = hosted;
      // A line whose session is being opened again is stopped too.
      const retrying = promptRetry;
      if (retrying) retrying.cancelled = true;
      if (!session?.alive || !session.sessionId || (wanted && wanted !== session.sessionId)) {
        if (retrying) sendJson(response, 200, {});
        else sendJson(response, 409, { message: "The host holds no turn to stop." });
        return;
      }
      session.cancel();
      sendJson(response, 200, {});
      return;
    }
    // The app quits: an agent that can rest does, unless it works or waits on a permission.
    if (request.method === "POST" && request.url === "/api/rest") {
      const auth = request.headers.authorization?.replace(/^Bearer\s+/i, "");
      if (!tokensMatch(token, auth)) {
        response.writeHead(401, { "Cache-Control": "no-store" }).end();
        return;
      }
      void rest(true).then((rested) => sendJson(response, 200, { rested, resting: resting !== undefined }));
      return;
    }
    // The project's settings changed (agents project set): the model, effort or approvals of the session the
    // host holds, from its next turn. 409 when it holds none; the choice then waits for a start.
    if (request.method === "POST" && request.url === "/api/settings") {
      if (!tokensMatch(token, request.headers.authorization?.replace(/^Bearer\s+/i, ""))) {
        response.writeHead(401, { "Cache-Control": "no-store" }).end();
        return;
      }
      readJson(request).then(async (body) => {
        const session = hosted;
        if (!session?.alive || !session.sessionId) { sendJson(response, 409, { applied: false, why: "the host holds no session" }); return; }
        const wanted = (body ?? {}) as { model?: unknown; effort?: unknown; approvals?: unknown };
        const said: string[] = [];
        let applied = false;
        // The approval level: an agent the host allows every tool call for takes ask or all; one
        // with modes (Claude, Codex) takes the mode.
        if (typeof wanted.approvals === "string" && wanted.approvals.trim()) {
          const level = wanted.approvals.trim();
          if (keptElsewhere(ownProgram() ?? options.cwd)) said.push("what its agents may do unasked is chosen where the computer joined the project");
          else if (options.offersAllowAll && (level === "ask" || level === "all")) { setAllowAll(level === "all", "the project's settings"); applied = true; }
          else {
            // The agent's own permissions option (Copilot's), else its mode (Claude's, Codex's).
            const outcome = await session.setSetting("approvals", level).catch((error: unknown) => error instanceof Error ? error.message : String(error));
            if (outcome === "set" || outcome === "same") applied = true; else said.push(outcome);
            log(`settings: approvals ${level}: ${outcome}`);
          }
        }
        for (const setting of ["model", "effort"] as const) {
          const value = wanted[setting];
          if (typeof value !== "string" || !value.trim()) continue;
          const outcome = await session.setSetting(setting, value.trim()).catch((error: unknown) => error instanceof Error ? error.message : String(error));
          if (outcome === "set" || outcome === "same") applied = true;
          else said.push(outcome);
          log(`settings: ${setting} ${value.trim()}: ${outcome}`);
        }
        sendJson(response, 200, { applied, ...(said.length ? { why: said.join("; ") } : {}) });
      }, () => sendJson(response, 400, { applied: false, why: "The body is not JSON." }));
      return;
    }
    // A line for the agent, as typed into its TUI: the host's own session takes it as a prompt.
    if (request.method === "POST" && request.url === "/api/prompt") {
      const auth = request.headers.authorization?.replace(/^Bearer\s+/i, "");
      if (!tokensMatch(token, auth)) {
        response.writeHead(401, { "Cache-Control": "no-store" }).end();
        return;
      }
      readJson(request).then(async (body) => {
        const { text, steer } = (body ?? {}) as { text?: unknown; steer?: unknown };
        if (typeof text !== "string" || !text.trim()) { sendJson(response, 400, { message: "A prompt is needed." }); return; }
        // A resting agent starts for it: the prompt goes once it has its session.
        const session = !hosted?.alive && resting ? await awake().catch(() => undefined) : hosted;
        if (!session?.alive || !session.sessionId) { sendJson(response, 409, { message: "The host holds no session of the agent to prompt." }); return; }
        const prompt = (state: "prompted" | "queued") => {
          sendJson(response, 202, { sessionId: session.sessionId, state, promptId: trackedPrompt(text) });
        };
        if (steer !== true) { prompt("prompted"); return; }
        // Into the running turn: over ACP (Claude), else through the pane's steer inbox (Pi); an
        // agent that takes neither gets it as its next prompt, after the turn.
        const steered = await session.steer(text).catch((error: unknown) => {
          log(`steer failed: ${error instanceof Error ? error.message : String(error)}`);
          return "unsupported" as const;
        });
        // The agent went meanwhile: refused, so whoever sent it keeps it for the next one.
        if (!session.alive) { sendJson(response, 409, { message: "The agent exited before it took the message." }); return; }
        if (steered === "steered") { sendJson(response, 200, { sessionId: session.sessionId, state: "steered" }); return; }
        if (steered === "idle") { prompt("prompted"); return; }
        const offered = await queue.steer(text);
        if (offered.ok) { sendJson(response, 200, { sessionId: session.sessionId, state: offered.state }); return; }
        prompt("queued");
      }, () => sendJson(response, 400, { message: "The body is not JSON." }));
      return;
    }
    // What this agent may always do in its folder, in the Approvals menu of its own view. In a project
    // its pages have the list, and a rule the password gave is taken back with it there.
    if (request.url === "/api/allowed" || request.url === "/api/allowed/forget") {
      if (!tokensMatch(token, request.headers.authorization?.replace(/^Bearer\s+/i, ""))) { response.writeHead(401, { "Cache-Control": "no-store" }).end(); return; }
      const { scope, project, password } = alwaysPlace();
      if (project) { sendJson(response, 404, { message: "The project's pages have what is always allowed in it." }); return; }
      const listed = () => ({ place: basename(scope) || scope, rows: allowedRows(scope, password) });
      if (request.method === "GET" && request.url === "/api/allowed") { sendJson(response, 200, listed()); return; }
      if (request.method !== "POST" || request.url === "/api/allowed") { sendJson(response, 405, { message: "Not that way." }); return; }
      readJson(request).then((body) => {
        const id = (body as { id?: unknown } | undefined)?.id;
        // Only what the list shows: another folder's is not this view's to take back.
        if (typeof id !== "string" || !allowedRows(scope, password).some((row) => row.id === id)) { sendJson(response, 404, { message: "Not in the list any more." }); return; }
        forget(id);
        log(`always allowed: ${id} taken back`);
        sendJson(response, 200, listed());
      }, () => sendJson(response, 400, { message: "The body is not JSON." }));
      return;
    }
    if (request.method === "GET" && (request.url?.startsWith("/api/prompt?") || request.url === "/api/approvals")) {
      if (!tokensMatch(token, request.headers.authorization?.replace(/^Bearer\s+/i, ""))) {
        response.writeHead(401, { "Cache-Control": "no-store" }).end();
        return;
      }
      if (request.url === "/api/approvals") { sendJson(response, 200, approvals()); return; }
      const entry = prompts.get(new URL(request.url, "http://127.0.0.1").searchParams.get("id") ?? "");
      sendJson(response, entry ? 200 : 404, entry ?? { message: "No such prompt." });
      return;
    }
    if (handleBridge(request, response, {
      token,
      paneId: options.paneId,
      origin: `http://127.0.0.1:${port}`,
      reviews,
      events,
      appControl: options.appControl ?? appControlTarget(),
      cwd: options.cwd,
      queue,
      agentName: options.agent.name,
      history: historySource && (async (limit) => withCurrentSession(
        await historySource(limit),
        (await options.currentSession?.().catch(() => undefined))?.id,
      )),
      terminal: options.handoff?.inView() ? undefined : terminal,
      loginQuestion: options.handoff?.loginQuestion,
      ownThread: options.ownThread,
      coordinatorProgram: options.coordinatorProgram,
      sessionLogRoot: options.sessionLog?.root,
      sessionLogs: Boolean(options.sessionLog),
      log,
    })) return;
    handleHttp(request, response, {
      webRoot,
      token,
      cwd: options.cwd,
      agent: options.agent,
      currentSession: options.currentSession,
      state: () => ({ state: activity.state, agentState: agentState ?? null, mode: options.handoff ? "handoff" : "live", inView: options.handoff?.inView() ?? true, clients: wss.clients.size, ...(resting ? { resting: true } : {}) }),
      diagnostics: () => ({
        agent: options.agent,
        pane: options.paneId,
        mode: options.handoff ? "handoff" : "live",
        hostProcess: process.pid,
        agentsCLI: ((build) => (build ? `${build.version}+${build.gitCommit.slice(0, 12)}${build.dirty ? "-dirty" : ""}` : "dev"))(getBuildInfo()),
        cwd: options.cwd,
        ...diagnostics.snapshot(),
        agentLogs: Object.fromEntries((options.agentLogFiles ?? []).map((file) => [file, tailOf(file, 60)])),
      }),
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  /** What the pane's project record chose for its agent, as session settings: an agent whose
   *  approval level is the host's allowing every tool call (Kiro, OpenCode) has it here instead. */
  const chosenSettings = (): Partial<Record<keyof RecordSettings, string>> => {
    let chosen: RecordSettings | undefined;
    try { chosen = options.recordSettings?.(); } catch { chosen = undefined; }
    return Object.fromEntries(Object.entries(chosen ?? {})
      .filter(([setting, value]) => typeof value === "string" && value !== "" && !(setting === "approvals" && options.offersAllowAll)));
  };
  // What the command sets on each session, with allowing every tool call as the views have it now.
  let allowAll = options.launchSettings?.allowAll === true;
  const launchSettings: AcpLaunchSettings | undefined = options.launchSettings || options.offersAllowAll || options.coordinatorProgram || options.tuiMode || options.recordSettings
    ? {
        get options() {
          const mode = options.tuiMode?.();
          // The mode the TUI showed as it handed its session over is the user's latest choice:
          // it stands over the record's level (Claude's level is its mode).
          const { approvals, ...chosen } = chosenSettings();
          const set = { ...options.launchSettings?.options, ...chosen, ...(mode ? { mode } : approvals ? { approvals } : {}) };
          return Object.keys(set).length > 0 ? set : undefined;
        },
        get allowAll() { return allowAll; },
        allows: (toolCall) => isOwnRecord(toolCall, options.coordinatorProgram?.(), options.coordinatorReads?.()),
      }
    : undefined;
  /** The approval level the user has chosen for this pane's agent, as it is now: the mode the session
   *  was last given, and whether the host allows every tool call (GET /api/approvals). */
  const approvals = () => {
    const sessionId = hosted?.sessionId ?? resting?.sessionId;
    let mode: string | undefined;
    if (sessionId && options.sessionLog) {
      try {
        sessionLog?.flush();
        const opened = readSessionLogMeta(sessionLogPath(options.sessionLog.harness, sessionId, options.sessionLog.root))?.opened;
        const option = (Array.isArray(opened?.configOptions) ? opened.configOptions as Array<Record<string, unknown>> : []).find((entry) => entry.category === "mode");
        const modes = opened?.modes as { currentModeId?: unknown } | undefined;
        mode = typeof option?.currentValue === "string" ? option.currentValue : typeof modes?.currentModeId === "string" ? modes.currentModeId : undefined;
      } catch { /* no mode known */ }
    }
    return { agent: options.agent.id, ...(options.offersAllowAll ? { allowAll } : {}), ...(mode ? { mode } : {}) };
  };
  /** Allows every tool call, or asks again, and tells every view. */
  const setAllowAll = (wanted: boolean, who: string) => {
    if (wanted === allowAll) return;
    allowAll = wanted;
    log(`${who} turned allowing every tool call ${allowAll ? "on" : "off"}`);
    const notice = JSON.stringify({ jsonrpc: "2.0", method: ALLOW_ALL_METHOD, params: { offered: true, allowAll } });
    for (const client of wss.clients) if (client.readyState === client.OPEN) client.send(notice);
  };
  /** The host's own request from a view (`_agents/allow_all`): its answer, or undefined for a
   *  message that goes to the agent. Every view is told when one of them turns it on or off. */
  const hostRequest = (line: string): string | undefined => {
    const message = parseJson(line);
    if (message?.method !== ALLOW_ALL_METHOD || (typeof message.id !== "string" && typeof message.id !== "number")) return undefined;
    const wanted = (message.params as { allowAll?: unknown } | undefined)?.allowAll;
    if (options.offersAllowAll && typeof wanted === "boolean" && !(wanted && wantsPassword())) setAllowAll(wanted, "a view");
    return JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { offered: options.offersAllowAll === true, allowAll: options.offersAllowAll === true && allowAll } });
  };
  // One view per session: two adapters on one session answer each other's questions (codex-acp
  // cancels an approval of a turn it did not start). A second view is told the session is open
  // elsewhere; it takes it over only when asked to (?takeover=1), and the first view is told.
  const views = new Map<number, OpenView>();
  const holders = (client: number, sessionId: string) =>
    [...views].filter(([other, view]) => other !== client && view.sessions.has(sessionId));
  /** A line from the view of the host's own session: to the agent while it runs; while it rests,
   *  answered from the session log, or kept for the agent, which it wakes. */
  const viewLine = (connection: HostedViewConnection, line: string) => {
    const own = hostRequest(line);
    if (own) { connection.send(own); return; }
    const message = parseJson(line);
    if (!message) return;
    if (message.method === VIEW_FOCUS_METHOD) {
      connection.focused = (message.params as { focused?: unknown } | undefined)?.focused === true;
      if (connection.focused) lastBusyAt = Date.now();
      return;
    }
    lastBusyAt = Date.now();
    if (message.method === WAKE_METHOD) {
      if (resting) void wake().catch(() => undefined);
      return;
    }
    if (connection.live) {
      if (isPromptLine(line)) { recordViewPrompt(promptPath); userPrompt(line); }
      connection.live.fromView(line);
      return;
    }
    if (!resting) return;
    const id = message?.id;
    const answerable = id !== undefined && id !== null && (typeof id === "string" || typeof id === "number");
    if (answerable && message?.method === "initialize") {
      const meta = restingMeta();
      if (meta?.initialize) { connection.send(JSON.stringify({ jsonrpc: "2.0", id, result: meta.initialize })); return; }
    }
    if (answerable && (message?.method === "session/load" || message?.method === "session/resume")
      && (message.params as { sessionId?: unknown } | undefined)?.sessionId === resting.sessionId) {
      const opened = restingHistory();
      if (opened) {
        for (const update of opened.history) connection.send(update);
        connection.send(JSON.stringify({ jsonrpc: "2.0", id, result: opened.result }));
        connection.synced = true;
        return;
      }
    }
    // Anything else is for the agent: it starts, and the line goes once it has the session.
    connection.pending.push(line);
    void wake().catch(() => undefined);
  };

  /** The resting session's log and meta (what a view opens it with). */
  const restingMeta = () => {
    if (!resting || !options.sessionLog) return undefined;
    try { return readSessionLogMeta(sessionLogPath(options.sessionLog.harness, resting.sessionId, options.sessionLog.root)); } catch { return undefined; }
  };
  const restingHistory = (): { history: string[]; result: Record<string, unknown> } | undefined => {
    if (!resting || !options.sessionLog) return undefined;
    const sessionId = resting.sessionId;
    const meta = restingMeta();
    const log = readSessionLog(sessionId, { root: options.sessionLog.root });
    if (!meta?.opened || !log) return undefined;
    const notification = (update: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
    // A coordinator's pane shows its conversation, not its session.
    seedConversation(sessionId);
    const history = conversationHistory(sessionId) ?? [...earlierSessionsHistory(sessionId), ...sessionLogUpdates(log.lines, log.path).map(notification)];
    if (Array.isArray(meta.commands)) history.push(notification({ sessionUpdate: "available_commands_update", availableCommands: meta.commands }));
    if (meta.usage) history.push(notification({ sessionUpdate: "usage_update", ...meta.usage }));
    return { history, result: meta.opened };
  };
  /** Whether a session can open from its log: it has one, with what a view needs. */
  const opensFromLog = (sessionId: string) => {
    if (!options.rest || !options.sessionLog) return false;
    try {
      const path = sessionLogPath(options.sessionLog.harness, sessionId, options.sessionLog.root);
      const meta = readSessionLogMeta(path);
      return Boolean(meta?.initialize && meta.opened && !meta.tui && (readSessionLog(sessionId, { root: options.sessionLog.root })?.lines.length ?? 0) > 1);
    } catch {
      return false;
    }
  };

  /** Starts the resting session's agent; the view of it goes on live once the agent has it. */
  const wake = (): Promise<HostedSession> => {
    if (hosted?.alive) return Promise.resolve(hosted);
    if (!resting) return Promise.reject(new Error("the host holds no session"));
    if (waking) return waking;
    const sessionId = resting.sessionId;
    const started = Date.now();
    waking = (async () => {
      const opened = restingHistory();
      const meta = restingMeta();
      log(`waking the agent for session ${sessionId}`);
      try {
        await startHosted(sessionId, opened ? { history: opened.history, choices: sessionLogChoices(meta) } : undefined);
      } catch (error) {
        // The agent that could not open it goes too.
        const failed = hosted;
        hosted = undefined;
        void failed?.stop().catch(() => undefined);
        const reason = error instanceof Error ? error.message : String(error);
        log(`the agent did not wake: ${reason}`);
        if (!closed) setEnded(true);
        const connection = hostedView;
        for (const line of connection?.pending.splice(0) ?? []) {
          const id = parseJson(line)?.id;
          if (id !== undefined && id !== null) connection?.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: `The agent did not start: ${reason}` } }));
        }
        throw error;
      }
      resting = undefined;
      lastBusyAt = Date.now();
      log(`the agent is awake for session ${sessionId} (${Date.now() - started} ms)`);
      const session = hosted!;
      // The session's choices came back as it had them: what its project chose while it
      // rested is set over them, before its next turn.
      for (const [setting, value] of Object.entries(chosenSettings())) {
        const outcome = await session.setSetting(setting as keyof RecordSettings, value).catch((error: unknown) => error instanceof Error ? error.message : String(error));
        if (outcome !== "same") log(`${setting} ${value} as its project's settings say: ${outcome}`);
      }
      const connection = hostedView;
      if (connection) {
        connection.live = session.attach(connection.send, undefined, connection.synced === true);
        for (const line of connection.pending.splice(0)) {
          if (isPromptLine(line)) { recordViewPrompt(promptPath); userPrompt(line); }
          connection.live.fromView(line);
        }
      }
      return session;
    })().finally(() => { waking = undefined; });
    return waking;
  };

  /** What the agent of the host's session has running in the background: as it says itself, or as
   *  its processes show. */
  const backgroundNow = (): BackgroundTask[] => {
    if (backgroundTasks) return backgroundTasks;
    try { return hostedPid ? commandsUnder(hostedPid) : []; } catch { return []; }
  };
  /** The commands a rest stopped: the agent hears it before its next line, its coordinator now. */
  const tellStopped = (tasks: BackgroundTask[]) => {
    seedNext = [seedNext, stoppedLine(tasks)].filter(Boolean).join("\n\n");
    log(`resting stopped ${tasks.length} background command(s): ${tasks.map((task) => task.what).join("; ").slice(0, 300)}`);
    const own = options.ownThread?.();
    if (!own) return;
    let parent = "";
    try { parent = execFileSync("tmux", ["show-options", "-p", "-q", "-v", "-t", options.paneId, "@agents_parent"], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { parent = ""; }
    void Promise.all([import("./app-control/messages.js"), import("./app-control/supervisor-control.js")]).then(([messages, supervisor]) => {
      messages.enqueueMessage(own.program, parent || "coordinator", stoppedForCoordinator(own.task, tasks), `Thread ${own.task} was put to rest with something running`, undefined, { event: { kind: "wake", thread: own.task } });
      supervisor.ensureSupervisor(own.program);
    }).catch((error) => log(`telling the coordinator what the rest stopped: ${error instanceof Error ? error.message : String(error)}`));
  };

  /** Stops the agent of the host's own session; the view keeps it, from the log, and the next
   *  thing asked of it wakes the agent. `now` rests whenever it can (the app quits), `anyway` also
   *  over a command it left running (it must start again for its new login). */
  const rest = async (now: boolean, { anyway = false } = {}): Promise<boolean> => {
    const session = hosted;
    if (!options.rest || !session?.alive || !session.sessionId || waking) return false;
    if (activity.state !== "idle" || queue.list().some((item) => item.state !== "queued")) return false;
    if (!now && (hostedView?.focused || Date.now() - lastBusyAt < options.rest.idleMs)) return false;
    if (!opensFromLog(session.sessionId)) return false;
    const sessionId = session.sessionId;
    // A command it waits for would end with it: it stays up for that, also when the app quits, but
    // not for ever. The agents' home decides for its own subagents, and tells who is to know (home.ts).
    const left = backgroundNow();
    runOf(sessionId);
    if (left.length && !anyway && (homeRun || now || Date.now() - lastBusyAt < backgroundWaitMs())) return false;
    sessionLog?.flush();
    log(`resting: the agent of session ${sessionId} stops${now ? " (asked)" : " (idle)"}`);
    hostedView?.live?.detach();
    if (hostedView) { hostedView.live = undefined; hostedView.synced = true; }
    hosted = undefined;
    resting = { sessionId };
    if (spare) { children.delete(spare); spare.stdin?.end(); spare.kill("SIGTERM"); spare = undefined; }
    const stopped = options.rest.onRest?.(sessionId);
    await session.stop();
    if (left.length) { endCommands(left); tellStopped(left); }
    stopped?.();
    return true;
  };
  const restTimer = options.rest ? setInterval(() => { void rest(false); }, Math.max(1_000, Math.min(60_000, Math.floor(options.rest.idleMs / 10)))) : undefined;
  restTimer?.unref();

  server.on("upgrade", (request, socket, head) => {
    const port = (server.address() as { port: number }).port;
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    const origin = request.headers.origin ?? "";
    if (
      url.pathname !== "/acp"
      || !isLoopbackHost(request.headers.host)
      // The page's own origin: the address it was loaded from, whichever port that is.
      || !isLoopbackOrigin(origin) || origin !== `http://${request.headers.host}`
      || !tokensMatch(token, url.searchParams.get("token"))
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    // Two processes in one session overwrite each other's history: while the TUI has it, no.
    if (options.handoff && !options.handoff.inView()) {
      socket.write("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const takesOver = url.searchParams.get("takeover") === "1";
    // A view's own id, the same across reloads of its page: a view that loads again is not another.
    const viewId = url.searchParams.get("view") ?? undefined;
    if (hosted?.alive || resting) {
      wss.handleUpgrade(request, socket, head, (ws) => {
        const client = nextClient++;
        log(`view ${client} attached to the host's session${resting ? " (resting: from its log)" : ""}`);
        for (const waiter of [...attachWaiters]) waiter();
        const previous = hostedView;
        const connection: HostedViewConnection = { ws, viewId, client, pending: [], focused: false, send: (line) => { if (ws.readyState === ws.OPEN) ws.send(line); } };
        hostedView = connection;
        if (previous) {
          previous.live?.detach();
          previous.live = undefined;
          if (previous.ws.readyState === previous.ws.OPEN) {
            // The same view loading again is not told; another is told its session went elsewhere.
            if (previous.viewId === undefined || previous.viewId !== viewId) {
              previous.ws.send(JSON.stringify({ jsonrpc: "2.0", method: TAKEN_OVER_METHOD, params: {} }));
            }
            previous.ws.close(TAKEN_OVER_CLOSE_CODE, "the session is open in another view");
          }
        }
        if (hosted?.alive) connection.live = hosted.attach(connection.send, undefined);
        ws.on("message", (data, isBinary) => {
          if (isBinary) return;
          viewLine(connection, data.toString());
        });
        ws.on("close", (code) => {
          log(`view ${client} closed (${code})`);
          connection.live?.detach();
          connection.live = undefined;
          if (hostedView === connection) hostedView = undefined;
        });
        ws.on("error", (error) => log(`client error: ${error.message}`));
      });
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      const client = nextClient++;
      const view: OpenView = { sessions: new SessionTracker(), viewId };
      views.set(client, view);
      const child = takeAgent();
      log(`view ${client} connected${takesOver ? " (taking over)" : ""}, agent ${child.pid}`);
      const applier = launchSettings && new AcpLaunchSettingsApplier(launchSettings, (line) => {
        diagnostics.message(client, "host→agent", line);
        child.stdin?.write(`${line}\n`);
      }, log, (line) => {
        diagnostics.message(client, "host→view", line);
        if (ws.readyState === ws.OPEN) ws.send(line);
      });
      const always = new AlwaysLine({ place: alwaysPlace, log, toAgent: (line) => {
        diagnostics.message(client, "host→agent", line);
        child.stdin?.write(`${line}\n`);
      } });
      const usage = options.sessionUsage && new AcpUsageFill(options.sessionUsage, (line) => {
        diagnostics.message(client, "host→view", line);
        if (ws.readyState === ws.OPEN) ws.send(line);
      });
      const steering = options.agent.id === "kiro" ? new KiroSteering((line) => {
        diagnostics.message(client, "host→agent", line);
        child.stdin?.write(`${line}\n`);
      }, (line) => {
        diagnostics.message(client, "host→view", line);
        if (ws.readyState === ws.OPEN) ws.send(line);
      }, log) : undefined;
      // Its steps and answers go to the view as the agent's own lines do (`link.agentLine`).
      const way = compactionWay(options.agent.id);
      const compaction = way && new AcpCompaction(way, (line) => {
        diagnostics.message(client, "host→agent", line);
        child.stdin?.write(`${line}\n`);
      }, (line) => link.agentLine(line), log);
      const link = bridge(ws, child, log, {
        launchSettings: applier,
        always,
        steering,
        compaction,
        onAgentLine: (line) => {
          diagnostics.message(client, "agent→view", line);
          sessionLog?.agentLine(`view-${client}`, line);
          usage?.agentLine(line);
          view.sessions.agentLine(line);
          plan.agentLine(line);
          activity.agentLine(client, line);
          activityChanged();
          options.onAgentLine?.(line);
        },
        onClientLine: (line) => {
          diagnostics.message(client, "view→agent", line);
          const own = hostRequest(line);
          if (own) return own;
          const loading = view.sessions.clientLine(line);
          if (loading) {
            const others = holders(client, loading.sessionId);
            const sameView = others.length > 0 && viewId !== undefined && others.every(([, held]) => held.viewId === viewId);
            if (others.length > 0 && !takesOver && !sameView) {
              log(`view ${client} asked for session ${loading.sessionId}, open in another view`);
              return JSON.stringify({
                jsonrpc: "2.0",
                id: loading.id,
                error: { code: OPEN_ELSEWHERE_CODE, message: "The session is open in another view", data: { reason: OPEN_ELSEWHERE_REASON } },
              });
            }
            for (const [other, held] of others) {
              log(`view ${client} takes session ${loading.sessionId} over from view ${other}`);
              held.takeOver?.();
            }
            view.sessions.open(loading.sessionId);
          }
          if (isPromptLine(line)) { recordViewPrompt(promptPath); userPrompt(line); }
          sessionLog?.clientLine(`view-${client}`, line);
          activity.clientLine(client, line);
          activityChanged();
          options.onClientLine?.(line);
          usage?.clientLine(line);
          return undefined;
        },
        onClose: (code, reason) => {
          log(`view ${client} closed (${code}${reason ? ` ${reason}` : ""})`);
          usage?.close();
          sessionLog?.streamGone(`view-${client}`);
          views.delete(client);
          activity.clientGone(client);
          activityChanged();
        },
      });
      view.takeOver = link.takeOver;
    });
  });

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? options.reuse?.port ?? 0, "127.0.0.1", () => resolveListen());
  });
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;

  mkdirSync(join(options.runtimeTempDir, "acp-session"), { recursive: true, mode: 0o700 });
  const temporaryPath = `${metadataPath}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, JSON.stringify({ url, token, processId: process.pid, agent: options.agent.id, mode: options.handoff ? "handoff" : "live" } satisfies AcpHostMetadata), { mode: 0o600 });
  chmodSync(temporaryPath, 0o600);
  renameSync(temporaryPath, metadataPath);
  if (options.warmSpare) spare = startAgent();
  log(`listening on ${url}`);

  const closeClients = () => {
    const hadHosted = hosted !== undefined || resting !== undefined;
    setEnded(false);
    hosted = undefined;
    resting = undefined;
    hostedView = undefined;
    // Its turns end with it: the pane is not left working.
    activity.clientGone(0);
    activityChanged();
    if (hadHosted && options.warmSpare && !closed && !spare) setTimeout(() => { if (!closed && !spare) spare = startAgent(); }, 3_000);
    for (const client of wss.clients) client.close(1001, "the session went back to the terminal");
    for (const child of children) {
      if (child === spare) continue;
      child.stdin?.end();
      child.kill("SIGTERM");
    }
  };

  async function startHosted(existing: string | undefined, resume?: { history: string[]; choices: Array<{ method: string; params: Record<string, unknown> }> }): Promise<string> {
    // A process of its own, started now: a spare started beside the TUI can be stuck on the
    // agent's store the TUI held (OpenCode answers no prompt then). And no spare beside it: the
    // views attach to this one, and two of some agents starting at once fight over their store
    // (OpenCode: "database is locked"). An agent whose spare holds nothing until a session
    // opens (Claude) opens it in the spare, which has loaded already.
    if (spare && !options.spareCanHost) {
      children.delete(spare);
      spare.stdin?.end();
      spare.kill("SIGTERM");
      spare = undefined;
    }
    const warm = spare;
    const child = takeAgent(false);
    // Each of the host's own sessions is a stream of its own: ids start again with its process.
    const hostedStream = `host-${child.pid ?? nextClient++}`;
    log(`the host starts a session of its own, agent ${child.pid}${child === warm ? " (started ahead)" : ""}`);
    hostedPid = child.pid;
    backgroundTasks = options.agent.id === "claude-acp" ? [] : undefined;
    const noteBackground = (tasks: BackgroundTask[] | undefined) => {
      const sessionId = session.sessionId;
      const dir = sessionId && ownRecord();
      if (!dir) return;
      try { writeBackground(dir, runOf(sessionId), tasks); } catch (error) { log(`its background commands: ${error instanceof Error ? error.message : String(error)}`); }
    };
    const session = new HostedSession(child, {
      launchSettings,
      background: options.agent.id === "claude-acp" ? new ClaudeBackground({
        onTasks: (sessionId, tasks) => {
          if (sessionId !== session.sessionId) return;
          backgroundTasks = tasks;
          // One that ended starts a turn in a moment: idle counts from here.
          lastBusyAt = Date.now();
          noteBackground(tasks);
        },
        onTurnStart: (sessionId, why) => {
          log(`the agent began a turn by itself: ${why}`);
          sessionLog?.ownTurnStart(sessionId, envelopeLine({ kind: "note", from: "agents" }, why));
          activity.ownTurn = true;
          activityChanged();
        },
        onTurnEnd: (sessionId, stopReason) => {
          sessionLog?.ownTurnEnd(sessionId, stopReason);
          activity.ownTurn = false;
          activityChanged();
        },
      }) : undefined,
      onAsk: (askId, params) => { try { permissionCard(askId, params); } catch (error) { log(`a permission card: ${error instanceof Error ? error.message : String(error)}`); } },
      onQuestion: (askId, params) => { questionCard(askId, params).catch((error: unknown) => log(`a question: ${error instanceof Error ? error.message : String(error)}`)); },
      onAskSettled: (askId, how, result) => {
        try { permissionSettled(askId); } catch (error) { log(`a permission card: ${error instanceof Error ? error.message : String(error)}`); }
        questionSettled(askId, how, result).catch((error: unknown) => log(`a question: ${error instanceof Error ? error.message : String(error)}`));
      },
      asksWithForms: options.agent.id === "claude-acp",
      onlyRefuses: wantsPassword,
      always: alwaysPlace,
      kiroSteering: options.agent.id === "kiro",
      compaction: compactionWay(options.agent.id),
      sessionUsage: options.sessionUsage,
      onAgentLine: (line) => {
        diagnostics.message(0, "agent→host", line);
        sessionLog?.agentLine(hostedStream, line);
        try { noteNow(line); } catch { /* the page's live line only */ }
        try { noteWriting(line); } catch (error) { log(`telling the coordinator what the agent wrote: ${error instanceof Error ? error.message : String(error)}`); }
        plan.agentLine(line);
        activity.agentLine(0, line);
        activityChanged();
        options.onAgentLine?.(line);
      },
      onClientLine: (line) => {
        diagnostics.message(0, "host→agent", line);
        sessionLog?.clientLine(hostedStream, line);
        activity.clientLine(0, line);
        activityChanged();
        options.onClientLine?.(line);
      },
      log,
    });
    answerPermission = (askId, optionId) => session.answerAsk(askId, optionId);
    answerQuestion = (askId, result) => session.answerQuestion(askId, result);
    child.once("exit", (code, signal) => {
      log(`agent ${child.pid} exited (${code ?? signal})`);
      sessionLog?.streamGone(hostedStream);
      // It ended by itself, perhaps in its turn: it works on nothing and asks nothing any more. The
      // host keeps its session, as at rest, and the next thing asked of it starts it again.
      const inTurn = activity.state !== "idle";
      activity.clientGone(0);
      if (hosted === undefined || hosted === session) {
        activity.ownTurn = false;
        if (backgroundTasks) { backgroundTasks = []; noteBackground(undefined); }
      }
      if (hosted !== session || closed) return;
      const sessionId = session.sessionId;
      if (inTurn) { try { recordAgentGone(sessionId, `${code ?? signal}`); } catch (error) { log(`the thread record: ${error instanceof Error ? error.message : String(error)}`); } }
      if (inTurn || !sessionId || !opensFromLog(sessionId)) setEnded(true);
      if (sessionId && opensFromLog(sessionId)) {
        hosted = undefined;
        resting = { sessionId };
        if (hostedView) { hostedView.live?.detach(); hostedView.live = undefined; hostedView.synced = true; }
        log(`session ${sessionId} is kept: its agent starts again when asked`);
      }
      activityChanged();
    });
    hosted = session;
    const id = await session.start(options.cwd, existing, resume);
    setEnded(false);
    noteBackground(backgroundTasks);
    // A coordinator's pane shows its conversation once it has one, not the session's own replay.
    // A coordinator's pane: its conversation once seeded (and never less than its sessions);
    // until then a run that started fresh shows the runs before it above its own.
    if (!resume) {
      seedConversation(id);
      const conversation = conversationHistory(id);
      if (conversation) session.replaceHistory(conversation);
      else {
        const earlier = earlierSessionsHistory(id);
        if (earlier.length > 0) session.prependHistory(earlier);
      }
    }
    return id;
  }

  return {
    url,
    token,
    metadataPath,
    closeClients,
    sessionInTui(sessionId) {
      sessionLog?.flush();
      if (options.sessionLog) markSessionLogInTui(options.sessionLog.harness, sessionId, options.sessionLog.root);
    },
    hostedPrompt,
    async loggedIn() {
      const text = loginRetry;
      loginRetry = undefined;
      log(`${options.agent.name} is logged in${text ? ": its refused turn goes again" : ""}`);
      // A fresh agent process reads the new login (one that refused may keep what it read).
      await rest(true, { anyway: true }).catch(() => false);
      if (text) await hostedPrompt(text).catch((error: unknown) => log(`the refused turn did not go again: ${error instanceof Error ? error.message : String(error)}`));
    },
    viewAttached(timeoutMs) {
      if (hostedView) return Promise.resolve(true);
      return new Promise((resolveAttached) => {
        const done = (attached: boolean) => { attachWaiters.delete(onAttach); clearTimeout(timer); resolveAttached(attached); };
        const onAttach = () => done(true);
        const timer = setTimeout(() => done(false), timeoutMs);
        attachWaiters.add(onAttach);
      });
    },
    async startHostedSession(existing?: string) {
      // A session with a log rests until a view asks its agent for something (or a prompt comes).
      if (existing && options.rest && opensFromLog(existing)) {
        if (spare) { children.delete(spare); spare.stdin?.end(); spare.kill("SIGTERM"); spare = undefined; }
        resting = { sessionId: existing };
        lastBusyAt = Date.now();
        log(`the host's session ${existing} opens from its log; its agent starts when asked`);
        // The mode the TUI showed as it handed over: the view shows it, the agent gets it awake.
        const mode = options.tuiMode?.();
        if (mode && options.sessionLog && setSessionLogMode(options.sessionLog.harness, existing, mode, options.sessionLog.root)) {
          log(`session ${existing}: mode ${mode}, as the TUI showed`);
        }
        return existing;
      }
      return await startHosted(existing);
    },
    async close() {
      if (closed) return;
      closed = true;
      if (restTimer) clearInterval(restTimer);
      setEnded(false);
      sessionLog?.flush();
      if (options.agentStateFile) unwatchFile(options.agentStateFile, agentStateChanged);
      queue.close();
      if (readAcpHostMetadata(metadataPath)?.token === token) {
        rmSync(metadataPath, { force: true });
        plan.close();
      }
      for (const client of wss.clients) client.close(1001, "host closing");
      for (const child of children) {
        child.stdin?.end();
        child.kill("SIGTERM");
      }
      // A client that does not answer, or a request still open, holds the server no longer than this.
      await new Promise<void>((done) => {
        const late = setTimeout(() => {
          for (const client of wss.clients) client.terminate();
          server.closeAllConnections();
          done();
        }, CLOSE_WITHIN_MS);
        server.close(() => { clearTimeout(late); done(); });
      });
    },
  };
}

/** The view of the host's own session. */
interface HostedViewConnection {
  ws: WebSocket;
  viewId?: string;
  client: number;
  send: (line: string) => void;
  /** Attached to the running agent; none while it rests. */
  live?: HostedView;
  /** What the view asked of a resting agent, sent once it has the session. */
  pending: string[];
  /** The view says it has the focus (`_agents/focus`): its agent does not rest. */
  focused: boolean;
  /** The view shows the session already (from its log): a wake gives it no history again. */
  synced?: boolean;
}

/** A view's notice that it has or lost the focus (`{focused}`), and that the user began typing
 *  (the resting agent starts). */
export const VIEW_FOCUS_METHOD = "_agents/focus";
export const WAKE_METHOD = "_agents/wake";

function isViewNotice(line: string): boolean {
  if (!line.includes("\"_agents/")) return false;
  const method = parseJson(line)?.method;
  return method === VIEW_FOCUS_METHOD || method === WAKE_METHOD;
}

interface OpenView {
  sessions: SessionTracker;
  viewId?: string;
  takeOver?: () => void;
}

/** The sessions a view has open: those it loads, and those it makes once the agent names them. */
export class SessionTracker {
  private readonly opened = new Set<string>();
  private readonly creating = new Set<string>();

  /** A message from the view; returns the session it asks to load (with the request's id), if
   *  it asks for one. The session is the view's once the host lets it have it (`open`). */
  clientLine(line: string): { id: string | number; sessionId: string } | undefined {
    const message = parseJson(line);
    if (!message || (typeof message.id !== "string" && typeof message.id !== "number")) return undefined;
    if (message.method === "session/new") {
      this.creating.add(String(message.id));
      return undefined;
    }
    if (message.method !== "session/load" && message.method !== "session/resume") return undefined;
    const sessionId = (message.params as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof sessionId !== "string" || !sessionId) return undefined;
    return { id: message.id, sessionId };
  }

  open(sessionId: string): void {
    this.opened.add(sessionId);
  }

  agentLine(line: string): void {
    if (this.creating.size === 0) return;
    const message = parseJson(line);
    if (!message || message.method !== undefined || message.id === undefined || message.id === null) return;
    if (!this.creating.delete(String(message.id))) return;
    const sessionId = (message.result as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof sessionId === "string" && sessionId) this.opened.add(sessionId);
  }

  has(sessionId: string): boolean {
    return this.opened.has(sessionId);
  }
}

function parseJson(line: string): { id?: unknown; method?: unknown; params?: unknown; result?: unknown } | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === "object" ? value as { id?: unknown; method?: unknown; params?: unknown; result?: unknown } : undefined;
  } catch {
    return undefined;
  }
}

/** The error a view's session/load gets when the session is open in another view. */
export const OPEN_ELSEWHERE_CODE = -32050;
export const OPEN_ELSEWHERE_REASON = "open-in-another-view";
/** The notification a view gets when another view has taken its session over. */
export const TAKEN_OVER_METHOD = "_agents/taken_over";
/** The close code of a view whose session another view took over. */
export const TAKEN_OVER_CLOSE_CODE = 4000;
/** A view's request to the host: whether it allows every tool call, and turning that on or off;
 *  and the notice every view gets when it changes. */
export const ALLOW_ALL_METHOD = "_agents/allow_all";

/** One WebSocket client to one agent process: a text frame is one JSON-RPC message, a stdout
 *  line is one frame back. */
function bridge(
  ws: WebSocket,
  child: ChildProcess,
  log: (message: string) => void,
  taps: Pick<AcpHostOptions, "onAgentLine"> & {
    /** Asks or answers the agent itself where the pane's command says so; what it handles goes
     *  no further. */
    launchSettings?: AcpLaunchSettingsApplier;
    /** Answers what is always allowed, and keeps what is from now on. */
    always?: AlwaysLine;
    /** Translates steering for an agent that has its own way to take it (Kiro). */
    steering?: KiroSteering;
    /** Provides /compact for an agent that does not offer it (acp-compaction.ts). */
    compaction?: AcpCompaction;
    /** Sees each message from the client; a reply it returns goes back instead of the message going on. */
    onClientLine?: (line: string) => string | undefined;
    onClose?: (code: number, reason: string) => void;
  } = {},
): { takeOver: () => void; agentLine: (line: string) => void } {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    child.stdin?.end();
    const timer = setTimeout(() => child.kill("SIGTERM"), 3_000);
    timer.unref();
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close();
  };
  const lines = createInterface({ input: child.stdout! });
  /** A line from the agent, or one the host speaks as the agent (a step of its /compact). */
  const agentLine = (raw: string) => {
    if (!raw.trim()) return;
    const steered = taps.steering ? taps.steering.agentLine(raw) : raw;
    const said = steered !== undefined && taps.compaction ? taps.compaction.agentLine(steered) : steered;
    if (said === undefined || taps.launchSettings?.agentLine(said)) return;
    const line = taps.always ? taps.always.agentLine(said) : said;
    if (line === undefined) return;
    taps.onAgentLine?.(line);
    if (ws.readyState === ws.OPEN) ws.send(line);
  };
  lines.on("line", agentLine);
  ws.on("message", (data, isBinary) => {
    if (isBinary || finished) return;
    const text = data.toString();
    // The view's notices for the host (its focus, typing): an agent of this kind never rests.
    if (isViewNotice(text)) return;
    const reply = taps.onClientLine?.(text);
    if (reply !== undefined) {
      if (ws.readyState === ws.OPEN) ws.send(reply);
      return;
    }
    if (taps.steering?.clientLine(text)) return;
    if (taps.compaction?.clientLine(text)) return;
    taps.launchSettings?.clientLine(text);
    const line = taps.always ? taps.always.clientLine(text) : text;
    child.stdin?.write(line.endsWith("\n") ? line : `${line}\n`);
  });
  ws.on("close", (code, reason) => { taps.onClose?.(code, reason.toString()); finish(); });
  ws.on("error", (error) => log(`client error: ${error.message}`));
  child.once("exit", (code, signal) => {
    log(`agent ${child.pid} exited (${code ?? signal})`);
    finish();
  });
  return {
    agentLine,
    // The adapter stops at once: until it is gone it would still answer the session's questions.
    takeOver: () => {
      if (finished) return;
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ jsonrpc: "2.0", method: TAKEN_OVER_METHOD, params: {} }));
      finished = true;
      child.stdin?.end();
      child.kill("SIGTERM");
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(TAKEN_OVER_CLOSE_CODE, "the session is open in another view");
    },
  };
}

/** The project's files for the view's @ menu: git's list where the folder is a repository. */
const fileLists = new Map<string, { at: number; files: Promise<string[]> }>();
function projectFiles(cwd: string): Promise<string[]> {
  const cached = fileLists.get(cwd);
  if (cached && Date.now() - cached.at < 10_000) return cached.files;
  const files = new Promise<string[]>((resolveFiles) => {
    execFile("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd, maxBuffer: 32 * 1024 * 1024, timeout: 5_000 }, (error, stdout) => {
      resolveFiles(error ? [] : stdout.split("\n").filter(Boolean));
    });
  });
  fileLists.set(cwd, { at: Date.now(), files });
  return files;
}

/** Files whose name starts with the query first, then those whose path holds it. */
/** What a thread's own page shows of it (GET /api/thread): its title and its brief (what its
 *  brief file says under "## Brief"). */
export function ownThreadPage(program: string, task: string): { task: string; program: string; title?: string; brief?: string; steps?: PlanStep[] } {
  const page: ReturnType<typeof ownThreadPage> = { task, program };
  if (!/^[\w.-]{1,120}$/.test(task)) return page;
  const steps = readPlanFile(threadStepsPath(program, task))?.steps;
  if (steps?.length) page.steps = steps;
  const dir = join(program, "tasks", task);
  try {
    const meta = JSON.parse(readFileSync(join(dir, "task.json"), "utf8")) as { title?: unknown };
    if (typeof meta.title === "string" && meta.title.trim()) page.title = meta.title.trim();
  } catch { /* a thread without its task file yet */ }
  try {
    const text = readFileSync(join(dir, "brief.md"), "utf8");
    const brief = briefSection(text);
    if (brief) page.brief = brief;
  } catch { /* no brief */ }
  return page;
}

/** The brief itself out of a worker's brief file (app-control/briefs.ts): what follows "## Brief"
 *  up to the CLI's own "## How to work here", else the whole file. */
function briefSection(text: string): string {
  const after = text.split(/^## Brief[ \t]*$/m)[1] ?? text;
  return after.split(/^## How to work here[ \t]*$/m)[0].replace(/^\s*ROLE:[^\n]*\n+/i, "").trim();
}

export function rankFiles(files: string[], query: string): string[] {
  if (!query) return files.slice(0, 50);
  const scored: Array<[number, string]> = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    const name = lower.slice(lower.lastIndexOf("/") + 1);
    const score = name.startsWith(query) ? 0 : name.includes(query) ? 1 : lower.includes(query) ? 2 : -1;
    if (score >= 0) scored.push([score * 10_000 + file.length, file]);
  }
  return scored.sort((a, b) => a[0] - b[0]).map(([, file]) => file);
}

function authorized(request: IncomingMessage, token: string, url: URL): boolean {
  const header = request.headers.authorization?.replace(/^Bearer\s+/i, "");
  return tokensMatch(token, header) || tokensMatch(token, url.searchParams.get("token"));
}

function readJson(request: IncomingMessage, limit = 16 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { request.destroy(); reject(new Error("too large")); return; }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try { resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (error) { reject(error); }
    });
    request.on("error", reject);
  });
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(value));
}

/**
 * The view's ways into the app and the pane's tmux session (src/acp-bridge.ts): reviews opened
 * beside the pane and their comments relayed back, the session's panes and what they show.
 * Answers true when it handled the request.
 */
function handleBridge(
  request: IncomingMessage,
  response: ServerResponse,
  context: {
    token: string;
    paneId: string;
    origin: string;
    reviews: ReviewStore;
    events: Set<ServerResponse>;
    appControl: AppControlTarget;
    /** The pane's directory: chips and peeks read only inside it. */
    cwd: string;
    queue: MessageQueue;
    agentName: string;
    history?: (limit: number) => Promise<PaneHistory>;
    /** The pane's screen, while a TUI or a shell runs in it. */
    terminal: TerminalReader | undefined;
    /** The login the pane's terminal offers or runs (a hand-off pane in view): its question. */
    loginQuestion?: () => TerminalQuestion | null;
    /** The thread the pane is, for its own page (GET /api/thread). */
    ownThread?: () => { program: string; task: string } | undefined;
    /** The program the pane coordinates, for its edited answers (GET /api/edits). */
    coordinatorProgram?: () => string | undefined;
    /** Where the session logs are, for a page's turn times (GET /api/turn-times). */
    sessionLogRoot?: string;
    sessionLogs: boolean;
    log: (message: string) => void;
  },
): boolean {
  const url = new URL(request.url ?? "/", context.origin);
  const path = url.pathname;
  const ours = path === "/api/events" || path === "/api/panes" || path.startsWith("/api/panes/")
    || path === "/api/review" || path.startsWith("/api/review/") || path === "/api/open-review"
    || path === "/api/steer" || path === "/api/queue" || path.startsWith("/api/queue/")
    || path === "/api/history" || path === "/api/terminal-question" || path === "/api/thread" || path === "/api/edits" || path === "/api/threads" || path === "/api/turn-times"
    || PEEK_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
  if (!ours) return false;
  if (!authorized(request, context.token, url)) {
    response.writeHead(401, { "Cache-Control": "no-store" }).end();
    return true;
  }
  const fail = (status: number) => (error: unknown) =>
    sendJson(response, status, { message: error instanceof Error ? error.message : String(error) });

  // Steering through the pane's steer inbox, for an agent that takes it there (Pi); 409 when it
  // cannot be steered, and the view queues the message instead.
  if (path === "/api/steer" && request.method === "GET") {
    const harness = context.queue.harness();
    sendJson(response, 200, { inbox: Boolean(harness), harness: harnessName(harness) ?? null });
    return true;
  }
  if (path === "/api/steer" && request.method === "POST") {
    readJson(request).then(async (body) => {
      const text = String((body as { text?: unknown } | undefined)?.text ?? "");
      if (!text.trim()) { sendJson(response, 400, { message: "nothing to send" }); return; }
      const outcome = await context.queue.steer(text);
      if (!outcome.ok) { sendJson(response, 409, { message: `${context.agentName} cannot take a message during its turn: ${outcome.reason}.` }); return; }
      context.log(`steer: ${outcome.state} (${outcome.message.id})`);
      sendJson(response, 200, { state: outcome.state, item: outcome.message });
    }).catch(fail(500));
    return true;
  }
  if (path === "/api/queue" && request.method === "GET") {
    sendJson(response, 200, { items: context.queue.list() });
    return true;
  }
  if (path === "/api/queue" && request.method === "POST") {
    readJson(request).then((body) => {
      const text = String((body as { text?: unknown } | undefined)?.text ?? "");
      if (!text.trim()) { sendJson(response, 400, { message: "nothing to queue" }); return; }
      sendJson(response, 200, { item: context.queue.add(text) });
    }, fail(400));
    return true;
  }
  const queued = path.match(/^\/api\/queue\/([A-Za-z0-9_-]+)(\/take)?$/);
  if (queued && request.method === "POST" && queued[2]) {
    const item = context.queue.take(queued[1]);
    sendJson(response, item ? 200 : 409, item ? { item } : { message: "already sent, or gone" });
    return true;
  }
  if (queued && request.method === "PATCH" && !queued[2]) {
    readJson(request).then((body) => {
      const item = context.queue.edit(queued[1], String((body as { text?: unknown } | undefined)?.text ?? ""));
      sendJson(response, item ? 200 : 409, item ? { item } : { message: "it cannot be changed now" });
    }, fail(400));
    return true;
  }
  if (queued && request.method === "DELETE" && !queued[2]) {
    const removed = context.queue.remove(queued[1]);
    sendJson(response, removed ? 200 : 409, removed ? {} : { message: "the agent has it already" });
    return true;
  }
  // What the pane's terminal asks (terminal-question.ts): the view hands the pane to its terminal
  // while it does. A hand-off pane whose view has the session shows only the view's transcript.
  if (path === "/api/terminal-question" && request.method === "GET") {
    const login = context.loginQuestion?.();
    if (login) { sendJson(response, 200, { question: login, tail: [] }); return true; }
    if (context.terminal === undefined) { sendJson(response, 200, { question: null, tail: [] }); return true; }
    try {
      sendJson(response, 200, context.terminal.read());
    } catch (error) {
      fail(502)(error);
    }
    return true;
  }
  // The pane's conversations with its agent, for the view's /resume.
  if (path === "/api/history" && request.method === "GET") {
    if (!context.history) { sendJson(response, 404, { message: `${context.agentName}'s conversations are not known here.` }); return true; }
    context.history(Number(url.searchParams.get("limit") ?? 30) || 30).then((history) => sendJson(response, 200, history), fail(502));
    return true;
  }
  // When each turn of a session began and ended, from its log: a page opened again shows its
  // turns' work line and time as they were (C5), which the harness's replay does not carry.
  if (path === "/api/turn-times" && request.method === "GET") {
    const session = url.searchParams.get("session") ?? "";
    const found = context.sessionLogs && session ? readSessionLog(session, { root: context.sessionLogRoot }) : undefined;
    sendJson(response, 200, { turns: found ? turnTimes(found.lines) : [] });
    return true;
  }
  if (path === "/api/thread" && request.method === "GET") {
    const own = context.ownThread?.();
    sendJson(response, 200, { thread: own ? ownThreadPage(own.program, own.task) : null });
    return true;
  }
  // A coordinator's threads, for the Threads list (/threads): what `agents threads` says of the
  // program, run as its own process. A row goes to the thread's own tab (the app's go-to-pane).
  if (path === "/api/threads" && request.method === "GET") {
    // By its program, or by its project's folder (a Threads tab New Project made).
    const named = url.searchParams.get("program") ?? "";
    let folder: string | undefined = url.searchParams.get("folder") || undefined;
    if (named) {
      try { folder = (JSON.parse(readFileSync(join(named, "program.json"), "utf8")) as { folder?: unknown }).folder as string | undefined; } catch { folder = undefined; }
    }
    if (typeof folder !== "string" || !folder) { sendJson(response, 404, { message: "That program is not known here." }); return true; }
    const [command, ...prefix] = getSelfArgv();
    execFile(command, [...prefix, "threads", "--json", "--cwd", folder], { encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, AGENTS_NO_AUTO_SETUP: "1" } }, (error, stdout) => {
      if (error) { sendJson(response, 502, { message: `agents threads failed: ${error.message}` }); return; }
      try {
        const listing = JSON.parse(stdout) as { programs?: Array<{ program?: string; name?: string; threads?: Array<Record<string, unknown>> }> };
        const entry = named
          ? listing.programs?.find((item) => item.program === named)
          : listing.programs?.find((item) => (item as { folder?: string }).folder === folder) ?? listing.programs?.[0];
        if (!entry?.program) { sendJson(response, 404, { message: "That program has no threads." }); return; }
        const program = entry.program;
        sendJson(response, 200, {
          program,
          name: entry.name ?? program.split("/").pop(),
          threads: (entry.threads ?? []).map((thread) => ({
            task: thread.task, title: thread.title, state: thread.state, updatedAt: thread.updatedAt ?? null, resolvedAt: thread.resolvedAt ?? null, createdAt: thread.createdAt ?? null,
            agent: thread.harness ?? (Array.isArray(thread.sessions) ? (thread.sessions[0] as { agent?: unknown } | undefined)?.agent ?? null : null),
            line: typeof thread.line === "string" ? thread.line : null,
            pane: typeof thread.pane === "string" ? thread.pane : null,
          })),
        });
      } catch (failure) {
        fail(502)(failure);
      }
    });
    return true;
  }
  if (path === "/api/events" && request.method === "GET") {
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    response.write(": connected\n\n");
    context.events.add(response);
    const ping = setInterval(() => response.write(": ping\n\n"), 25_000);
    request.on("close", () => { clearInterval(ping); context.events.delete(response); });
    return true;
  }
  if (path === "/api/panes" && request.method === "GET") {
    sessionPanes(context.paneId).then((panes) => {
      // With what each pane's agent is doing, for the dot on a pane's chip.
      const states = paneStates(getStateDir(), panes.map((pane) => pane.id));
      sendJson(response, 200, { panes: panes.map((pane) => ({ ...pane, ...(states[pane.id] ? { state: states[pane.id] } : {}) })) });
    }, fail(503));
    return true;
  }
  const paneMatch = path.match(/^\/api\/panes\/([^/]+)\/text$/);
  if (paneMatch && request.method === "GET") {
    let pane = "";
    try { pane = decodeURIComponent(paneMatch[1]); } catch { /* not a pane */ }
    paneText(pane, Number(url.searchParams.get("lines") ?? 200)).then((text) => sendJson(response, 200, { text }), fail(404));
    return true;
  }
  if (path === "/api/review" && request.method === "POST") {
    readJson(request).then((payload) => sendJson(response, 200, { id: context.reviews.put(payload) }), fail(400));
    return true;
  }
  const reviewMatch = path.match(/^\/api\/review\/([A-Za-z0-9_-]+)(\/send)?$/);
  if (reviewMatch && request.method === "GET" && !reviewMatch[2]) {
    const review = context.reviews.get(reviewMatch[1]);
    if (review === undefined) sendJson(response, 404, { message: "no such review" });
    else sendJson(response, 200, review);
    return true;
  }
  if (reviewMatch && request.method === "POST" && reviewMatch[2]) {
    readJson(request).then((body) => {
      const text = String((body as { text?: unknown }).text ?? "").trim();
      if (!text) { sendJson(response, 400, { message: "nothing to send" }); return; }
      const event = `event: send\ndata: ${JSON.stringify({ review: reviewMatch[1], text })}\n\n`;
      for (const listener of context.events) listener.write(event);
      sendJson(response, context.events.size > 0 ? 200 : 409, { delivered: context.events.size });
    }, fail(400));
    return true;
  }
  if (handlePeek(request, response, url, context, fail)) return true;
  if (path === "/api/open-review" && request.method === "POST") {
    readJson(request).then((body) => {
      const id = String((body as { id?: unknown }).id ?? "");
      if (context.reviews.get(id) === undefined) { sendJson(response, 404, { message: "no such review" }); return; }
      const page = hostPage(context, `/review/${id}`);
      return openPageBeside(context.appControl, context.paneId, page).then(
        () => sendJson(response, 200, { opened: true }),
        (error: unknown) => {
          context.log(`could not open the review beside the pane: ${error instanceof Error ? error.message : String(error)}`);
          fail(503)(error);
        },
      );
    }, fail(400));
    return true;
  }
  response.writeHead(405).end();
  return true;
}

/** One of the host's own pages for the pane (a review, an output, a bead), as the app opens it
 *  beside the pane: `agents-next=acp-page` tells Agents Next to give it the view's look and the
 *  pane's backdrop (ACPViewLook.isHostPage), the token stays in the fragment. */
export function hostPage(context: { origin: string; token: string }, path: string): string {
  return `${context.origin}${path}?agents-next=acp-page#token=${encodeURIComponent(context.token)}`;
}

/** Whether an agent's refusal of a prompt says it has no such session: it lost the session, or
 *  cannot open it now. Copilot 1.0.121 says "Session <id> not found" for a saved session it
 *  cannot load (1.0.123 says why instead); Claude, Codex and Kiro say "Session not found". */
export function sessionMissing(error: string | undefined): boolean {
  return typeof error === "string" && /\bsession\b[^\n]{0,80}?\bnot found\b/i.test(error);
}

/** What the view's chips and peeks ask the host (src/acp-peek.ts). */
/** A context that more than halves from at least this size in one run was compacted. */
const SHRUNK_FROM_TOKENS = 50_000;

/** Whether a run's context, last `before` (its usage.json), was compacted to `tokens` now: it more
 *  than halved from a large size, in the same run. */
export function shrankByCompaction(before: { run?: unknown; tokens?: unknown } | undefined, run: string, tokens: number): boolean {
  return tokens > 0 && before?.run === run && typeof before.tokens === "number" && before.tokens >= SHRUNK_FROM_TOKENS && tokens < before.tokens / 2;
}

const PEEK_PATHS = ["/api/resolve", "/api/peek", "/api/raw", "/api/git", "/api/commit", "/api/bead", "/api/link", "/api/open-page", "/api/output", "/api/text", "/api/typed", "/api/attachment"];

export function handlePeek(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  context: { cwd: string; token: string; paneId: string; origin: string; appControl: AppControlTarget; reviews: ReviewStore; events: Set<ServerResponse>; log: (message: string) => void },
  fail: (status: number) => (error: unknown) => void,
): boolean {
  const path = url.pathname;
  const cwd = context.cwd;
  const param = (name: string) => url.searchParams.get(name) ?? "";
  if (path === "/api/resolve" && request.method === "POST") {
    readJson(request, 256 * 1024).then(async (body) => {
      const names = (body as { names?: unknown })?.names;
      if (!Array.isArray(names)) { sendJson(response, 400, { message: "names are needed" }); return; }
      const near = (body as { near?: unknown })?.near;
      const folders = Array.isArray(near) ? near.filter((folder): folder is string => typeof folder === "string") : [];
      sendJson(response, 200, { resolved: await resolveNames(names.filter((name): name is string => typeof name === "string"), { cwd, files: () => projectFiles(cwd), bases: () => programDirectories(), near: () => workRoots(folders, cwd) }) });
    }).catch(fail(400));
    return true;
  }
  if (path === "/api/peek/file" && request.method === "GET") {
    const line = Number(param("line")) || undefined;
    const peek = peekFile(cwd, param("path"), line);
    if (peek) sendJson(response, 200, peek);
    else sendJson(response, 404, { message: "no such text file in the pane's directory" });
    return true;
  }
  if (path === "/api/text" && request.method === "GET") {
    const text = readText(cwd, param("path"));
    sendJson(response, text === null ? 404 : 200, text === null ? { message: "no such text file" } : { text });
    return true;
  }
  // A line the agents CLI typed into the pane's terminal: the views show it with the turn it starts.
  if (path === "/api/typed" && request.method === "POST") {
    readJson(request, 64 * 1024).then((body) => {
      const text = String((body as { text?: unknown })?.text ?? "").trim();
      if (!text) { sendJson(response, 400, { message: "text is needed" }); return; }
      const event = `event: typed\ndata: ${JSON.stringify({ text })}\n\n`;
      for (const listener of context.events) listener.write(event);
      sendJson(response, 200, { delivered: context.events.size });
    }, fail(400));
    return true;
  }
  if (path === "/api/raw" && request.method === "GET") {
    sendPicture(response, pictureFile(cwd, param("path")));
    return true;
  }
  if (path === "/api/git/summary" && request.method === "GET") {
    gitCommandSummary(cwd, param("command")).then((summary) => sendJson(response, 200, { summary }), () => sendJson(response, 200, { summary: null }));
    return true;
  }
  // A command's output, opened as a page of its own beside the pane.
  // A file pasted or dropped into the field: saved where the agent can read it, by its path.
  if (path === "/api/attachment" && request.method === "POST") {
    // The 100 MB the page reads of a file at most (composer.tsx, LARGEST_READ), in base64.
    readJson(request, 140 * 1024 * 1024).then((body) => {
      const { name, data } = (body ?? {}) as { name?: unknown; data?: unknown };
      if (typeof data !== "string") { sendJson(response, 400, { message: "data is needed" }); return; }
      sendJson(response, 200, { path: saveAttachment(typeof name === "string" ? name : "pasted", Buffer.from(data, "base64")) });
    }).catch(fail(400));
    return true;
  }
  if (path === "/api/output" && request.method === "POST") {
    readJson(request, 8 * 1024 * 1024).then(async (body) => {
      const { title, text } = (body ?? {}) as { title?: unknown; text?: unknown };
      if (typeof text !== "string") { sendJson(response, 400, { message: "text is needed" }); return; }
      const id = context.reviews.put({ kind: "output", title: typeof title === "string" ? title : "Output", text });
      await openPageBeside(context.appControl, context.paneId, hostPage(context, `/output/${id}`));
      sendJson(response, 200, { id });
    }).catch(fail(503));
    return true;
  }
  const output = path.match(/^\/api\/output\/([A-Za-z0-9_-]+)$/);
  if (output && request.method === "GET") {
    const stored = context.reviews.get(output[1]) as { kind?: string } | undefined;
    sendJson(response, stored?.kind === "output" ? 200 : 404, stored?.kind === "output" ? stored : { message: "gone" });
    return true;
  }
  if (path === "/api/git/snapshot" && request.method === "POST") {
    snapshotTree(cwd).then((tree) => sendJson(response, 200, { tree }), fail(500));
    return true;
  }
  if (path === "/api/git/changes" && request.method === "GET") {
    changesSince(cwd, param("tree")).then((changes) => sendJson(response, changes ? 200 : 404, changes ?? { message: "no snapshot to compare with" }), fail(500));
    return true;
  }
  if (path === "/api/git/diff" && request.method === "GET") {
    treeDiff(cwd, param("from"), param("to"), param("path")).then((diff) => sendJson(response, 200, { diff }), fail(500));
    return true;
  }
  if (path === "/api/git/versions" && request.method === "GET") {
    versionsBetween(cwd, param("from"), param("to"), param("path")).then((versions) => sendJson(response, versions ? 200 : 404, versions ?? {}), fail(500));
    return true;
  }
  const commit = path.match(/^\/api\/commit\/([0-9a-f]{7,40})(\/changes)?$/);
  if (commit && request.method === "GET") {
    (commit[2] ? commitChanges(cwd, commit[1]).then((changes) => ({ changes })) : commitInfo(cwd, commit[1]))
      .then((value) => sendJson(response, value ? 200 : 404, value ?? { message: "no such commit" }), fail(404));
    return true;
  }
  const bead = path.match(/^\/api\/bead\/([A-Za-z0-9._-]+)$/);
  if (bead && request.method === "GET") {
    const found = readBeads(cwd).get(bead[1]);
    sendJson(response, found ? 200 : 404, found ?? { message: "no such bead" });
    return true;
  }
  if (path === "/api/link" && request.method === "GET") {
    linkInfo(param("url")).then((info) => sendJson(response, 200, info), fail(500));
    return true;
  }
  if (path === "/api/open-page" && request.method === "POST") {
    readJson(request).then(async (body) => {
      const target = String((body as { url?: unknown })?.url ?? "");
      // A web page, or one of the host's own pages for the pane (a bead), with the pane's token.
      const own = target.startsWith("/bead/") ? hostPage(context, target) : null;
      if (!own && !/^https?:\/\//i.test(target)) { sendJson(response, 400, { message: "a web address is needed" }); return; }
      await openPageBeside(context.appControl, context.paneId, own ?? target);
      sendJson(response, 200, { opened: true });
    }).catch((error: unknown) => {
      context.log(`could not open a page beside the pane: ${error instanceof Error ? error.message : String(error)}`);
      fail(503)(error);
    });
    return true;
  }
  return false;
}

function handleControl(
  request: IncomingMessage,
  response: ServerResponse,
  token: string,
  handoff: AcpHandoffControl | undefined,
): void {
  const auth = request.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!tokensMatch(token, auth)) {
    response.writeHead(401, { "Cache-Control": "no-store" }).end();
    return;
  }
  if (!handoff) {
    response.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ message: "This agent shares its session live; there is nothing to hand over." }));
    return;
  }
  let body = "";
  request.on("data", (chunk: Buffer) => { body += chunk.toString(); if (body.length > 4096) request.destroy(); });
  request.on("end", async () => {
    try {
      if (request.url === "/api/return") {
        await handoff.giveBack();
        response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
        return;
      }
      const sessionId = String((JSON.parse(body || "{}") as { session?: unknown }).session ?? "").trim();
      if (!/^[A-Za-z0-9._:-]{1,200}$/.test(sessionId)) {
        response.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ message: "A session id is needed." }));
        return;
      }
      const result = await handoff.handOff(sessionId);
      response.writeHead(result.status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        .end(JSON.stringify({ message: result.message ?? "", session: result.session ?? null, ...(result.retry ? { retry: true } : {}) }));
    } catch (error) {
      response.writeHead(500, { "Content-Type": "application/json" })
        .end(JSON.stringify({ message: error instanceof Error ? error.message : String(error) }));
    }
  });
}

function handleHttp(
  request: IncomingMessage,
  response: ServerResponse,
  context: {
    webRoot: string;
    token: string;
    cwd: string;
    agent: { id: string; name: string };
    state: () => unknown;
    diagnostics: () => unknown;
    currentSession?: () => Promise<{ id: string | null; persisted: boolean; busy?: boolean } | undefined>;
  },
): void {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405).end();
    return;
  }
  if (url.pathname === "/healthz") {
    response.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("ok");
    return;
  }
  if (url.pathname === "/api/state" || url.pathname === "/api/files" || url.pathname === "/api/diagnostics" || url.pathname === "/api/session") {
    const auth = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (!tokensMatch(context.token, auth)) {
      response.writeHead(401, { "Cache-Control": "no-store" }).end();
      return;
    }
    if (url.pathname === "/api/state") {
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(context.state()));
      return;
    }
    if (url.pathname === "/api/session") {
      const send = (status: number, body: unknown) =>
        response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));
      if (!context.currentSession) {
        send(404, { message: "This agent's session is known only once it reports one." });
        return;
      }
      context.currentSession().then(
        (current) => current ? send(200, { sessionId: current.id, persisted: current.persisted, busy: current.busy ?? false }) : send(404, { message: "The agent has no session open yet." }),
        (error: unknown) => send(503, { message: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    if (url.pathname === "/api/diagnostics") {
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        .end(JSON.stringify({ ...(context.diagnostics() as object), state: context.state() }));
      return;
    }
    void projectFiles(context.cwd).then((files) => {
      const query = (url.searchParams.get("q") ?? "").toLowerCase();
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        .end(JSON.stringify({ files: rankFiles(files, query).slice(0, 20) }));
    });
    return;
  }
  if (url.pathname === "/api/info") {
    const auth = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (!tokensMatch(context.token, auth)) {
      response.writeHead(401, { "Cache-Control": "no-store" }).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      .end(JSON.stringify({ cwd: context.cwd, agent: context.agent }));
    return;
  }

  // Hashed build assets never change under their name; everything else is the app shell.
  const isAsset = url.pathname.startsWith("/assets/");
  const relative = isAsset ? url.pathname : "/index.html";
  const filePath = normalize(join(context.webRoot, decodeURIComponent(relative)));
  if (!filePath.startsWith(context.webRoot + sep) || !existsSync(filePath) || !statSync(filePath).isFile()) {
    response.writeHead(404, { "Cache-Control": "no-store" }).end("not found");
    return;
  }
  const small = isAsset ? packedAsset(filePath, request) : undefined;
  response.writeHead(200, {
    ...(small ? PACKED_HEADERS : {}),
    "Content-Type": CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream",
    "Cache-Control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...(isAsset ? {} : {
      // Thumbnails (QLThumbnailGenerator) and the faces of Settings › Fonts come from Agents Next
      // through schemes of its own.
      // The specimen page shows its frames in frames of its own (C6); nothing else is framed.
      "Content-Security-Policy": `default-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; style-src 'self' 'unsafe-inline'; img-src 'self' data: agents-next-thumbnail:; font-src 'self' agents-font:; frame-ancestors ${url.pathname === "/specimen" ? "'self'" : "'none'"}`,
    }),
  });
  if (request.method === "HEAD") { response.end(); return; }
  // The page's first frame names the agent (the field's "Ask Claude"), before it asks the host.
  response.end(isAsset ? small ?? readFileSync(filePath) : withAgentName(readFileSync(filePath, "utf8"), context.agent.name));
}

/** The app shell with the agent's name in a meta tag the page reads at once. */
export function withAgentName(html: string, name: string): string {
  const escaped = name.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const meta = `<meta name="acp-agent" content="${escaped}">`;
  return /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (head) => `${head}${meta}`)
    : html.replace(/^(<!doctype[^>]*>)?/i, (doctype) => `${doctype}${meta}`);
}

/** ACP's authRequired code: the agent refused for want of a login. */
export const ACP_AUTH_REQUIRED = -32000;

/** Whether a turn failed because its agent is not logged in (its login expired or was never
 *  made): ACP's authRequired, or an agent that says so in words. */
export function turnWantsLogin(turn: { error?: string; errorCode?: number }): boolean {
  if (!turn.error) return false;
  if (turn.errorCode === ACP_AUTH_REQUIRED && /auth/i.test(turn.error)) return true;
  return /\b(authentication required|not (logged|signed) in|log(in|ged in)? (has )?expired|please (run )?\/?login|run \/login|sign in again|re-?authenticate)\b/i.test(turn.error);
}

/** The error an agent ended its turn with in place of an answer, without its word "Error:" and
 *  the request id after it: Copilot ends a turn whose model call failed (its quota ran out, HTTP
 *  402) with one last message "Error: You have exceeded your monthly quota (Request ID: …)" and
 *  end_turn, at once or after the tools it ran before the call failed. Only a last message that is
 *  that one line: an answer that quotes an error among other words is an answer. */
export function agentErrorReply(turn: { reply: string; stopReason?: string }): string | undefined {
  if (turn.stopReason && turn.stopReason !== "end_turn") return undefined;
  const match = /^Error:\s*(\S[^\n]*)$/.exec(turn.reply.trim());
  if (!match) return undefined;
  return match[1].replace(/\s*\(Request ID: [^)]*\)\s*$/i, "").trim().slice(0, 300) || undefined;
}

/** The refusal of a tool call that a hook made because it errored ("Denied by preToolUse hook from
 *  … (hook errored)"), from its update's text; undefined for any other failure. A hook that decided
 *  to deny is the user's rule, not a fault. */
export function hookRefusal(update: Record<string, unknown>): string | undefined {
  const texts: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 6 || value == null) return;
    if (typeof value === "string") texts.push(value);
    else if (Array.isArray(value)) for (const item of value) visit(item, depth + 1);
    else if (typeof value === "object") for (const item of Object.values(value as Record<string, unknown>)) visit(item, depth + 1);
  };
  visit(update.content, 0);
  visit(update.rawOutput, 0);
  const found = texts.map((text) => /Denied by [^\n]*?hook[^\n]*?\(hook errored\)/i.exec(text)?.[0]).find(Boolean);
  return found?.slice(0, 200);
}
