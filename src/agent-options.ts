// What the options of an agent's command are: which name the session it opens, and which are
// settings of how it works. One list, for everything that starts an agent from a command that was
// another agent's or had a session before (`agents project new`, `agents spawn`, a resume).
//
//   inheritedCommand   a new agent takes over its starter's command: only what is known here to be
//                      a setting comes along. The starter's session, prompt, folder and app-server
//                      do not, nor an option not known here. A new option that names a session is
//                      then left out, not followed (2026-12-31: a project made by a resumed
//                      coordinator opened that coordinator's own session).
//   newSessionCommand  a command somebody chose (a project's agent, a profile, --launch-command):
//                      it stays as it was written, without the session it names.
import path from "node:path";
import { normalizeAgentName } from "./agent-registry.js";
import { commandWords, shellCommand } from "./command-words.js";

interface OptionNames {
  /** Alone. */
  flags?: string[];
  /** With one value. */
  value?: string[];
  /** With a value that may be left out. */
  optional?: string[];
  /** With one value or more. */
  many?: string[];
}

interface AgentOptions {
  /** They pick the session the agent opens. */
  session: OptionNames & { subcommands?: string[] };
  settings: OptionNames & { subcommands?: string[] };
}

const OPTIONS: Record<string, AgentOptions> = {
  claude: {
    session: { flags: ["--continue", "-c", "--fork-session"], value: ["--session-id"], optional: ["--resume", "-r", "--from-pr", "--teleport"] },
    settings: {
      flags: [
        "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--restricted", "--safe-mode", "--bare",
        "--strict-mcp-config", "--disable-slash-commands", "--exclude-dynamic-system-prompt-sections", "--brief",
        "--chrome", "--no-chrome", "--ide", "--ax-screen-reader", "--verbose",
      ],
      value: [
        "--model", "--fallback-model", "--effort", "--permission-mode", "--agent", "--agents", "--autocompact",
        "--settings", "--setting-sources", "--system-prompt", "--system-prompt-file", "--append-system-prompt",
        "--append-system-prompt-file", "--system-prompt-snapshot", "--plugin-dir", "--plugin-url",
      ],
      many: ["--add-dir", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--tools", "--mcp-config", "--betas"],
    },
  },
  codex: {
    session: { flags: ["--last", "--all", "--include-non-interactive"], subcommands: ["resume", "fork"] },
    settings: {
      flags: [
        "--full-auto", "--yolo", "--approve-for-me", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust",
        "--strict-config", "--oss", "--search", "--no-alt-screen",
      ],
      value: ["-c", "--config", "--enable", "--disable", "-m", "--model", "--local-provider", "-p", "--profile", "-s", "--sandbox", "-a", "--ask-for-approval", "--add-dir"],
    },
  },
  copilot: {
    session: { flags: ["--continue"], optional: ["--resume"] },
    settings: {
      flags: [
        "--allow-all", "--allow-all-tools", "--allow-all-paths", "--allow-all-urls", "--yolo", "--sandbox", "--no-sandbox",
        "--disallow-temp-dir", "--disable-builtin-mcps", "--disable-parallel-tools-execution", "--enable-all-github-mcp-tools",
        "--experimental", "--no-experimental", "--no-ask-user", "--no-auto-update", "--no-custom-instructions",
        "--banner", "--no-color", "--plain-diff", "--screen-reader",
      ],
      value: [
        "--model", "--effort", "--reasoning-effort", "--agent", "--add-dir", "--add-github-mcp-tool", "--add-github-mcp-toolset",
        "--additional-mcp-config", "--config-dir", "--disable-mcp-server", "--log-dir", "--log-level", "--stream",
      ],
      many: ["--allow-tool", "--allow-url", "--available-tools", "--deny-tool", "--deny-url", "--excluded-tools"],
    },
  },
  kiro: {
    session: { flags: ["--resume", "-r", "--resume-picker"], value: ["--resume-id"] },
    settings: {
      flags: ["-a", "--trust-all-tools", "--trust-workspace", "--require-mcp-startup", "--tui", "--legacy-ui", "--v1", "--v2", "--v3", "-v", "--verbose"],
      value: ["--agent", "--model", "--effort", "--trust-tools", "--workspace-trust", "--agent-engine", "--mode", "-w", "--wrap"],
      subcommands: ["chat"],
    },
  },
  opencode: {
    session: { flags: ["--continue", "-c", "--fork"], value: ["--session", "-s"] },
    settings: { flags: ["--auto", "--print-logs", "--pure"], value: ["--model", "-m", "--agent", "--log-level"] },
  },
  pi: {
    // Pi's --resume picks a session in a menu, and takes no value.
    session: { flags: ["--continue", "-c", "--resume", "-r"], value: ["--session", "--session-id", "--fork"] },
    settings: {
      flags: [
        "--no-session", "--no-tools", "-nt", "--no-builtin-tools", "-nbt", "--no-extensions", "-ne", "--no-mcp", "--no-skills", "-ns",
        "--no-prompt-templates", "-np", "--no-themes", "--no-context-files", "-nc", "--verbose", "--approve", "-a", "--no-approve", "-na",
        "--offline", "--yolo",
      ],
      value: [
        "--provider", "--model", "--models", "--api-key", "--thinking", "--system-prompt", "--append-system-prompt", "--session-dir",
        "--tools", "-t", "--exclude-tools", "-xt", "--extension", "-e", "--skill", "--prompt-template", "--theme", "--use-theme", "--tui-mode",
      ],
    },
  },
};

/** How many words from `index` on are one of `names` with its values; 0 when it is none of them. */
function taken(argv: string[], index: number, names: OptionNames): number {
  const word = argv[index];
  const name = word.split("=", 1)[0];
  const isValue = (at: number) => argv[at] !== undefined && !argv[at].startsWith("-");
  if (names.flags?.includes(word)) return 1;
  const withValue = [...names.value ?? [], ...names.optional ?? [], ...names.many ?? []];
  if (!withValue.includes(name)) {
    // A short option with its value in the same word: -mgpt.
    return /^-[a-z][^-=]/i.test(word) && withValue.includes(word.slice(0, 2)) ? 1 : 0;
  }
  if (word.includes("=")) return 1;
  if (names.value?.includes(name)) return argv[index + 1] === undefined ? 1 : 2;
  if (names.optional?.includes(name)) return isValue(index + 1) ? 2 : 1;
  let end = index + 1;
  while (isValue(end)) end += 1;
  return end - index;
}

/** An agent's words (its executable first) without the session they name; its other options, and
 *  its prompt, stay as they are. */
export function withoutSessionOptions(agent: string, argv: string[]): string[] {
  const known = OPTIONS[agent];
  if (!known) return argv.slice();
  const kept: string[] = [];
  let index = 0;
  let inSubcommand = false;
  while (index < argv.length) {
    const session = taken(argv, index, known.session);
    if (session) { index += session; continue; }
    const setting = taken(argv, index, known.settings);
    if (setting) { kept.push(...argv.slice(index, index + setting)); index += setting; continue; }
    // `codex [options] resume [options] [<id>]`: the subcommand and its session go, its options stay.
    if (index > 0 && !inSubcommand && known.session.subcommands?.includes(argv[index])) inSubcommand = true;
    else if (!inSubcommand || argv[index].startsWith("-")) kept.push(argv[index]);
    index += 1;
  }
  return kept;
}

/** Only an agent's settings of its words (its executable first). */
function settingsOf(agent: string, argv: string[]): string[] {
  const known = OPTIONS[agent];
  const kept = argv.slice(0, 1);
  if (!known) return kept;
  for (let index = 1; index < argv.length;) {
    if (argv[index] === "--") break;
    const setting = taken(argv, index, known.settings);
    if (setting) kept.push(...argv.slice(index, index + setting));
    else if (index === 1 && known.settings.subcommands?.includes(argv[1])) kept.push(argv[1]);
    index += setting || taken(argv, index, known.session) || 1;
  }
  return kept;
}

/** A command's words from its agent on, that agent, and what stands before it (`env NAME=value`). */
function agentIn(command: string): { agent: string; before: string[]; argv: string[] } | undefined {
  const words = commandWords(command);
  const agents = new Set([...Object.keys(OPTIONS), "hermes"]);
  const at = words.findIndex((word) => agents.has(normalizeAgentName(path.basename(word)) ?? ""));
  return at < 0 ? undefined : { agent: normalizeAgentName(path.basename(words[at]))!, before: words.slice(0, at), argv: words.slice(at) };
}

/** The command a new agent takes over from the one that starts it: its agent and settings.
 *  Undefined when it names no agent known here. */
export function inheritedCommand(command: string): string | undefined {
  const found = agentIn(command);
  return found && shellCommand([...found.before, ...settingsOf(found.agent, found.argv)]);
}

/** A chosen command for an agent that starts a session of its own. */
export function newSessionCommand(command: string): string {
  const found = agentIn(command);
  if (!found) return command.trim();
  const argv = withoutSessionOptions(found.agent, found.argv);
  return argv.length === found.argv.length ? command.trim() : shellCommand([...found.before, ...argv]);
}
