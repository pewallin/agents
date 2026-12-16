// Restarts the agent of a pane in ACP mode (`agents acp-restart --pane %N`), for an agent that was
// started without its ACP view: before Agents Next had it, by hand in a shell, or outside the app.
// The agent leaves its TUI as it would on Ctrl-C, and starts again in the same pane on the same
// session, with its own options, under the wrapper that serves its ACP view: `codex-session` for
// Codex (the pane's app-server, shared live), `acp-session --tui` for the others (hand-off).
//
//   --check   says whether the pane can be restarted, and why not, without touching it.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { HOSTED_OPTION, agentPaneTitle } from "./acp-handoff.js";
import { acpHostMetadataPath, readAcpHostMetadata } from "./acp-host.js";
import { ACP_AGENTS } from "./acp-host-cli.js";
import { acpViewAgent } from "./agent-registry.js";
import { withApprovals } from "./app-control/approvals.js";
import { isCodexSharedAppServerClient } from "./codex-shared-app-server.js";
import { getSelfArgv, getStateDir } from "./paths.js";
import { transcriptPath } from "./replay-times.js";
import { respawnPane } from "./tmux-respawn.js";
import { windowsProcesses } from "./windows-processes.js";
import { cmdQuote, pwshQuote } from "./windows-spawn.js";

const WINDOWS = process.platform === "win32";
/** Windows: a space inside one word of a command line, so the words split at whitespace (a
 *  character for private use: a no-break space is whitespace to a regular expression). */
export const WORD_SPACE = "\ue000";
const plain = (word: string) => word.replace(/\ue000/g, " ");

/** A shell integration's pty wrapper (Kiro's "zsh (kiro-cli-term)", Amazon Q's and Fig's alike)
 *  names itself after the shell it wraps: it is no shell to type into. */
export function isPtyWrapper(args: string): boolean {
  return /^\S+ \([^)]+\)/.test(args.trim());
}

const SHELLS = new Set(["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "-zsh", "-bash", "-sh", "-fish", "pwsh", "powershell", "cmd"]);
const RUNTIMES = new Set(["node", "bun", "deno"]);
const BUSY = new Set(["working", "approval", "question", "compacting"]);

export interface PaneProcess {
  pid: number;
  ppid: number;
  args: string;
}

export interface AgentState {
  state?: string;
  externalSessionId?: string;
}

export type RestartPlan =
  | {
    ok: true;
    agent: string;
    stateAgent: string;
    /** None for an agent under acp-session that has not opened one yet: it starts afresh. */
    sessionId?: string;
    agentPid: number;
    /** The agent runs in the pane's shell: the restart is typed there, so the shell stays. */
    viaShell: boolean;
    command: string;
    /** The command as words, for a pane started again without a shell (Windows). */
    argv: string[];
    /** The shell the agent runs in (viaShell): what the restart is typed into. */
    shell?: string;
    /** agentPid is the pane's acp-session, which ends its TUI or view session itself. */
    wrapper?: boolean;
    /** Codex's TUI on its shared app-server daemon: its thread is the one its exit line names,
     *  and the daemon keeps it until a minute after the TUI leaves. Its command's words. */
    codexDaemon?: string[];
    /** What the pane says while the restart runs, when it may take a while. */
    line?: string;
  }
  | {
    ok: false;
    reason: string;
    agent?: string;
    /** The pane's view host may still come up (the agent starts in its view): worth waiting for. */
    waitForHost?: boolean;
  };

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** An agent's command line as it was run: a script run by node names its agent by the script. */
export function agentWords(args: string): { name: string; words: string[] } | undefined {
  const words = args.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return undefined;
  let start = 0;
  if (RUNTIMES.has(basename(words[0])) && words.length > 1) start = 1;
  const name = basename(plain(words[start])).toLowerCase();
  if (!acpViewAgent(name)) return undefined;
  // The executable as it ran (its path), not its name: the restarted pane may not find the name
  // on its PATH (a Kiro the app could not restart, 2026-11-06).
  return { name, words: [words[start], ...words.slice(start + 1)].map(plain) };
}

/** `codex … resume <session>`: the command's own options stay, a resume it had is replaced. */
export function codexResumeCommand(words: string[], sessionId: string): string {
  const kept: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "resume") {
      const next = words[index + 1];
      if (next && !next.startsWith("-")) index += 1;
      continue;
    }
    if (word === "--last") continue;
    kept.push(word);
  }
  return [...kept, "resume", sessionId].map(shellQuote).join(" ");
}

