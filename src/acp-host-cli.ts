// The ACP web view of an agent pane, for any agent with an ACP adapter:
//   agents acp-session --agent <id> [--pane %N] [--cwd DIR] --app-server ws://…   live (Codex)
//   agents acp-session --agent <id> [--pane %N] [--cwd DIR] --tui '<command>'      hand-off
// runs the pane's host (src/acp-host.ts): a loopback server that serves the prebuilt web client
// and gives each client its own adapter process. Agents are keyed by their ACP registry ids; each
// entry says how to start its adapter and, for an agent that cannot share its session with its
// TUI, how the TUI resumes a session. With --tui the command runs the agent's TUI in the pane and
// hands the session to the view and back (src/acp-handoff.ts). `agents codex-session` starts the
// live host for Codex.
//
//   agents codex-acp     the Codex adapter, bundled into this CLI (an entry's command)
//   agents claude-acp    the Claude adapter, bundled likewise
//
// They run before the rest of the CLI loads: a session's host stays up for the pane's lifetime,
// and an adapter's stdout is its protocol channel, which nothing else may write to.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { acpHostMetadataPath, readAcpHostMetadata, startAcpHost } from "./acp-host.js";
import { runHandoffSession } from "./acp-handoff.js";
import { getResourceRoot, getSelfArgv, getStateDir, isCompiledBinary } from "./paths.js";
import { findWindowsExecutable } from "./windows-spawn.js";
import { reportState } from "./state.js";
import { paneSessionUsage, type StateUsage } from "./scanner-state-runtime.js";
import { kiroContinuedSession, kiroSessionLock, kiroSessionLocks, kiroSessionWritten, kiroSetting } from "./kiro-sessions.js";
import { claudeLaunchSettings, copilotLaunchSettings, claudeTuiMode, kiroLaunchSettings, opencodeLaunchSettings, type AcpLaunchSettings } from "./acp-launch-settings.js";
import { commandWords, shellCommand } from "./command-words.js";
import { endWithin } from "./pane-terminal.js";
import { paneCoordinatorProgram, paneCoordinatorReads, paneNotify, paneSessionLog, paneThread } from "./session-log-pane.js";

/** What the view's clients see, reported as the pane's agent state: the app's "needs you" dot
 *  lights while a permission waits in the view, as it does for one in the terminal. */
export function reportViewActivity(stateAgent: string, paneId: string) {
  return (state: "needs-you" | "working" | "idle", waitingOn?: string) => {
    try {
      // What a permission asks for is the state's detail while it waits (agents threads shows it),
      // and goes with it.
      reportState(stateAgent, paneId, state === "needs-you" ? "approval" : state, waitingOn && state === "needs-you" ? { detail: waitingOn } : { clearDetail: true });
    } catch {
      // The view works without the app's dot.
    }
  };
}

/** For an agent that reports no usage over ACP: a session's context and spend as the pane's header
 *  shows them, for the host to give its views. */
export function paneUsageReader(agent: AcpAgentEntry, paneId: string): ((sessionId: string) => StateUsage) | undefined {
  return agent.reportsUsage ? undefined : (sessionId) => paneSessionUsage(agent.stateAgent, paneId, sessionId);
}

export const ACP_SESSION_COMMAND = "acp-session";
export const CODEX_ACP_COMMAND = "codex-acp";
export const CLAUDE_ACP_COMMAND = "claude-acp";

export interface AcpSessionOptions {
  /** The agent's own server for the pane, for an adapter that attaches to one (Codex). */
  appServerUrl?: string;
  /** The pane's TUI command, for a hand-off agent: its executable is the one the adapter uses. */
  tuiCommand?: string;
  runtimeTempDir: string;
}

