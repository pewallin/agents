import { existsSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { exec } from "./shell.js";
import { getAgentState, getAgentStateEntry, reportState, upsertStateSnapshotEntry } from "./state.js";
import { stateDuration, stateExternalSessionId } from "./scanner-state-runtime.js";
import { kiroLastTurnBoundary, kiroSessionTranscript } from "./kiro-sessions.js";
import { claudeLastTurnBoundary, claudeSessionTranscript, codexLastTurnBoundary } from "./interrupted-turns.js";
import type { TurnBoundary } from "./interrupted-turns.js";
import { sessionTranscriptPath } from "./scanner-history.js";
import type { StateEntry, StateSnapshot } from "./state.js";
import type { AgentStatus } from "./scanner-types.js";

export interface AgentDetector {
  isWorking(content: string, title: string, tmuxPaneId?: string): boolean;
  isIdle(content: string, title: string, tmuxPaneId?: string): boolean;
  isApproval(content: string, tmuxPaneId?: string): boolean;
  isQuestion(content: string, tmuxPaneId?: string): boolean;
}

const codexLogPath = join(homedir(), ".codex", "log", "codex-tui.log");
export interface CodexOpEntry {
  op: string;
  at?: number;
}

export interface CodexStreamDisconnectEntry {
  at?: number;
  attempt?: number;
  maxAttempts?: number;
}

let codexOpCache: { mtimeMs: number; latestOps: Map<string, CodexOpEntry> } | null = null;
let codexStreamDisconnectCache: {
  mtimeMs: number;
  latestDisconnects: Map<string, CodexStreamDisconnectEntry>;
} | null = null;

const CODEX_STREAM_DISCONNECT_ACTIVE_SECONDS = 180;

function codexLogTimestamp(line: string): number | undefined {
  const match = line.match(/^(\d{4}-\d{2}-\d{2}T[^\s]+Z)\s/);
  if (!match) return undefined;
  const parsed = Date.parse(match[1]);
  return Number.isFinite(parsed) ? parsed / 1000 : undefined;
}

export function extractLatestCodexOpEntriesFromLogLines(lines: string[]): Map<string, CodexOpEntry> {
  const latestOps = new Map<string, CodexOpEntry>();
  for (const line of lines) {
    if (!line) continue;
    const threadMatch = line.match(/thread_id=([0-9a-f-]+)/i) || line.match(/thread\.id=([0-9a-f-]+)/i);
    const opMatch = line.match(/codex\.op="([^"]+)"/i);
    if (!threadMatch || !opMatch) continue;
    const at = codexLogTimestamp(line);
    latestOps.set(threadMatch[1], {
      op: opMatch[1],
      ...(at !== undefined ? { at } : {}),
    });
  }
  return latestOps;
}

export function extractLatestCodexOpsFromLogLines(lines: string[]): Map<string, string> {
  return new Map(
    [...extractLatestCodexOpEntriesFromLogLines(lines).entries()].map(([threadId, entry]) => [threadId, entry.op]),
  );
}

