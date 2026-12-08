import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

// Context size and spend of a Copilot session, read from Copilot's own session file
// (~/.copilot/session-state/<session>/events.jsonl). Its extension reports them for a TUI pane, but
// an ACP view's Copilot (a coordinator's or thread's page) runs no extension, so its gauge stayed
// empty (Peter, 2026-12-08). The events, as Copilot writes them:
//   session.usage_info / session.usage_checkpoint { currentTokens, tokenLimit } (or under tokenUsage),
//     a checkpoint with totalNanoAiu for every call before it;
//   assistant.usage { copilotUsage: { totalNanoAiu } } per call (older CLIs);
//   session.usage_record { usage: { inputTokens, maxPromptTokens, copilotUsage: { totalNanoAiu } } } per call.

export interface CopilotSessionUsage {
  contextTokens?: number;
  contextMax?: number;
  spend?: number;
  spendUnit?: string;
}

export function copilotSessionFile(sessionId: string, home = homedir()): string {
  return join(process.env.COPILOT_HOME || join(home, ".copilot"), "session-state", sessionId, "events.jsonl");
}

const number = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/** What a session's events say of its context and spend; nothing for an unknown session. */
export function copilotUsageFromEvents(lines: string[]): CopilotSessionUsage {
  let contextTokens: number | undefined;
  let contextMax: number | undefined;
  let nanoAiu: number | undefined;
  let sawAssistantUsage = false;
  for (const line of lines) {
    let event: { type?: string; data?: Record<string, any> };
    try { event = JSON.parse(line); } catch { continue; }
    const data = event.data ?? {};
    switch (event.type) {
      case "session.usage_info":
      case "session.usage_checkpoint": {
        contextTokens = number(data.currentTokens ?? data.tokenUsage?.currentTokens) ?? contextTokens;
        contextMax = number(data.tokenLimit ?? data.tokenUsage?.tokenLimit) ?? contextMax;
        const total = number(data.totalNanoAiu ?? data.accountingSnapshot?.totalNanoAiu);
        if (event.type === "session.usage_checkpoint" && total !== undefined) nanoAiu = total;
        break;
      }
      case "assistant.usage": {
        const call = number(data.copilotUsage?.totalNanoAiu);
        if (call !== undefined) { sawAssistantUsage = true; nanoAiu = (nanoAiu ?? 0) + call; }
        break;
      }
      case "session.usage_record": {
        const usage = data.usage ?? data;
        // The prompt of the last call is what the context holds now.
        const input = number(usage.inputTokens);
        const max = number(usage.maxPromptTokens);
        if (input !== undefined && max !== undefined && max > 0) { contextTokens = input; contextMax = max; }
        const call = number(usage.copilotUsage?.totalNanoAiu ?? data.totalNanoAiu);
        if (!sawAssistantUsage && call !== undefined) nanoAiu = (nanoAiu ?? 0) + call;
        break;
      }
      default:
        break;
    }
  }
  return {
    ...(contextTokens !== undefined && contextMax !== undefined ? { contextTokens, contextMax } : {}),
    ...(nanoAiu !== undefined ? { spend: Math.round(nanoAiu / 1e7) / 100, spendUnit: "AIU" } : {}),
  };
}

export function readCopilotSessionUsage(sessionId: string | undefined): CopilotSessionUsage {
  if (!sessionId || /[/\\]/.test(sessionId)) return {};
  const file = copilotSessionFile(sessionId);
  if (!existsSync(file)) return {};
  try {
    return copilotUsageFromEvents(readFileSync(file, "utf8").split("\n"));
  } catch {
    return {};
  }
}