export interface AcpAgentEntry {
  /** ACP registry id. */
  id: string;
  name: string;
  /** The agent name its status hooks report under (state/<agent>-<pane>.json). */
  stateAgent: string;
  /** Whether it is tried on this Mac; an untested entry is there to be completed. */
  tested: boolean;
  /** How to start one adapter process; throws when the session lacks what the agent needs. */
  command(options: AcpSessionOptions): { command: string; args: string[]; env: NodeJS.ProcessEnv };
  /**
   * Hand-off agents: the TUI command that goes on with a session, from the pane's own command
   * (its options stay, a resume it carried is replaced). Absent for a live agent (Codex).
   */
  resume?(tuiCommand: string, sessionId: string): string;
  /** Hand-off agents: the session the TUI command picks: its id, "unknown" for one it picks
   *  without naming it (--continue), none for a new one. */
  pickedSession?(tuiCommand: string): string | "unknown" | undefined;
  /** Hand-off agents: the file the agent holds while a process has the session open. */
  sessionLock?(sessionId: string): string;
  /** Hand-off agents: every session lock there is, to tell which session a process holds. */
  sessionLocks?(): Array<{ sessionId: string; path: string }>;
  /** The agent's own logs, whose last lines go into the view's diagnostics. */
  logFiles?(): string[];
  /** Hand-off agents: the command that logs the agent in again in the pane's terminal (its
   *  login expired). Absent for one that logs in only inside its TUI (Pi's /login): the pane
   *  then offers the TUI. */
  login?(tuiCommand: string): string[];
  /** Hand-off agents: whether an adapter process started ahead of time (the host's warm spare)
   *  can open the host's own session. Its adapter must hold nothing of the agent's store until a
   *  session opens: then the view opens without waiting for the adapter to start. */
  spareCanHost?: boolean;
  /** Hand-off agents that name a session before writing it: whether it has been written. A
   *  session never written has nothing to load, so the view starts one of its own. */
  sessionWritten?(sessionId: string): boolean;
  /** Hand-off agents whose store moves a session on under another id: the session that goes on
   *  from `sessionId` in `cwd` (Kiro 3's copy of a Kiro 2 session). */
  continuedSession?(sessionId: string): string;
  /** Hand-off agents: what the TUI command sets on a session (mode or agent, model, effort,
   *  running tools without asking) that the adapter takes no option for; the host sets it on each
   *  session (acp-launch-settings.ts). */
  launchSettings?(tuiCommand: string): AcpLaunchSettings | undefined;
  /** Hand-off agents whose TUI shows its permission mode: the mode `screen` (the pane's
   *  terminal) shows, which the view's session takes over when the TUI hands it over. */
  tuiMode?(screen: string): string | undefined;
  /** Hand-off agents whose TUI can run tools without asking (Kiro's -a, OpenCode's --auto): the
   *  view may turn the host's allowing every tool call on and off. */
  offersAllowAll?: boolean;
  /** The adapter sends usage_update itself (context, and cost where the agent has one). */
  reportsUsage?: boolean;
  /** It takes its session up again in a new process with its context (checked per agent,
   *  docs/acp-view-client.md "Resting and resuming"): its pane opens from the session log and
   *  its agent rests when idle. */
  rests?: boolean;
}

/** How long an agent waits at its prompt before it rests: 30 minutes, or AGENTS_ACP_REST_IDLE_MS. */
export function restIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.AGENTS_ACP_REST_IDLE_MS);
  return Number.isFinite(value) && value >= 1_000 ? value : 30 * 60_000;
}


/** The command's words without the options that pick a session, then the agent's own. */
function resumeWith(
  tuiCommand: string,
  dropWithValue: string[],
  dropFlags: string[],
  add: (sessionId: string) => string[],
): (sessionId: string) => string {
  const words = commandWords(tuiCommand);
  const kept: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (dropFlags.includes(word)) continue;
    if (dropWithValue.includes(word)) {
      if (words[index + 1] && !words[index + 1].startsWith("-")) index += 1;
      continue;
    }
    if (dropWithValue.some((option) => word.startsWith(`${option}=`))) continue;
    kept.push(word);
  }
  return (sessionId) => shellCommand([...kept, ...add(sessionId)]);
}

/** A hand-off agent's options that pick a session: those with a session id, those without one,
 *  and how its TUI resumes one. */
function sessionOptions(
  withValue: string[],
  flags: string[],
  add: (sessionId: string) => string[],
): Pick<AcpAgentEntry, "resume" | "pickedSession"> {
  return {
    resume: (tuiCommand, sessionId) => resumeWith(tuiCommand, withValue, flags, add)(sessionId),
    pickedSession: (tuiCommand) => {
      const words = commandWords(tuiCommand);
      for (let index = 0; index < words.length; index += 1) {
        const word = words[index];
        // A fork is a new session from another: which one only the agent knows.
        if (word === "--fork" || word.startsWith("--fork=")) return "unknown";
        const inline = withValue.find((option) => word.startsWith(`${option}=`));
        if (inline) return word.slice(inline.length + 1) || "unknown";
        if (withValue.includes(word)) {
          const next = words[index + 1];
          return next && !next.startsWith("-") ? next : "unknown";
        }
        if (flags.includes(word)) return "unknown";
      }
      return undefined;
    },
  };
}