function descendants(processes: PaneProcess[], root: number): PaneProcess[] {
  const byParent = new Map<number, PaneProcess[]>();
  for (const process of processes) {
    const siblings = byParent.get(process.ppid) ?? [];
    siblings.push(process);
    byParent.set(process.ppid, siblings);
  }
  const found: PaneProcess[] = [];
  const self = processes.find((process) => process.pid === root);
  const queue = self ? [self] : [];
  while (queue.length > 0) {
    const next = queue.shift()!;
    found.push(next);
    queue.push(...(byParent.get(next.pid) ?? []));
  }
  return found;
}

/** What a restart of the pane's agent in ACP mode does, or why there is none. */
export function planAcpRestart(input: {
  paneId: string;
  panePid: number;
  processes: PaneProcess[];
  stateOf: (stateAgent: string) => AgentState | undefined;
  /** The session the agent's processes hold open (Kiro's lock files), for an agent that has one. */
  heldSession?: (registryId: string, pids: number[]) => string | undefined;
  /** The session that goes on from a kept one (Kiro 3's copy of a Kiro 2 session). */
  continuedSession?: (registryId: string, sessionId: string) => string;
  /** Whether a hand-off agent wrote a session it named (Copilot names one before its first
   *  prompt): one never written has nothing to resume. */
  sessionWritten?: (registryId: string, sessionId: string) => boolean;
  /** How to run this agents CLI, as shell words. */
  agentsCommand: string;
  /** How to run this agents CLI, as its words (agentsCommand unquoted). */
  agentsArgv?: string[];
  /** The process of the pane's view host while one runs. */
  hostProcessId?: number;
  /** The pane's title and what its terminal shows as the restart begins: the agent starts again
   *  with its conversation's title and in the permission mode its TUI shows (bd-3f39). */
  paneTitle?: string;
  screen?: string;
}): RestartPlan {
  const tree = descendants(input.processes, input.panePid);
  if (tree.some((process) => / codex-session( |$)/.test(process.args))) {
    return { ok: false, waitForHost: true, reason: "Codex already runs with its chat view: restart its view host, or quit Codex and start it again from Agents Next." };
  }
  // A hand-off agent under acp-session already (its host is gone, or runs an earlier agents
  // CLI): the wrapper starts again, on the session it has, in the terminal or in the view.
  const wrapper = tree.find((process) => / acp-session( |$)/.test(process.args));
  if (wrapper) return planWrapperRestart(input, tree, wrapper);
  // The shallowest agent process: the agent itself, not the processes it runs.
  const agentProcess = tree.find((process) => agentWords(process.args) !== undefined);
  if (!agentProcess) return { ok: false, reason: "This pane runs no agent with a chat view." };
  const { name, words } = agentWords(agentProcess.args)!;
  const view = acpViewAgent(name)!;
  const agent = { ...view, stateAgent: view.agent };
  const state = input.stateOf(agent.stateAgent);
  if (state?.state && BUSY.has(state.state)) {
    return { ok: false, agent: name, reason: "The agent is working – restart it with its chat view when it is done." };
  }
  // The session the running agent holds is the one to resume; a reported one may be from the
  // agent before it in the pane. A command that names its session says it too.
  const held = input.heldSession?.(agent.registryId, descendants(input.processes, agentProcess.pid).map((process) => process.pid));
  const kept = held ?? state?.externalSessionId?.trim() ?? resumeIdOf(words);
  const continued = kept && !agent.live ? input.continuedSession?.(agent.registryId, kept) ?? kept : kept;
  // Codex's TUI on the shared app-server daemon (no --no-daemon or --remote): the daemon runs its
  // hooks with the environment of the Codex that started it, so its reports reach no pane. Its
  // thread is the one it names as it leaves (`codex resume <id>`), read when it has left.
  const codexDaemon = agent.live && isCodexSharedAppServerClient(agentProcess) ? words : undefined;
  if (codexDaemon && !state && input.screen !== undefined && CODEX_WORKING.test(input.screen)) {
    return { ok: false, agent: name, reason: "The agent is working – restart it with its chat view when it is done." };
  }
  // An agent that reports to Agents Next but has named no session has not run a turn (Codex,
  // OpenCode and Pi name theirs with the first): there is nothing to keep, so it starts again as
  // its command says. One that reports nothing at all may have a conversation no one knows of.
  if (!continued && !state && !codexDaemon) {
    return { ok: false, agent: name, reason: "The agent reports nothing to Agents Next, so its conversation is not known. Quit it and start it again from Agents Next to get the view." };
  }
  // A session the agent named but never wrote (Copilot's before its first prompt) holds nothing:
  // the agent starts again as its command says, on a new one.
  const fresh = !continued || (!agent.live && input.sessionWritten?.(agent.registryId, continued) === false);
  const sessionId = fresh ? undefined : continued;
  // The mode the TUI shows, which its command may not say (Claude Code's TUI starts in auto
  // mode by itself; its ACP adapter does not).
  const mode = input.screen === undefined || agent.live ? undefined : ACP_AGENTS[agent.registryId]?.tuiMode?.(input.screen);
  const tuiCommand = mode ? withApprovals(words.map(shellQuote).join(" "), { agent: agent.registryId, mode }) : words.map(shellQuote).join(" ");
  const resumed = fresh
    ? tuiCommand
    : agent.live ? codexResumeCommand(words, continued!) : ACP_AGENTS[agent.registryId]?.resume?.(tuiCommand, continued!);
  if (!resumed) return { ok: false, agent: name, reason: `There is no way to resume a ${name} session.` };
  const restart = agent.live
    ? ["codex-session", "--command", resumed]
    : ["acp-session", "--agent", agent.registryId, ...titleOption(input.paneTitle), "--tui", resumed];
  // Behind a shell integration's pty wrapper the agent's shell is the wrapper's child, and keys
  // reach it through the wrapper. An agent the wrapper runs itself ends the wrapper with it.
  const shell = shellOf(input, agentProcess);
  return {
    ok: true, agent: name, stateAgent: agent.stateAgent, sessionId, agentPid: agentProcess.pid, viaShell: shell !== undefined,
    ...(shell ? { shell } : {}), ...commandOf(input, restart),
    ...(codexDaemon ? { codexDaemon, line: CODEX_DAEMON_LINE } : {}),
  };
}

