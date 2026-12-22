// The approval level a worker starts with: the one the user has chosen for its coordinator (Peter,
// 2026-12-01). A worker starts with its coordinator's command, whose flags say what the user chose
// in Settings; what they chose since, in the coordinator's view, is its host's to say. Only the
// same harness: another one's levels are not these, and its profile is the user's own choice.

import { spawnSync } from "node:child_process";
import { normalizeAgentName, shellCommand, splitShellWords, findAgentArgvIndex, stripFlagAndValue } from "./launch.js";
import { acpViewHost } from "./spawn-support.js";
import { acpViewAgent } from "../agent-registry.js";

// The token goes to curl on stdin, not on its command line.
export function hostGet(paneID: string, route: string) {
  const host = acpViewHost(paneID);
  if (!host) return undefined;
  const result = spawnSync("curl", ["-s", "-f", "-m", "3", "-K", "-", `${host.url}${route}`], {
    input: `header = "Authorization: Bearer ${host.token}"\n`,
    encoding: "utf8",
    timeout: 4000,
  });
  if (result.status !== 0) return undefined;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
}

/** How much an agent does without asking: Claude's mode, another's "allow all". */
export interface ApprovalLevel { agent: string; allowAll?: boolean; mode?: string }

// The level of the agent in a pane as its host has it now: { agent, allowAll?, mode? }. Nothing
// for a pane without a view host, or with one from before it said.
export function paneApprovals(paneID: string): ApprovalLevel | undefined {
  const level = hostGet(paneID, "/api/approvals");
  return level && typeof level.agent === "string" ? level : undefined;
}

// Claude's modes that say what it asks about. Planning is a way to work, not a level, and a worker
// has to do the work: one whose coordinator plans, or is in a mode not known here, asks about everything,
// never what the command's flags would allow it.
const CLAUDE_LEVELS = new Set(["default", "acceptEdits", "bypassPermissions", "dontAsk", "auto"]);

// `launchCommand` with the level in place of the one its own flags name, stricter or looser. The
// command comes back as it is for another harness, or one whose level is no option of its command.
export function withApprovals(launchCommand: string, level: ApprovalLevel | undefined) {
  if (!level) return launchCommand;
  const argv = splitShellWords(launchCommand);
  const at = findAgentArgvIndex(argv);
  if (at < 0) return launchCommand;
  const agent = normalizeAgentName(argv[at]);
  if (acpViewAgent(agent)?.registryId !== level.agent) return launchCommand;
  const prefix = argv.slice(0, at + 1);
  const rest = argv.slice(at + 1);
  if (agent === "claude") {
    if (!level.mode) return launchCommand;
    const mode = CLAUDE_LEVELS.has(level.mode) ? level.mode : "default";
    const kept = stripFlagAndValue(rest.filter(word => word !== "--dangerously-skip-permissions"), new Set(["--permission-mode"]));
    return shellCommand([...prefix, ...kept, "--permission-mode", mode]);
  }
  if (typeof level.allowAll !== "boolean") return launchCommand;
  if (agent === "kiro") {
    const kept = rest.filter(word => word !== "-a" && word !== "--trust-all-tools");
    // Its options are the chat command's, which is the one without a name.
    const chat = kept[0] === "chat" || !level.allowAll ? kept : ["chat", ...kept];
    return shellCommand([...prefix, ...chat, ...(level.allowAll ? ["--trust-all-tools"] : [])]);
  }
  if (agent === "opencode") {
    const kept = rest.filter(word => word !== "--auto");
    return shellCommand([...prefix, ...kept, ...(level.allowAll ? ["--auto"] : [])]);
  }
  return launchCommand;
}