/** The executable of the pane's command when it is the agent's, else the agent's name on PATH. */
/** The TUI's options that shape a session, and whether each takes a value. */
const COPILOT_SESSION_OPTIONS: Record<string, boolean> = {
  "--model": true, "--effort": true, "--reasoning-effort": true,
  // --allow-all-tools, --allow-all and --yolo are no options of its process: a level they grant
  // there stays whatever a client chooses, so the host sets Allow All on the session instead
  // (copilotLaunchSettings), and Manual or Assisted chosen later applies.
  "--allow-all-paths": false,
  "--allow-tool": true, "--deny-tool": true, "--available-tools": true, "--excluded-tools": true,
  "--add-dir": true, "--sandbox": false, "--no-sandbox": false, "--experimental": false,
};

/**
 * `copilot --acp` with the options of the pane's TUI that shape its session (model, effort, tool
 * permissions, sandbox), so the session behaves in the view as it does in the terminal. Allowing
 * all is set on each session instead (copilotLaunchSettings).
 */
export function copilotAcpArgs(tuiCommand: string | undefined): string[] {
  const words = commandWords(tuiCommand).slice(1);
  const carried: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    const [name, inline] = word.split(/=(.*)/s, 2);
    if (!(name in COPILOT_SESSION_OPTIONS)) continue;
    if (!COPILOT_SESSION_OPTIONS[name] || inline !== undefined) {
      carried.push(word);
    } else if (index + 1 < words.length) {
      carried.push(word, words[++index]);
    }
  }
  return ["--acp", ...carried];
}

/**
 * `kiro-cli acp` with the engine the pane's TUI runs: a session is kept by the engine that made
 * it, and v2 (acp's default) answers "Session not found" for a v3 session, so the view started
 * a new one. The command's own engine option comes first, then the TUI's setting: `acp` has a
 * setting of its own (acp.agentEngine) and does not follow the TUI's. v3 asks the client for an
 * access token (`_kiro/auth/getAccessToken`) unless it uses the CLI's own login.
 */
export function kiroAcpArgs(tuiCommand: string | undefined, chatEngine: () => string | undefined = () => kiroSetting("chat.agentEngine"), acpEngine: () => string | undefined = () => kiroSetting("acp.agentEngine")): string[] {
  const words = commandWords(tuiCommand);
  // The effort the command names (Project Agent Settings): Kiro offers it over ACP as no session
  // setting, only as `acp --effort`, a V2 option that would keep a server on V2, so it goes only
  // to a server that is V2 anyway.
  const effortIndex = words.findIndex((word) => word === "--effort");
  const effort = words.find((word) => word.startsWith("--effort="))?.slice("--effort=".length) ?? (effortIndex >= 0 ? words[effortIndex + 1] : undefined);
  const withEffort = (args: string[], v2: boolean) => (effort && v2 ? [...args, "--effort", effort] : args);
  const engineIndex = words.findIndex((word) => word === "--agent-engine");
  const inline = words.find((word) => word.startsWith("--agent-engine="))?.slice("--agent-engine=".length);
  const engine = inline ?? (engineIndex >= 0 ? words[engineIndex + 1] : undefined)
    ?? (words.includes("--v3") ? "v3" : words.includes("--v2") ? "v2" : words.includes("--v1") ? "v1" : undefined)
    ?? chatEngine();
  if (!engine) return withEffort(["acp"], (acpEngine() ?? "v2") === "v2");
  return engine === "v3" ? ["acp", "--agent-engine", "v3", "--auth-method", "cli"] : withEffort(["acp", "--agent-engine", engine], engine === "v2");
}

function executableOf(tuiCommand: string | undefined, name: string): string {
  const first = commandWords(tuiCommand)[0];
  // On Windows a path may use backslashes, and the executable has its extension.
  return first && first.split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat)$/i, "") === name ? first : name;
}

function findOnPath(name: string): string | undefined {
  if (process.platform === "win32") return findWindowsExecutable(name);
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(directory, name);
    if (directory && existsSync(candidate)) return candidate;
  }
  return undefined;
}