export function extractLatestCodexStreamDisconnectEntriesFromLogLines(lines: string[]): Map<string, CodexStreamDisconnectEntry> {
  const latestDisconnects = new Map<string, CodexStreamDisconnectEntry>();
  for (const line of lines) {
    if (!line) continue;
    const threadMatch = line.match(/thread_id=([0-9a-f-]+)/i) || line.match(/thread\.id=([0-9a-f-]+)/i);
    if (!threadMatch) continue;
    const disconnectMatch = line.match(/stream disconnected - retrying sampling request \((\d+)\/(\d+)\b/i);
    if (!disconnectMatch) continue;
    const at = codexLogTimestamp(line);
    latestDisconnects.set(threadMatch[1], {
      attempt: Number(disconnectMatch[1]),
      maxAttempts: Number(disconnectMatch[2]),
      ...(at !== undefined ? { at } : {}),
    });
  }
  return latestDisconnects;
}

function latestCodexOpEntries(): Map<string, CodexOpEntry> {
  if (!existsSync(codexLogPath)) return new Map();
  try {
    const mtimeMs = statSync(codexLogPath).mtimeMs;
    if (codexOpCache?.mtimeMs === mtimeMs) return codexOpCache.latestOps;

    const tail = exec(`tail -n 4000 ${JSON.stringify(codexLogPath)} 2>/dev/null`);
    const latestOps = extractLatestCodexOpEntriesFromLogLines(tail.split("\n"));
    codexOpCache = { mtimeMs, latestOps };
    return latestOps;
  } catch {
    return new Map();
  }
}

function latestCodexStreamDisconnectEntries(): Map<string, CodexStreamDisconnectEntry> {
  if (!existsSync(codexLogPath)) return new Map();
  try {
    const mtimeMs = statSync(codexLogPath).mtimeMs;
    if (codexStreamDisconnectCache?.mtimeMs === mtimeMs) return codexStreamDisconnectCache.latestDisconnects;

    const tail = exec(`tail -n 4000 ${JSON.stringify(codexLogPath)} 2>/dev/null`);
    const latestDisconnects = extractLatestCodexStreamDisconnectEntriesFromLogLines(tail.split("\n"));
    codexStreamDisconnectCache = { mtimeMs, latestDisconnects };
    return latestDisconnects;
  } catch {
    return new Map();
  }
}

function isCodexApprovalPending(
  paneId?: string,
  snapshot?: StateSnapshot,
  codexOps: Map<string, CodexOpEntry> = latestCodexOpEntries(),
): boolean {
  const externalSessionId = stateExternalSessionId("codex", paneId, snapshot);
  if (!externalSessionId) return false;
  return codexOps.get(externalSessionId)?.op === "exec_approval";
}

function isCodexInterruptedAfterState(
  entry: StateEntry | null,
  paneId?: string,
  snapshot?: StateSnapshot,
  codexOps: Map<string, CodexOpEntry> = latestCodexOpEntries(),
): boolean {
  if (!entry || entry.state !== "working") return false;
  const externalSessionId = entry.externalSessionId || stateExternalSessionId("codex", paneId, snapshot);
  if (!externalSessionId) return false;
  const op = codexOps.get(externalSessionId);
  if (op?.op !== "interrupt" || op.at === undefined) return false;
  return op.at >= entry.ts + 1;
}

export function codexStreamDisconnectStatus(
  paneId?: string,
  snapshot?: StateSnapshot,
  disconnects: Map<string, CodexStreamDisconnectEntry> = latestCodexStreamDisconnectEntries(),
  now: number = Math.floor(Date.now() / 1000),
): { status: "stalled"; detail: string } | undefined {
  const externalSessionId = stateExternalSessionId("codex", paneId, snapshot);
  if (!externalSessionId) return undefined;
  const disconnect = disconnects.get(externalSessionId);
  if (!disconnect?.at) return undefined;
  if (now - disconnect.at > CODEX_STREAM_DISCONNECT_ACTIVE_SECONDS) return undefined;

  const entry = paneId ? getAgentStateEntry("codex", paneId, snapshot) : null;
  if (entry?.ts && disconnect.at < entry.ts - 1) return undefined;
  if (entry?.state === "approval" || entry?.state === "question") return undefined;

  const retry = disconnect.attempt && disconnect.maxAttempts
    ? ` ${disconnect.attempt}/${disconnect.maxAttempts}`
    : "";
  return { status: "stalled", detail: `stream disconnected${retry}` };
}

const genericDetector: AgentDetector = {
  isWorking(content, _title) {
    return /Working\.\.\.|Thinking\.\.\.|Running\.\.\.|Generating|Searching|Compiling|[⠁-⠿]/.test(content);
  },
  isIdle(content) {
    const bottom = content.split("\n").slice(-10).join("\n");
    return /❯|›|➜|\$\s*$|>\s*$|press enter|waiting|tab agents.*ctrl\+p/i.test(bottom);
  },
  isApproval(content) {
    return /needs-approval|Allow .*—|Do you want to run|Would you like to run the following command\?|Allow this action|\(Y\/n\)|\(y\/N\)|↑↓ to select|↑↓ to navigate|△ Permission required|Allow once.*Allow always.*Reject|Press enter to confirm or esc to cancel/i.test(content);
  },
  isQuestion(content) {
    const lines = content.split("\n").filter(Boolean);
    const tail = lines.slice(-8).join("\n");
    return /\?/.test(tail);
  },
};

function makeHookDetector(agentName: string, snapshot?: StateSnapshot): AgentDetector {
  return {
    isWorking(_c, _t, paneId) { return paneId ? getAgentState(agentName, paneId, snapshot) === "working" : false; },
    isIdle(_c, _t, paneId) {
      if (!paneId) return true;
      const s = getAgentState(agentName, paneId, snapshot);
      return s === "idle" || s === "question" || s === null;
    },
    isApproval(_c, paneId) { return paneId ? getAgentState(agentName, paneId, snapshot) === "approval" : false; },
    isQuestion(_content, paneId) { return paneId ? getAgentState(agentName, paneId, snapshot) === "question" : false; },
  };
}

function makeCodexDetector(snapshot?: StateSnapshot): AgentDetector {
  return {
    isWorking(_content, _title, paneId) {
      return paneId ? getAgentState("codex", paneId, snapshot) === "working" : false;
    },
    isIdle(_content, _title, paneId) {
      if (!paneId) return true;
      const s = getAgentState("codex", paneId, snapshot);
      return s === "idle" || s === "question" || s === null;
    },
    isApproval(_content, paneId) {
      return (paneId ? getAgentState("codex", paneId, snapshot) === "approval" : false)
        || isCodexApprovalPending(paneId, snapshot);
    },
    isQuestion(_content, paneId) {
      return paneId ? getAgentState("codex", paneId, snapshot) === "question" : false;
    },
  };
}

const claudeDetector = makeHookDetector("claude");
const codexDetector = makeCodexDetector();
const copilotDetector = makeHookDetector("copilot");
const piDetector = makeHookDetector("pi");
const opencodeDetector = makeHookDetector("opencode");
const kiroDetector = makeHookDetector("kiro");
const hermesDetector = makeHookDetector("hermes");

export function getDetector(agent: string, snapshot?: StateSnapshot): AgentDetector {
  switch (agent.toLowerCase()) {
    case "claude":   return snapshot ? makeHookDetector("claude", snapshot) : claudeDetector;
    case "codex":    return snapshot ? makeCodexDetector(snapshot) : codexDetector;
    case "copilot":  return snapshot ? makeHookDetector("copilot", snapshot) : copilotDetector;
    case "pi":       return snapshot ? makeHookDetector("pi", snapshot) : piDetector;
    case "opencode": return snapshot ? makeHookDetector("opencode", snapshot) : opencodeDetector;
    case "kiro":     return snapshot ? makeHookDetector("kiro", snapshot) : kiroDetector;
    case "hermes":   return snapshot ? makeHookDetector("hermes", snapshot) : hermesDetector;
    default:          return genericDetector;
  }
}

export function shouldTreatCodexWorkingAsIdle(
  _content: string,
  _title: string,
  paneId?: string,
  snapshot?: StateSnapshot,
  codexOps: Map<string, CodexOpEntry> = latestCodexOpEntries(),
  turnBoundaryOf: (sessionId: string) => TurnBoundary | undefined = codexTurnBoundaryOfSession,
): boolean {
  if (!paneId) return false;
  const entry = getAgentStateEntry("codex", paneId, snapshot);
  if (isCodexApprovalPending(paneId, snapshot, codexOps)) return false;
  return isCodexInterruptedAfterState(entry, paneId, snapshot, codexOps)
    || isWorkingStateAfterInterrupt(entry, turnBoundaryOf);
}

export function reconcileStaleCodexWorkingState(
  content: string,
  title: string,
  paneId?: string,
  snapshot?: StateSnapshot,
  codexOps: Map<string, CodexOpEntry> = latestCodexOpEntries(),
): void {
  if (!paneId) return;
  const entry = getAgentStateEntry("codex", paneId, snapshot);
  if (!entry || entry.state !== "working") return;

  if (!shouldTreatCodexWorkingAsIdle(content, title, paneId, snapshot, codexOps)) return;
  const updated = reportState("codex", paneId, "idle", {
    activity: false,
    ...(entry.provider ? { provider: entry.provider } : {}),
    ...(entry.modelId ? { modelId: entry.modelId } : {}),
    ...(entry.modelLabel ? { modelLabel: entry.modelLabel } : {}),
    ...(entry.modelSource ? { modelSource: entry.modelSource } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.externalSessionId ? { externalSessionId: entry.externalSessionId } : {}),
    ...(entry.context ? { context: entry.context } : {}),
    ...(entry.workspace ? { workspace: entry.workspace } : {}),
    ...(entry.contextTokens !== undefined ? { contextTokens: entry.contextTokens } : {}),
    ...(entry.contextMax !== undefined ? { contextMax: entry.contextMax } : {}),
    ...(entry.spend !== undefined ? { spend: entry.spend, spendUnit: entry.spendUnit } : {}),
  });
  if (snapshot) upsertStateSnapshotEntry(snapshot, updated);
}

/** A Kiro turn the user cancelled ends without a Stop hook, so its pane kept "working" while Kiro
 *  waited at its prompt, and lines queued for it waited until the next prompt. Its transcript's
 *  turn_end says the turn is over: a "working" reported no later than that end is idle. */
export function isKiroWorkingStateAfterTurnEnd(
  entry: StateEntry | null,
  boundaryOf: (sessionId: string) => { ended: boolean; at: number } | undefined = kiroTurnBoundaryOfSession,
): boolean {
  if (!entry || entry.state !== "working" || !entry.externalSessionId) return false;
  const boundary = boundaryOf(entry.externalSessionId);
  // A hook's timestamp is floored to the second; a turn_end in that second or later ends its turn.
  return Boolean(boundary?.ended && boundary.at >= entry.ts * 1000);
}

function kiroTurnBoundaryOfSession(sessionId: string): { ended: boolean; at: number } | undefined {
  const transcript = kiroSessionTranscript(sessionId);
  return transcript ? kiroLastTurnBoundary(transcript) : undefined;
}

export function reconcileCancelledKiroTurn(paneId?: string, snapshot?: StateSnapshot): void {
  if (!paneId) return;
  const entry = getAgentStateEntry("kiro", paneId, snapshot);
  if (!isKiroWorkingStateAfterTurnEnd(entry)) return;
  const updated = reportState("kiro", paneId, "idle", { activity: false, clearDetail: true });
  if (snapshot) upsertStateSnapshotEntry(snapshot, updated);
}

/** A Claude or Codex turn the user interrupted (Esc) ends without a Stop hook, so its pane kept
 *  "working" while the agent waited at its prompt: Claude's until its idle notification a minute
 *  later, Codex's until the next prompt. The transcript's latest turn boundary then says the turn
 *  was interrupted: a "working" reported before that boundary's second is idle. A boundary in the
 *  same second as the report may belong to a turn the user started right after it, so it is left.
 *  A failed turn (out of usage, not logged in) runs no Stop hook either, and fails at once: one that
 *  failed in the second its working was reported in is over. */
export function isWorkingStateAfterInterrupt(
  entry: StateEntry | null,
  boundaryOf: (sessionId: string, cwd?: string) => TurnBoundary | undefined,
): boolean {
  if (!entry || entry.state !== "working" || !entry.externalSessionId) return false;
  const boundary = boundaryOf(entry.externalSessionId, entry.workspace?.cwd);
  return Boolean((boundary?.interrupted && boundary.at >= (entry.ts + 1) * 1000) || (boundary?.failed && boundary.at >= entry.ts * 1000));
}

function claudeTurnBoundaryOfSession(sessionId: string, cwd?: string): TurnBoundary | undefined {
  const transcript = claudeSessionTranscript(sessionId, cwd);
  return transcript ? claudeLastTurnBoundary(transcript) : undefined;
}

function codexTurnBoundaryOfSession(sessionId: string): TurnBoundary | undefined {
  const transcript = sessionTranscriptPath("codex", sessionId);
  return transcript ? codexLastTurnBoundary(transcript) : undefined;
}

export function reconcileInterruptedClaudeTurn(paneId?: string, snapshot?: StateSnapshot): void {
  if (!paneId) return;
  const entry = getAgentStateEntry("claude", paneId, snapshot);
  if (!isWorkingStateAfterInterrupt(entry, claudeTurnBoundaryOfSession)) return;
  const updated = reportState("claude", paneId, "idle", { activity: false, clearDetail: true });
  if (snapshot) upsertStateSnapshotEntry(snapshot, updated);
}

export const HOOK_AGENTS = new Set(["claude", "codex", "copilot", "pi", "opencode", "kiro", "hermes"]);

export function resolveStatusFromContent(
  title: string,
  windowActivity: number,
  agent: string,
  tailContent: string,
  tmuxPaneId?: string,
  snapshot?: StateSnapshot,
  fullPane?: string,
): { status: AgentStatus; detail?: string } {
  const detector = getDetector(agent, snapshot);
  const dur = stateDuration(agent, tmuxPaneId, snapshot);
  const agentName = agent.toLowerCase();

  if (HOOK_AGENTS.has(agentName)) {
    const content = agentName === "codex" ? tailContent : "";
    if (agentName === "codex") reconcileStaleCodexWorkingState(content, title, tmuxPaneId, snapshot);
    if (agentName === "kiro") reconcileCancelledKiroTurn(tmuxPaneId, snapshot);
    if (agentName === "claude") reconcileInterruptedClaudeTurn(tmuxPaneId, snapshot);

    if (detector.isApproval(content, tmuxPaneId)) return { status: "attention", detail: dur };
    const disconnected = agentName === "codex" ? codexStreamDisconnectStatus(tmuxPaneId, snapshot) : undefined;
    if (disconnected) return disconnected;
    if (detector.isIdle(content, title, tmuxPaneId)) {
      if (detector.isQuestion(content, tmuxPaneId)) return { status: "question", detail: dur };
      return { status: "idle" };
    }
    if (detector.isWorking(content, title, tmuxPaneId)) return { status: "working", detail: dur };
    return { status: "idle" };
  }

  if (detector.isApproval(tailContent, tmuxPaneId)) return { status: "attention", detail: dur };
  if (detector.isIdle(tailContent, title, tmuxPaneId)) {
    if (detector.isQuestion(tailContent, tmuxPaneId)) return { status: "question", detail: dur };
    return { status: "idle" };
  }
  if (detector.isWorking(tailContent, title, tmuxPaneId)) return { status: "working", detail: dur };

  if (fullPane !== undefined) {
    const isEmpty = fullPane.replace(/\s/g, "").length === 0;
    if (isEmpty) return { status: "idle" };
  }

  const now = Math.floor(Date.now() / 1000);
  const age = now - windowActivity;
  if (age < 120) return { status: "stalled", detail: `${age}s` };
  return { status: "idle", detail: `${Math.floor(age / 60)}m` };
}