/** Codex's TUI while a turn runs ("Working (12s • esc to interrupt)"). */
const CODEX_WORKING = /esc to interrupt/i;
const CODEX_DAEMON_LINE = "Moving the conversation from the terminal to the view";

/** The restart of a Codex that ran on the shared daemon, on `threadId` or on a new thread. */
export function codexDaemonCommand(
  words: string[],
  threadId: string | undefined,
  agents: { agentsCommand: string; agentsArgv?: string[] },
): { command: string; argv: string[] } {
  const resumed = threadId ? codexResumeCommand(words, threadId) : words.map(shellQuote).join(" ");
  return commandOf(agents, ["codex-session", "--command", resumed]);
}

const CODEX_EXIT_THREAD = /codex resume ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/** The threads Codex named as it left ("To reconnect, run: codex resume <id>"), oldest first. */
export function codexExitThreads(text: string): string[] {
  return [...text.matchAll(CODEX_EXIT_THREAD)].map((match) => match[1]);
}

/** Whether a Codex thread has run a turn: its rollout has a turn in it. A thread no turn ran in
 *  has nothing to resume (and `codex resume` refuses one never written). */
export function codexThreadHasTurns(threadId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const file = transcriptPath("codex", threadId, undefined, env);
  if (!file) return false;
  try {
    return /"type"\s*:\s*"turn_context"/.test(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

/** Whether a Codex app-server still has the thread: one holds its writer lock while it has it
 *  loaded, and removes the lock when it lets it go. A lock no process holds is a leftover. */
export function codexThreadHeld(threadId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (WINDOWS) return false;
  const lock = join(env.CODEX_HOME || join(env.HOME || homedir(), ".codex"), "thread-writer-locks", `${threadId}.lock`);
  if (!existsSync(lock)) return false;
  const holders = spawnSync("lsof", ["-t", lock], { encoding: "utf8", timeout: 5_000 });
  return (holders.stdout ?? "").trim().length > 0;
}

/** The words after `<name>` in a process's command line, up to the next of the wrapper's own
 *  options: `--tui <command>` comes as words, its quotes gone in ps. */
export function wrapperOption(args: string, name: string): string | undefined {
  const words = args.trim().split(/\s+/);
  const index = words.indexOf(name);
  if (index < 0) return undefined;
  const own = new Set(["--agent", "--title", "--tui", "--pane", "--cwd", "--first-tui", "--first-prompt-file", "--app-server"]);
  const end = words.findIndex((word, at) => at > index && own.has(word));
  const value = words.slice(index + 1, end < 0 ? undefined : end).map(plain).join(" ");
  return value || undefined;
}

function planWrapperRestart(
  input: Parameters<typeof planAcpRestart>[0],
  tree: PaneProcess[],
  wrapper: PaneProcess,
): RestartPlan {
  const registryId = wrapperOption(wrapper.args, "--agent") ?? "";
  const entry = ACP_AGENTS[registryId];
  const tuiCommand = wrapperOption(wrapper.args, "--tui");
  // Only a wrapper whose host runs (to bring it up to date): one still starting its host is
  // waited for, and one whose host could not start says why in its status.
  if (!entry?.resume || !tuiCommand || input.hostProcessId !== wrapper.pid) {
    return { ok: false, waitForHost: true, reason: "The agent already runs with its chat view, but the view's host is not running. Quit the agent and start it again from Agents Next." };
  }
  const tuiWords = tuiCommand.split(/\s+/);
  const name = agentWords(tuiCommand)?.name ?? entry.name;
  const state = input.stateOf(entry.stateAgent);
  if (state?.state && BUSY.has(state.state)) {
    return { ok: false, agent: name, reason: `${entry.name} is working – restart it when it is done.` };
  }
  const held = input.heldSession?.(registryId, descendants(input.processes, wrapper.pid).map((process) => process.pid));
  const kept = held ?? state?.externalSessionId?.trim() ?? resumeIdOf(tuiWords);
  const continued = kept ? input.continuedSession?.(registryId, kept) ?? kept : undefined;
  // The wrapper starts afresh on a session never written, as it would with none.
  const sessionId = continued && input.sessionWritten?.(registryId, continued) !== false ? continued : undefined;
  const resumed = sessionId ? entry.resume(tuiCommand, sessionId) : tuiCommand;
  const shell = shellOf(input, wrapper);
  return {
    ok: true, agent: name, stateAgent: entry.stateAgent, sessionId, agentPid: wrapper.pid, viaShell: shell !== undefined, wrapper: true,
    ...(shell ? { shell } : {}), ...commandOf(input, ["acp-session", "--agent", registryId, ...titleOption(input.paneTitle), "--tui", resumed]),
  };
}

/** `--title <title>` for the restarted wrapper: the conversation's title the pane shows, not what
 *  runs in an agent's place. */
function titleOption(paneTitle: string | undefined): string[] {
  const title = paneTitle === undefined ? undefined : agentPaneTitle(paneTitle);
  return title ? ["--title", title] : [];
}

/** The shell `process` runs in, when the restart can be typed there: its parent is the pane's
 *  shell, not a pty wrapper, and `process` is not the pane's own process. */
function shellOf(input: Parameters<typeof planAcpRestart>[0], process: PaneProcess): string | undefined {
  if (process.pid === input.panePid) return undefined;
  const parent = input.processes.find((candidate) => candidate.pid === process.ppid);
  if (!parent || isPtyWrapper(parent.args)) return undefined;
  const shell = basename(plain(parent.args.trim().split(/\s+/)[0] ?? "")).toLowerCase();
  return SHELLS.has(shell) ? shell : undefined;
}

/** The restart's command, as shell words and as words, after the agents CLI's own. */
function commandOf(input: { agentsCommand: string; agentsArgv?: string[] }, words: string[]): { command: string; argv: string[] } {
  return {
    command: [input.agentsCommand, ...words.map(shellQuote)].join(" "),
    argv: [...(input.agentsArgv ?? [input.agentsCommand]), ...words],
  };
}

/** The restart as typed into `shell`: PowerShell and cmd.exe quote their own way. */
export function typedCommand(plan: { command: string; argv: string[] }, shell: string | undefined): string {
  if (!WINDOWS) return plan.command;
  if (shell === "cmd") return plan.argv.map(cmdQuote).join(" ");
  return `& ${plan.argv.map(pwshQuote).join(" ")}`;
}

/** `--resume-id <id>` or `--resume <id>` in an agent's command. */
function resumeIdOf(words: string[]): string | undefined {
  for (let index = 0; index < words.length - 1; index += 1) {
    if ((words[index] === "--resume-id" || words[index] === "--resume") && !words[index + 1].startsWith("-")) return words[index + 1];
  }
  return undefined;
}

/** The session whose lock file (`{"pid": …}`) one of `pids` holds. */
export function sessionHeldBy(locks: Array<{ sessionId: string; path: string }>, pids: number[]): string | undefined {
  const wanted = new Set(pids);
  // A stale lock may name a pid that is now one of these: the newest lock wins.
  let found: { session: string; at: number } | undefined;
  for (const lock of locks) {
    try {
      const pid = (JSON.parse(readFileSync(lock.path, "utf8")) as { pid?: unknown }).pid;
      const at = statSync(lock.path).mtimeMs;
      if (typeof pid === "number" && wanted.has(pid) && (!found || at > found.at)) found = { session: lock.sessionId, at };
    } catch { /* not a lock */ }
  }
  return found?.session;
}

function tmux(args: string[]): string {
  return execFileSync("tmux", args, { encoding: "utf8", timeout: 5_000 });
}

function listProcesses(): PaneProcess[] {
  if (WINDOWS) {
    return windowsProcesses().map((entry) => ({
      pid: entry.pid,
      ppid: entry.ppid,
      args: (entry.argv ?? [entry.args]).map((word) => word.replace(/ /g, WORD_SPACE)).join(" "),
    }));
  }
  return execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })
    .split("\n")
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), args: match[3] }));
}