function bundledAdapter(subcommand: string, env: NodeJS.ProcessEnv): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const self = getSelfArgv();
  return { command: self[0], args: [...self.slice(1), subcommand], env: { ...process.env, ...env, AGENTS_NO_AUTO_SETUP: "1" } };
}

/**
 * The agents a pane's ACP view can show. Adding one is an entry here: its adapter's command, the
 * environment it needs and how its TUI resumes a session. Codex shares its session live through
 * the pane's app-server; the others hand it over. Untested entries follow the agents' documented
 * commands and wait for an install to try them on.
 */
export const ACP_AGENTS: Record<string, AcpAgentEntry> = {
  "codex-acp": {
    id: "codex-acp",
    name: "Codex",
    stateAgent: "codex",
    reportsUsage: true,
    tested: true,
    // codex-acp runs `$CODEX_PATH app-server`: with CODEX_PATH this CLI, that is the app-server
    // proxy to the pane's own app-server, so the view shares the pane's thread with its TUI.
    command({ appServerUrl, runtimeTempDir }) {
      if (!appServerUrl || !/^ws:\/\/127\.0\.0\.1:\d+\/?$/.test(appServerUrl)) {
        throw new Error("codex-acp needs the pane's app-server: --app-server ws://127.0.0.1:<port>");
      }
      return bundledAdapter(CODEX_ACP_COMMAND, {
        CODEX_PATH: selfExecutable(runtimeTempDir),
        AGENTS_CODEX_APP_SERVER_URL: appServerUrl,
      });
    },
  },
  "claude-acp": {
    id: "claude-acp",
    name: "Claude",
    stateAgent: "claude",
    reportsUsage: true,
    tested: false,
    // Claude Code starts only when the adapter opens a session: a spare holds nothing.
    spareCanHost: true,
    rests: true,
    // The adapter drives the user's own Claude Code, so it has the same login and settings.
    command({ tuiCommand }) {
      const claude = executableOf(tuiCommand, "claude");
      const resolved = process.platform === "win32" ? findWindowsExecutable(claude) : claude.includes("/") ? claude : findOnPath(claude);
      if (!resolved) throw new Error("claude-acp needs Claude Code installed (`claude` on PATH)");
      // Claude Code offers its todo tools (TaskCreate, TaskUpdate) to current models only with
      // CLAUDE_CODE_ENABLE_TODO_TOOLS; the adapter sends them as the plan the view shows above
      // the field. A value the user set themselves stands.
      return bundledAdapter(CLAUDE_ACP_COMMAND, {
        CLAUDE_CODE_EXECUTABLE: resolved,
        CLAUDE_CODE_ENABLE_TODO_TOOLS: process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS ?? "1",
        // The adapter has Claude Code predict the next prompt after every turn: one more call that
        // reads the whole context, for a line no view here shows. It doubled what a quiet
        // coordinator turn cost (2026-12-22). The user's own terminal is not touched.
        CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION ?? "false",
      });
    },
    ...sessionOptions(["--resume", "-r", "--session-id"], ["--continue", "-c"], (id) => ["--resume", id]),
    launchSettings: claudeLaunchSettings,
    tuiMode: claudeTuiMode,
    login: (tuiCommand) => [executableOf(tuiCommand, "claude"), "auth", "login"],
    // Claude Code reports its session as it starts, and writes it with the first prompt:
    // ~/.claude/projects/<project>/<session>.jsonl.
    sessionWritten: (sessionId) => {
      const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
      try {
        return readdirSync(projects).some((project) => existsSync(join(projects, project, `${sessionId}.jsonl`)));
      } catch {
        return true;
      }
    },
  },
  opencode: {
    id: "opencode",
    name: "OpenCode",
    stateAgent: "opencode",
    reportsUsage: true,
    tested: true,
    rests: true,
    command: ({ tuiCommand }) => ({ command: executableOf(tuiCommand, "opencode"), args: ["acp"], env: { ...process.env } }),
    ...sessionOptions(["--session", "-s"], ["--continue", "-c", "--fork"], (id) => ["--session", id]),
    launchSettings: opencodeLaunchSettings,
    offersAllowAll: true,
    login: (tuiCommand) => [executableOf(tuiCommand, "opencode"), "auth", "login"],
  },
  "pi-acp": {
    id: "pi-acp",
    name: "Pi",
    stateAgent: "pi",
    tested: false,
    // pi-acp drives the `pi` on PATH. It is not bundled yet: an installed pi-acp, else npx.
    command: () => {
      const installed = findOnPath("pi-acp");
      return installed
        ? { command: installed, args: [], env: { ...process.env } }
        : { command: "npx", args: ["-y", "pi-acp@0.0.34"], env: { ...process.env } };
    },
    ...sessionOptions(["--session", "--session-id", "--fork"], ["--continue", "-c", "--resume", "-r"], (id) => ["--session", id]),
    // Pi names its session as it starts and writes it with the first turn:
    // ~/.pi/agent/sessions/<project>/<time>_<session>.jsonl.
    sessionWritten: (sessionId) => {
      const sessions = join(homedir(), ".pi", "agent", "sessions");
      try {
        return readdirSync(sessions).some((project) => {
          try { return readdirSync(join(sessions, project)).some((name) => name.endsWith(`_${sessionId}.jsonl`)); } catch { return false; }
        });
      } catch {
        return true;
      }
    },
  },
  "github-copilot-cli": {
    id: "github-copilot-cli",
    name: "Copilot",
    stateAgent: "copilot",
    tested: false,
    // Copilot 0.0.406 answers initialize without loadSession, so it cannot take a session over;
    // the view says so. Its changelog has ACP sessions resumed from 1.0.95.
    command: ({ tuiCommand }) => ({ command: executableOf(tuiCommand, "copilot"), args: copilotAcpArgs(tuiCommand), env: { ...process.env } }),
    ...sessionOptions(["--resume"], ["--continue"], (id) => ["--resume", id]),
    launchSettings: copilotLaunchSettings,
    login: (tuiCommand) => [executableOf(tuiCommand, "copilot"), "login"],
    // Copilot names a session as it opens and writes its events with the first prompt:
    // ~/.copilot/session-state/<session>/events.jsonl. `--resume` of one never written fails.
    sessionWritten: (sessionId) => {
      const root = join(homedir(), ".copilot", "session-state");
      if (!existsSync(root)) return true;
      return existsSync(join(root, sessionId, "events.jsonl"));
    },
  },
  kiro: {
    id: "kiro",
    name: "Kiro",
    stateAgent: "kiro",
    tested: false,
    // Kiro 3 (the v3 engine) checked; a v2 session copies itself on resume (kiroContinuedSession).
    rests: true,
    command: ({ tuiCommand }) => ({ command: executableOf(tuiCommand, "kiro-cli"), args: kiroAcpArgs(tuiCommand), env: { ...process.env } }),
    ...sessionOptions(["--resume-id"], ["--resume"], (id) => ["--resume-id", id]),
    launchSettings: (tuiCommand) => kiroLaunchSettings(tuiCommand),
    login: (tuiCommand) => [executableOf(tuiCommand, "kiro-cli"), "login"],
    offersAllowAll: true,
    // Kiro keeps a lock beside a session while a process has it open (its TUI or an ACP agent),
    // and logs to $TMPDIR/kiro-log/kiro-chat.log (kiro.dev/docs/cli/acp).
    sessionLock: (sessionId) => kiroSessionLock(sessionId),
    sessionLocks: () => kiroSessionLocks(),
    continuedSession: (sessionId) => kiroContinuedSession(sessionId),
    // Kiro opens a session as it starts and writes its messages with the first turn: one never
    // written is not resumed (`--resume-id` or session/load), the agent starts on a new one.
    sessionWritten: (sessionId) => kiroSessionWritten(sessionId),
    logFiles: () => [process.env.KIRO_CHAT_LOG_FILE || join(tmpdir(), "kiro-log", "kiro-chat.log")],
  },
};

