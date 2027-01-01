import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "fs";
import { join } from "path";
import { getLogsDir } from "./paths.js";
import { execFileCapture } from "./shell.js";

export interface TmuxReportBindingInput {
  requestedSession: string;
  reportedAgent: string;
  paneCwd?: string;
  paneOwner?: string;
  commandId?: string;
  commandContentKind?: string;
  commandOwner?: string;
  reportedExternalSessionId?: string;
  expectedExternalSessionId?: string;
  liveAgent?: string;
  foregroundAgent?: string;
}

export type TmuxReportBinding =
  | {
      owned: true;
      requestedSession: string;
      paneCwd?: string;
      reason: "managed-command" | "app-owned-live-agent" | "live-descendant-agent" | "foreground-agent";
    }
  | {
      owned: false;
      requestedSession: string;
      reason: "unverified-pane";
    };

export function requiresTmuxReportProcessScan(input: TmuxReportBindingInput): boolean {
  const externalSessionConflicts = !!input.reportedExternalSessionId?.trim()
    && !!input.expectedExternalSessionId?.trim()
    && input.reportedExternalSessionId.trim() !== input.expectedExternalSessionId.trim();
  const commandMatches = input.commandOwner === "launcher"
    && input.commandContentKind === "agent"
    && input.commandId?.trim().toLowerCase() === input.reportedAgent.trim().toLowerCase();
  return externalSessionConflicts || (!commandMatches && input.foregroundAgent?.trim().toLowerCase() !== input.reportedAgent.trim().toLowerCase());
}

/** Whether the pane's ACP host runs (its metadata file names its process): then it reports the
 *  agent's state itself, and the hooks of the agent it holds have nothing to add. */
export function paneHostRuns(metadataPath: string): boolean {
  try {
    const pid = (JSON.parse(readFileSync(metadataPath, "utf8")) as { processId?: unknown }).processId;
    return typeof pid === "number" && pid > 0 && process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function resolveTmuxReportBinding(input: TmuxReportBindingInput): TmuxReportBinding {
  const reportedAgent = input.reportedAgent.trim().toLowerCase();
  const externalSessionConflicts = !!input.reportedExternalSessionId?.trim()
    && !!input.expectedExternalSessionId?.trim()
    && input.reportedExternalSessionId.trim() !== input.expectedExternalSessionId.trim();

  if (externalSessionConflicts && input.liveAgent?.trim().toLowerCase() !== reportedAgent) {
    return {
      owned: false,
      requestedSession: input.requestedSession,
      reason: "unverified-pane",
    };
  }

  const managedCommandMatches = input.commandOwner === "launcher"
    && input.commandContentKind === "agent"
    && input.commandId?.trim().toLowerCase() === reportedAgent;

  if (managedCommandMatches) {
    return {
      owned: true,
      requestedSession: input.requestedSession,
      ...(input.paneCwd ? { paneCwd: input.paneCwd } : {}),
      reason: "managed-command",
    };
  }

  const appOwnedLiveAgentMatches = input.paneOwner === "app_owned"
    && input.liveAgent?.trim().toLowerCase() === reportedAgent;

  if (appOwnedLiveAgentMatches) {
    return {
      owned: true,
      requestedSession: input.requestedSession,
      ...(input.paneCwd ? { paneCwd: input.paneCwd } : {}),
      reason: "app-owned-live-agent",
    };
  }

  // A verified primary reporter may replace metadata left by an earlier agent.
  const liveAgentMatches = input.liveAgent?.trim().toLowerCase() === reportedAgent;

  if (liveAgentMatches) {
    return {
      owned: true,
      requestedSession: input.requestedSession,
      ...(input.paneCwd ? { paneCwd: input.paneCwd } : {}),
      reason: "live-descendant-agent",
    };
  }

  if (input.foregroundAgent?.trim().toLowerCase() === reportedAgent) {
    return {
      owned: true,
      requestedSession: input.requestedSession,
      ...(input.paneCwd ? { paneCwd: input.paneCwd } : {}),
      reason: "foreground-agent",
    };
  }

  return {
    owned: false,
    requestedSession: input.requestedSession,
    reason: "unverified-pane",
  };
}

/** A rejected report leaves no state, so it is written to the hook log with what the pane
 *  showed; otherwise an agent that is never verified looks the same as one never reporting. */
export function logRejectedReport(input: TmuxReportBindingInput): void {
  try {
    const fields = [
      `pane=${input.requestedSession}`,
      `foreground=${input.foregroundAgent ?? "-"}`,
      `live=${input.liveAgent ?? "-"}`,
      `owner=${input.paneOwner ?? "-"}`,
      `command=${input.commandId ?? "-"}/${input.commandContentKind ?? "-"}/${input.commandOwner ?? "-"}`,
      `session=${input.reportedExternalSessionId ?? "-"}/${input.expectedExternalSessionId ?? "-"}`,
      ...tmuxReachability(input.requestedSession),
    ];
    appendHooksLog(`${input.reportedAgent} rejected unverified-pane ${fields.join(" ")}`);
  } catch {}
}

/** A Codex report from the shared app-server names the pane of the Codex that started it. With
 *  more than one Codex using it, which one reports is unknown, so the report is left out. */
export function logRejectedSharedAppServerReport(envPane: string | undefined, clients: string[]): void {
  appendHooksLog(`codex rejected shared-app-server pane=${envPane || "-"} clients=${clients.join(",") || "-"}`
    + " (a Codex started with --no-daemon or through agents codex-session reports its own pane)");
}

/** One line in logs/hooks.log, which `agents doctor` shows as recent hook failures. */
export function appendHooksLog(line: string): void {
  try {
    const dir = getLogsDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "hooks.log");
    try {
      if (statSync(file).size > 262_144) renameSync(file, `${file}.1`);
    } catch {}
    appendFileSync(file, `${new Date().toISOString().replace(/\.\d+Z$/, "Z")} ${line}\n`);
  } catch {}
}

/** Why the pane could not be read: whether this process reaches the pane's tmux server. */
function tmuxReachability(pane: string): string[] {
  if (!pane.startsWith("%")) return [];
  const probe = execFileCapture("tmux", ["display-message", "-p", "-t", pane, "#{pane_id}"]);
  const error = probe.error ? (probe.error as NodeJS.ErrnoException).code ?? String(probe.error) : probe.stderr;
  const socket = (process.env.TMUX ?? "").split(",")[0];
  return [
    `tmux=${probe.status === 0 ? "ok" : `exit:${probe.status}:${(error || "-").replace(/\s+/g, "_").slice(0, 120)}`}`,
    `TMUX=${socket || "unset"}`,
    `TMUX_TMPDIR=${process.env.TMUX_TMPDIR || "unset"}`,
    `PATH=${(process.env.PATH ?? "").slice(0, 160)}`,
  ];
}