function readState(stateAgent: string, paneId: string): AgentState | undefined {
  try {
    return JSON.parse(readFileSync(join(getStateDir(), `${stateAgent}-${paneId}.json`), "utf8")) as AgentState;
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

/** Every process under `root` (not `root`), deepest last. */
export function descendantPids(processes: PaneProcess[], root: number): number[] {
  return descendants(processes, root).map((process) => process.pid).filter((pid) => pid !== root);
}

/** A process tree's processes still alive. */
function aliveOf(pids: number[]): number[] {
  return pids.filter(alive);
}

async function waitForAll(pids: number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (aliveOf(pids).length > 0) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

export async function runAcpRestart(args: string[], runtimeTempDir?: string): Promise<number> {
  const paneIndex = args.indexOf("--pane");
  const paneId = paneIndex >= 0 ? args[paneIndex + 1] : process.env.TMUX_PANE;
  const check = args.includes("--check");
  // Each step goes to the pane's ACP log (pane-N.log), also when no host ever starts there.
  const logPath = runtimeTempDir && paneId && /^%\d+$/.test(paneId)
    ? join(runtimeTempDir, "acp-session", `pane-${paneId.slice(1)}.log`)
    : undefined;
  const log = (message: string) => {
    if (!logPath || check) return;
    try {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, `${new Date().toISOString()} restart: ${message}\n`);
    } catch {}
  };
  const say = (value: unknown) => {
    if (!check) log(`result ${JSON.stringify(value)}`);
    process.stdout.write(`${JSON.stringify(value)}\n`);
  };
  if (!paneId || !/^%\d+$/.test(paneId)) {
    say({ ok: false, reason: "acp-restart needs --pane %N" });
    return 2;
  }
  let panePid: number;
  let cwd: string;
  let remainOnExit: string;
  let paneTitle: string | undefined;
  let screen: string | undefined;
  try {
    const [pid, path, title] = tmux(["display-message", "-p", "-t", paneId, "#{pane_pid}\t#{pane_current_path}\t#{pane_title}"]).replace(/\n$/, "").split("\t");
    panePid = Number(pid);
    cwd = path;
    paneTitle = title;
    try { screen = tmux(["capture-pane", "-p", "-t", paneId]); } catch { /* the TUI's mode stays unknown */ }
    remainOnExit = tmux(["show-options", "-p", "-v", "-t", paneId, "remain-on-exit"]).trim();
  } catch (error) {
    say({ ok: false, reason: `No such pane: ${error instanceof Error ? error.message : String(error)}` });
    return 1;
  }
  const self = getSelfArgv();
  const processes = listProcesses();
  const plan = planAcpRestart({
    paneId,
    panePid,
    processes,
    stateOf: (stateAgent) => readState(stateAgent, paneId),
    heldSession: (registryId, pids) => {
      const locks = ACP_AGENTS[registryId]?.sessionLocks?.();
      return locks ? sessionHeldBy(locks, pids) : undefined;
    },
    sessionWritten: (registryId, sessionId) => ACP_AGENTS[registryId]?.sessionWritten?.(sessionId) ?? true,
    continuedSession: (registryId, sessionId) => {
      const agent = ACP_AGENTS[registryId];
      return agent?.continuedSession ? agent.continuedSession(sessionId) : sessionId;
    },
    agentsCommand: self.map(shellQuote).join(" "),
    agentsArgv: self,
    paneTitle,
    screen,
    hostProcessId: ((host) => host && alive(host.processId) ? host.processId : undefined)(
      runtimeTempDir ? readAcpHostMetadata(acpHostMetadataPath(runtimeTempDir, paneId)) : undefined,
    ),
  });
  if (check || !plan.ok) {
    say(plan);
    return plan.ok ? 0 : 1;
  }

  log(`${plan.agent} ${plan.agentPid} in ${paneId} on ${plan.sessionId ? `session ${plan.sessionId}` : "a new session"}: ${plan.command}`);
  try {
    return await restartAgent(plan, paneId, cwd, remainOnExit, processes, log, say, { agentsCommand: self.map(shellQuote).join(" "), agentsArgv: self });
  } catch (error) {
    // Whatever stops the restart is said, in the pane's log and to the app: never a silent end.
    const reason = `The restart stopped: ${error instanceof Error ? error.message : String(error)}`;
    say({ ok: false, agent: plan.agent, reason });
    return 1;
  }
}

async function restartAgent(
  plan: Extract<RestartPlan, { ok: true }>,
  paneId: string,
  cwd: string,
  remainOnExit: string,
  processes: PaneProcess[],
  log: (message: string) => void,
  say: (value: unknown) => void,
  agents: { agentsCommand: string; agentsArgv?: string[] },
): Promise<number> {
  let restart = { command: plan.command, argv: plan.argv, sessionId: plan.sessionId };
  // What the pane showed before Codex left: an exit line in it is an earlier Codex's.
  const history = () => { try { return tmux(["capture-pane", "-p", "-J", "-S", "-200", "-t", paneId]); } catch { return ""; } };
  const exitLinesBefore = plan.codexDaemon ? codexExitThreads(history()).length : 0;
  // The agent and every process it runs (Kiro v3: kiro-cli, kiro-cli-chat, its TUI and the ACP
  // child that holds the session's lock): all of them end before the agent starts again.
  const tree = [plan.agentPid, ...descendantPids(processes, plan.agentPid)];
  // A pane whose start command is the agent closes when the agent ends: it stays for the respawn.
  if (!plan.viaShell) tmux(["set-option", "-p", "-t", paneId, "remain-on-exit", "on"]);
  try {
    if (plan.wrapper) {
      // acp-session ends its TUI or its view's session on SIGTERM; a key would reach the TUI, or
      // take a view's session back to the terminal.
      try { process.kill(plan.agentPid, "SIGTERM"); } catch { /* gone */ }
      log("sent SIGTERM to acp-session");
      if (!await waitForAll(tree, 10_000)) {
        log(`still running (${aliveOf(tree).join(" ")}); SIGKILL`);
        for (const pid of aliveOf(tree)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
        await waitForAll(tree, 2_000);
      }
      // The host's session is gone with it: lines for the agent go to its terminal again.
      try { tmux(["set-option", "-p", "-u", "-t", paneId, HOSTED_OPTION]); } catch { /* unset */ }
    } else {
    // The agent leaves as on Ctrl-C (twice: most TUIs ask once), then by its quit command, then
    // is told to, then made to.
    tmux(["send-keys", "-t", paneId, "C-c"]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    tmux(["send-keys", "-t", paneId, "C-c"]);
    log("sent Ctrl-C twice");
    // The quit command only while the agent itself still has the pane: a shell would run it.
    if (!await waitForAll(tree, 3_000) && alive(plan.agentPid)) {
      tmux(["send-keys", "-t", paneId, "-l", "/quit"]);
      tmux(["send-keys", "-t", paneId, "Enter"]);
      log("still running; sent /quit");
    }
    // Once the agent itself has quit, what it leaves running (Kiro's ACP child) is ended at once.
    if (!await waitForAll(tree, alive(plan.agentPid) ? 4_000 : 500)) {
      log(`still running (${aliveOf(tree).join(" ")}); SIGTERM`);
      for (const pid of aliveOf(tree)) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
      if (!await waitForAll(tree, 3_000)) {
        log(`still running (${aliveOf(tree).join(" ")}); SIGKILL`);
        for (const pid of aliveOf(tree)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
        await waitForAll(tree, 2_000);
      }
    }
    }
    log(aliveOf(tree).length === 0 ? "the agent ended" : `processes left running: ${aliveOf(tree).join(" ")}`);
    if (plan.codexDaemon) restart = await codexDaemonRestart(plan, plan.codexDaemon, codexExitThreads(history()).slice(exitLinesBefore).at(-1), agents, log);
    if (plan.viaShell) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      tmux(["send-keys", "-t", paneId, "-l", typedCommand(restart, plan.shell)]);
      tmux(["send-keys", "-t", paneId, "Enter"]);
    } else {
      // The pane starts again with the PATH and agents settings this CLI runs with (the app's), not
      // only the tmux server's, which may not find the agent or this CLI.
      const environment = Object.entries(process.env)
        .filter(([name, value]) => value !== undefined && (name === "PATH" || name.startsWith("AGENTS_")) && name !== "AGENTS_APP_TMUX_PANE_ID")
        .flatMap(([name, value]) => ["-e", `${name}=${value}`]);
      // Windows: the command as words after `--`, started without a shell around it.
      const command = WINDOWS ? ["--", ...restart.argv] : [restart.command];
      respawnPane(paneId, ["-k", "-t", paneId, "-c", cwd, ...environment, ...command], tmux);
      log("respawned the pane");
    }
  } finally {
    if (!plan.viaShell) {
      tmux(remainOnExit && remainOnExit !== "off"
        ? ["set-option", "-p", "-t", paneId, "remain-on-exit", remainOnExit]
        : ["set-option", "-p", "-u", "-t", paneId, "remain-on-exit"]);
    }
  }
  say({ ...plan, ...restart, restarted: true });
  return 0;
}

/** A Codex that left the shared daemon starts again on the thread it named as it left, once the
 *  daemon has let it go: a pane's own app-server cannot load a thread another one has ("This
 *  conversation is open in another app"). The daemon is asked to let go at once (by itself it does
 *  a minute after its last client left), and waited for while another client still has the thread.
 *  A thread no turn ran in is left behind: Codex starts on a new one at once. */
async function codexDaemonRestart(
  plan: Extract<RestartPlan, { ok: true }>,
  words: string[],
  exitThread: string | undefined,
  agents: { agentsCommand: string; agentsArgv?: string[] },
  log: (message: string) => void,
): Promise<{ command: string; argv: string[]; sessionId: string | undefined }> {
  const named = exitThread ?? plan.sessionId;
  const threadId = named && (codexThreadHasTurns(named) || (named === plan.sessionId && !exitThread)) ? named : undefined;
  log(exitThread ? `Codex left thread ${exitThread}${threadId ? "" : ", which no turn ran in: a new thread"}` : `Codex named no thread as it left${threadId ? `; the reported ${threadId}` : ": a new thread"}`);
  if (threadId) {
    const deadline = Date.now() + CODEX_RELEASE_WAIT_MS;
    let held = codexThreadHeld(threadId);
    if (held) {
      // Asked, the daemon lets an idle thread go at once; left alone, a minute after Codex left.
      const asked = await (await import("./codex-current-thread.js")).codexDaemonLetGo(threadId)
        .then((had) => had ? "asked Codex's shared server to let go" : "Codex's shared server does not have it")
        .catch((error: unknown) => `could not ask Codex's shared server to let go (${error instanceof Error ? error.message : String(error)})`);
      log(`${threadId}: ${asked}`);
    }
    while (held && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      held = codexThreadHeld(threadId);
    }
    log(held ? `Codex's shared server still has ${threadId}; Codex starts anyway and offers to retry` : `${threadId} is free`);
  }
  return { ...codexDaemonCommand(words, threadId, agents), sessionId: threadId };
}

/** Codex's shared daemon lets a thread go a minute after its last client leaves, if it is idle:
 *  the wait for one it was asked to let go and still has. */
const CODEX_RELEASE_WAIT_MS = 90_000;