export function acpViewRoot(): string {
  if (process.env.AGENTS_ACP_VIEW_ROOT) return process.env.AGENTS_ACP_VIEW_ROOT;
  const root = getResourceRoot();
  return isCompiledBinary() ? join(root, "acp-view") : join(root, "dist-web", "acp-view");
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/** This CLI as one executable. A CLI run by node needs a one-line wrapper for that. */
function selfExecutable(runtimeTempDir: string): string {
  const argv = getSelfArgv();
  if (argv.length === 1) return argv[0];
  const directory = join(runtimeTempDir, "acp-session");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const wrapper = join(directory, `agents-${process.pid}.sh`);
  const quoted = argv.map((part) => `'${part.replace(/'/g, `'\\''`)}'`).join(" ");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${quoted} "$@"\n`);
  chmodSync(wrapper, 0o700);
  return wrapper;
}

/** The pane option the app sets on an agent pane it opens in its ACP view (Settings > Agents >
 *  Open agents in): a hand-off agent then starts in the view, its TUI on the way back. */
export const OPEN_IN_OPTION = "@agents_open_in";

function opensInView(paneId: string): boolean {
  try {
    // -q and no stderr: an unset option is no message in the pane.
    return execFileSync("tmux", ["show-options", "-p", "-q", "-v", "-t", paneId, OPEN_IN_OPTION], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] }).trim() === "acp-view";
  } catch {
    return false;
  }
}

export async function runAcpSessionCommand(args: string[], runtimeTempDir: string): Promise<never> {
  const agentId = option(args, "--agent") ?? "";
  const agent = ACP_AGENTS[agentId];
  const paneId = option(args, "--pane") ?? process.env.TMUX_PANE ?? "";
  const tuiCommand = option(args, "--tui");
  if (!agent || !paneId) {
    console.error(`acp-session needs --pane (or a tmux pane) and --agent, one of: ${Object.keys(ACP_AGENTS).join(", ")}`);
    process.exit(2);
  }
  if (tuiCommand && !agent.resume) {
    console.error(`acp-session: ${agent.name} shares its session live; it takes no --tui`);
    process.exit(2);
  }
  if (!tuiCommand && agent.resume) {
    console.error(`acp-session: ${agent.name} hands its session over; give its TUI command with --tui`);
    process.exit(2);
  }
  const webRoot = acpViewRoot();
  const cwd = option(args, "--cwd") ?? process.cwd();
  const log = (message: string) => { if (!tuiCommand) console.error(`${new Date().toISOString()} ${message}`); };
  let agentCommand: ReturnType<AcpAgentEntry["command"]> | undefined;
  let problem: string | undefined;
  if (!existsSync(join(webRoot, "index.html"))) problem = `no ACP web view at ${webRoot}`;
  try {
    agentCommand = agent.command({ appServerUrl: option(args, "--app-server"), tuiCommand, runtimeTempDir });
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }

  if (tuiCommand) {
    // The TUI runs whatever happens to the view: a host that cannot start only costs the view.
    const host = problem || !agentCommand ? undefined : { webRoot, agentCommand, launchSettings: agent.launchSettings?.(tuiCommand) };
    // A spawned worker's brief, given apart from its TUI command so the view can send it.
    const promptFile = option(args, "--first-prompt-file");
    let firstPrompt: string | undefined;
    if (promptFile) {
      try {
        firstPrompt = readFileSync(promptFile, "utf8");
        rmSync(promptFile, { force: true });
      } catch (error) {
        console.error(`acp-session: the brief at ${promptFile} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return await runHandoffSession({
      agent,
      paneId,
      cwd,
      tuiCommand,
      runtimeTempDir,
      host,
      problem,
      startInView: host !== undefined && opensInView(paneId),
      firstPrompt,
      firstTuiCommand: option(args, "--first-tui"),
      title: option(args, "--title"),
    });
  }

  if (problem || !agentCommand) {
    console.error(`acp-session: ${problem}`);
    process.exit(problem?.startsWith("no ACP web view") ? 1 : 2);
  }
  const appServerUrl = option(args, "--app-server");
  const hostOptions: Parameters<typeof startAcpHost>[0] = {
    currentSession: agent.id === "codex-acp" && appServerUrl
      ? async () => (await import("./codex-current-thread.js")).codexCurrentThread(appServerUrl)
      : undefined,
    agentLogFiles: agent.logFiles?.(),
    agentStateFile: join(getStateDir(), `${agent.stateAgent}-${paneId}.json`),
    historyAgent: agent.stateAgent,
    sessionLog: { harness: agent.stateAgent, ...paneSessionLog(paneId) },
        coordinatorProgram: paneCoordinatorProgram(paneId),
        coordinatorReads: paneCoordinatorReads(paneId),
        onNotify: paneNotify(paneId),
        ownThread: paneThread(paneId),
        // Loaded here: its app-control modules, imported with this one, would wait on the CLI entry.
        recordSettings: (await import("./pane-record-settings.js")).paneRecordSettings(paneId, agent.stateAgent),
    sessionUsage: paneUsageReader(agent, paneId),
    paneId,
    agent: { id: agent.id, name: agent.name },
    runtimeTempDir,
    webRoot,
    cwd,
    agentCommand,
    warmSpare: true,
    onActivity: reportViewActivity(agent.stateAgent, paneId),
    log,
  };
  // A host of this pane that crashed left its metadata: this one takes its address and token,
  // so a view still open on it reconnects (its supervisor restarts the host, acp-host-supervisor).
  const left = readAcpHostMetadata(acpHostMetadataPath(runtimeTempDir, paneId));
  const reuse = left && left.agent === agent.id && !processAlive(left.processId)
    ? { port: Number(new URL(left.url).port), token: left.token }
    : undefined;
  let host;
  try {
    host = await startAcpHost({ ...hostOptions, reuse });
  } catch (error) {
    if (!reuse) throw error;
    log(`the address of the host before (${left!.url}) is taken: ${error instanceof Error ? error.message : String(error)}`);
    host = await startAcpHost(hostOptions);
  }
  console.error(`acp-session ${agent.id} for ${paneId}: ${host.url} (metadata ${acpHostMetadataPath(runtimeTempDir, paneId)})`);
  const stop = async () => {
    endWithin(0);
    await host.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("SIGHUP", stop);
  return await new Promise<never>(() => {});
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** codex-acp, bundled into this CLI: its module starts the adapter on stdio when loaded. */
export async function runCodexAcpAgent(): Promise<never> {
  // codex-acp reads process.argv[2] for its own subcommands (login, cli); it gets none.
  process.argv = [process.argv[0], process.argv[1]];
  await import("@agentclientprotocol/codex-acp/dist/index.js");
  return await new Promise<never>(() => {});
}

/** claude-agent-acp, installed on first use (claude-acp-adapter.ts); CLAUDE_CODE_EXECUTABLE names
 *  the Claude Code it drives. */
export async function runClaudeAcpAgent(): Promise<never> {
  process.argv = [process.argv[0], process.argv[1]];
  const { loadClaudeAcpAdapter } = await import("./claude-acp-adapter.js");
  try {
    await loadClaudeAcpAdapter();
  } catch (error) {
    process.stderr.write(`agents claude-acp: ${(error as Error).message}\n`);
    process.exit(1);
  }
  return await new Promise<never>(() => {});
}

/**
 * `agents acp-prompt --pane %N [--steer]` with the text on stdin: a line for the pane's agent when
 * the pane's host holds its session (a hand-off agent that started in its ACP view): the host
 * prompts the agent with it, as typing it into the TUI would. With --steer it goes into the
 * running turn where the agent can take that (state steered, or offered in its steer inbox), else
 * it is the agent's next prompt (state queued). Prints one JSON line; exit 0 when the host took
 * it, 3 when the host holds no session (type it into the pane instead).
 */
export async function runAcpPrompt(args: string[], runtimeTempDir: string): Promise<number> {
  const paneId = option(args, "--pane") ?? process.env.TMUX_PANE ?? "";
  const say = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
  if (!/^%\d+$/.test(paneId)) {
    say({ ok: false, reason: "acp-prompt needs --pane %N" });
    return 2;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  const { readAcpHostMetadata } = await import("./acp-host.js");
  const host = readAcpHostMetadata(acpHostMetadataPath(runtimeTempDir, paneId));
  if (!host) {
    say({ ok: false, hosted: false, reason: `pane ${paneId} has no ACP host` });
    return 3;
  }
  try {
    const response = await fetch(`${host.url}/api/prompt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text, steer: args.includes("--steer") }),
      signal: AbortSignal.timeout(40_000),
    });
    const body = await response.json().catch(() => ({})) as { message?: string; sessionId?: string; state?: string; promptId?: string };
    if (response.status === 202 || response.status === 200) {
      say({ ok: true, hosted: true, sessionId: body.sessionId, state: body.state ?? "prompted", ...(body.promptId ? { promptId: body.promptId } : {}) });
      return 0;
    }
    say({ ok: false, hosted: response.status !== 409 ? undefined : false, reason: body.message ?? `the host answered ${response.status}` });
    return response.status === 409 ? 3 : 1;
  } catch (error) {
    say({ ok: false, reason: `the host did not answer: ${error instanceof Error ? error.message : String(error)}` });
    return 1;
  }
}
