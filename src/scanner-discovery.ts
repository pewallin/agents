import { existsSync } from "fs";
import { basename, join } from "path";
import { getRuntimeTempDir } from "./paths.js";
import { exec, execFileCapture, gitBranch } from "./shell.js";
import { windowsProcesses } from "./windows-processes.js";

// macOS `comm` is a truncated path (and can contain spaces). `ucomm` is the
// executable name; keep full args separately for Node wrappers and session IDs.
const PROCESS_TREE_PS_COMMAND = "ps -eo pid=,ppid=,etime=,ucomm=,tty=,%cpu=,rss=,args= 2>/dev/null";

export interface ProcEntry {
  pid: number;
  ppid: number;
  comm: string;
  tty: string;
  cpuPercent: number;
  memoryMB: number;
  args: string;
  /** Windows: the command line's words, a quoted one with its spaces (args joins them). */
  argv?: string[];
  /** When the process started, in epoch seconds (from ps's elapsed time, to the second). */
  startedAt?: number;
}

export interface AgentLeafProcess {
  agentName: string;
  process: ProcEntry | null;
}

interface AgentProcessMatch extends AgentLeafProcess {
  depth: number;
}

const AGENT_PROC_NAMES = ["claude", "copilot", "opencode", "codex", "cursor", "pi", "kiro", "kiro-cli", "kiro-cli-chat", "hermes"] as const;
const AGENT_PROCS = new RegExp(`^(${AGENT_PROC_NAMES.join("|")})$`, "i");
const WRAPPER_PROCS = new Set(["node", "bun", "bunx", "deno", "tsx", "ts-node", "env", "npm", "npx", "pnpm", "yarn"]);
const CODEX_SESSION_PATH_RE = /\/sessions\/.*\/rollout-[^/]*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const AGENT_PROC_ALIASES: Record<string, string> = {
  "kiro": "kiro",
  "kiro-cli": "kiro",
  "kiro-cli-chat": "kiro",
};

export function extractOpenCodexSessionIds(
  output: string,
  isIgnoredSession: (sessionId: string) => boolean = () => false,
): Map<number, string> {
  const candidatesByPid = new Map<number, Set<string>>();
  let currentPid: number | undefined;

  for (const line of output.split("\n")) {
    if (line.startsWith("p")) {
      const pid = Number(line.slice(1));
      currentPid = Number.isInteger(pid) && pid > 0 ? pid : undefined;
      continue;
    }
    if (!currentPid || !line.startsWith("n")) continue;
    const sessionId = line.slice(1).match(CODEX_SESSION_PATH_RE)?.[1];
    if (!sessionId || isIgnoredSession(sessionId)) continue;
    const candidates = candidatesByPid.get(currentPid) ?? new Set<string>();
    candidates.add(sessionId);
    candidatesByPid.set(currentPid, candidates);
  }

  const sessionsByPid = new Map<number, string>();
  for (const [pid, candidates] of candidatesByPid) {
    if (candidates.size === 1) sessionsByPid.set(pid, [...candidates][0]);
  }
  return sessionsByPid;
}

function normalizedProcessIds(processIds: number[]): number[] {
  return [...new Set(processIds.filter((pid) => Number.isInteger(pid) && pid > 0))];
}

function isInternalCodexSession(sessionId: string): boolean {
  return existsSync(join(getRuntimeTempDir(), `codex-internal-${sessionId}`));
}

export function findOpenCodexSessionIds(processIds: number[]): Map<number, string> {
  const pids = normalizedProcessIds(processIds);
  // No lsof on Windows: a Codex pane's session comes from its hooks alone.
  if (pids.length === 0 || process.platform === "win32") return new Map();
  const result = execFileCapture("lsof", ["-a", "-p", pids.join(","), "-Fn"]);
  return extractOpenCodexSessionIds(result.stdout, isInternalCodexSession);
}

function normalizeProcessToken(token: string): string {
  if (!token) return "";
  const trimmed = token.trim().replace(/^['"]+|['"]+$/g, "");
  if (!trimmed) return "";
  return basename(trimmed).replace(/^-/, "");
}

// Windows' shells start with a long script on their command line (psmux's pwsh names
// `Function:claude` in it): such a shell is no agent, whatever its arguments say.
const WINDOWS_SHELL_PROCS = new Set(["pwsh", "powershell", "cmd"]);

export function detectAgentProcess(comm: string, args: string): string | null {
  if (WINDOWS_SHELL_PROCS.has(normalizeProcessToken(comm).toLowerCase().replace(/\.exe$/, ""))) return null;
  const rawTokens = [comm, ...args.trim().split(/\s+/)].filter(Boolean);
  const candidates: string[] = [];

  for (let i = 0; i < rawTokens.length; i++) {
    const current = normalizeProcessToken(rawTokens[i]);
    if (!current) continue;
    candidates.push(current);
    if (WRAPPER_PROCS.has(current.toLowerCase()) && rawTokens[i + 1]) {
      const wrapped = normalizeProcessToken(rawTokens[i + 1]);
      if (wrapped) candidates.push(wrapped);
    }
  }

  for (const candidate of candidates) {
    if (!AGENT_PROCS.test(candidate)) continue;
    const normalized = candidate.toLowerCase();
    return AGENT_PROC_ALIASES[normalized] || normalized;
  }
  return null;
}

export interface ProcessTree {
  byPid: Map<number, ProcEntry>;
  children: Map<number, number[]>;
  byTty: Map<string, ProcEntry[]>;
}

function preferredAgentProcess(a: AgentProcessMatch | null, b: AgentProcessMatch | null): AgentProcessMatch | null {
  if (!a) return b;
  if (!b) return a;
  const aIsDirect = a.process ? detectAgentProcess(a.process.comm, "") === a.agentName : false;
  const bIsDirect = b.process ? detectAgentProcess(b.process.comm, "") === b.agentName : false;
  if (aIsDirect !== bIsDirect) return aIsDirect ? a : b;
  if (a.depth !== b.depth) return a.depth > b.depth ? a : b;
  const aMemory = a.process?.memoryMB ?? -1;
  const bMemory = b.process?.memoryMB ?? -1;
  if (aMemory !== bMemory) return aMemory > bMemory ? a : b;
  const aCpu = a.process?.cpuPercent ?? -1;
  const bCpu = b.process?.cpuPercent ?? -1;
  if (aCpu !== bCpu) return aCpu > bCpu ? a : b;
  return a;
}

/** Whether `child` is the same agent's next program: named as that agent, by another name than its parent. */
function isNextProgramOf(parent: ProcEntry, agentName: string, child: ProcEntry | undefined): boolean {
  return child !== undefined && child.comm !== parent.comm && detectAgentProcess(child.comm, "") === agentName;
}

function findBestAgentProcessInTree(
  pid: number,
  tree: ProcessTree,
  depth = 0,
  excludedProcessIDs: ReadonlySet<number> = new Set(),
): AgentProcessMatch | null {
  const entry = tree.byPid.get(pid);
  const agentName = entry && !excludedProcessIDs.has(pid)
    ? detectAgentProcess(entry.comm, entry.args)
    : null;
  let best: AgentProcessMatch | null = agentName ? { agentName, process: entry ?? null, depth } : null;
  // What an agent's own process starts is its tools, not the pane's agent: a `codex exec` or a
  // `claude -p` it runs, or a copy of itself for the moment between fork and exec. Taken for the
  // agent, such a process made the pane read as another agent, or as one that began just now and
  // had reported nothing, while its agent worked (2026-12-24). Only an agent made of a chain of
  // programs (`kiro-cli` starts `kiro-cli-chat`) is looked for further down.
  const own = entry && agentName && detectAgentProcess(entry.comm, "") === agentName ? entry : undefined;

  for (const child of tree.children.get(pid) || []) {
    if (own && !isNextProgramOf(own, agentName!, tree.byPid.get(child))) continue;
    best = preferredAgentProcess(
      best,
      findBestAgentProcessInTree(child, tree, depth + 1, excludedProcessIDs),
    );
  }

  return best;
}

/** ps's elapsed time, [[dd-]hh:]mm:ss, in seconds. */
export function elapsedSeconds(etime: string): number | undefined {
  const match = etime.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!match) return undefined;
  const [, days, hours, minutes, seconds] = match;
  return (Number(days || 0) * 24 + Number(hours || 0)) * 3600 + Number(minutes) * 60 + Number(seconds);
}

function parseProcessTree(raw: string, now: number = Math.floor(Date.now() / 1000)): ProcessTree {
  const byPid = new Map<number, ProcEntry>();
  const children = new Map<number, number[]>();
  const byTty = new Map<string, ProcEntry[]>();

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // A ucomm may hold spaces (Kiro's terminal proxy is "zsh (kiro-cli-term)"): it takes the
    // fewest words that leave a tty, %cpu and rss behind it.
    // The elapsed time ([[dd-]hh:]mm:ss) follows the ppid.
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(?:((?:\d+-)?(?:\d+:)?\d+:\d+)\s+)?(.+?)\s+(\S+)\s+([-\d.,]+)\s+(\d+)(?:\s+(.*))?$/);
    if (!match) continue;

    const rssKB = parseInt(match[7], 10) || 0;
    const elapsed = match[3] ? elapsedSeconds(match[3]) : undefined;
    const entry: ProcEntry = {
      pid: parseInt(match[1], 10),
      ppid: parseInt(match[2], 10),
      comm: match[4].replace(/.*\//, ""),
      tty: match[5],
      cpuPercent: parseFloat(match[6].replace(",", ".")) || 0,
      memoryMB: Math.round(rssKB / 1024),
      args: match[8] || "",
      ...(elapsed !== undefined ? { startedAt: now - elapsed } : {}),
    };

    addToTree({ byPid, children, byTty }, entry);
  }

  return { byPid, children, byTty };
}

function addToTree(tree: ProcessTree, entry: ProcEntry): void {
  tree.byPid.set(entry.pid, entry);
  const siblings = tree.children.get(entry.ppid);
  if (siblings) siblings.push(entry.pid);
  else tree.children.set(entry.ppid, [entry.pid]);
  if (entry.tty !== "??" && entry.tty !== "?") {
    const list = tree.byTty.get(entry.tty);
    if (list) list.push(entry);
    else tree.byTty.set(entry.tty, [entry]);
  }
}

export function buildProcessTree(): ProcessTree {
  // Windows has no ps: the processes come from the Win32 API (windows-processes.ts).
  if (process.platform === "win32") {
    const tree: ProcessTree = { byPid: new Map(), children: new Map(), byTty: new Map() };
    for (const entry of windowsProcesses()) addToTree(tree, entry);
    return tree;
  }
  return parseProcessTree(exec(PROCESS_TREE_PS_COMMAND));
}

export function findAgentLeafInTree(
  pid: number,
  tree: ProcessTree,
  excludedProcessIDs: ReadonlySet<number> = new Set(),
): AgentLeafProcess | null {
  const best = findBestAgentProcessInTree(pid, tree, 0, excludedProcessIDs);
  return best ? { agentName: best.agentName, process: best.process } : null;
}

const SHELL_PROCS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "tcsh", "csh"]);

// A shell counts by its executable only: its arguments may name an agent it runs a hook for
// (Copilot's and Pi's extensions start `bash -c '… agents_hook_run "$@"' … copilot report`), or
// one it was asked to start.
function reporterOwnedAgentName(entry: ProcEntry): string | null {
  if (/\bagents(?:\.js)?\s+resurrect\s+agent\b/.test(entry.args)) return null;
  // The reporter itself, `agents report …` or `agents hook <agent> …` as the agents' hooks run
  // it: its arguments name the agent it reports for.
  if (/\b(?:agents|cli\.js)\s+(?:report|hook)\b/.test(entry.args)) return null;
  if (SHELL_PROCS.has(normalizeProcessToken(entry.comm))) return null;
  return detectAgentProcess(entry.comm, entry.args);
}

function findPrimaryReporterOwnedAgentInTree(pid: number, tree: ProcessTree): AgentLeafProcess | null {
  const queue = [pid];
  const visited = new Set<number>();
  for (let index = 0; index < queue.length; index += 1) {
    const currentPid = queue[index];
    if (visited.has(currentPid)) continue;
    visited.add(currentPid);
    const entry = tree.byPid.get(currentPid);
    if (entry) {
      const agent = reporterOwnedAgentName(entry);
      if (agent) return { agentName: agent, process: entry };
    }
    queue.push(...(tree.children.get(currentPid) || []));
  }
  return null;
}

function findNearestReporterOwnedAgentAncestor(pid: number, tree: ProcessTree): AgentLeafProcess | null {
  const visited = new Set<number>();
  let current = tree.byPid.get(pid);
  while (current && !visited.has(current.pid)) {
    visited.add(current.pid);
    const agent = reporterOwnedAgentName(current);
    if (agent) return { agentName: agent, process: current };
    current = tree.byPid.get(current.ppid);
  }
  return null;
}

export function findPrimaryAgentForReporterInTree(
  paneRootPid: number,
  reporterPid: number,
  tree: ProcessTree,
): AgentLeafProcess | null {
  const primary = findPrimaryReporterOwnedAgentInTree(paneRootPid, tree);
  const reporterAgent = findNearestReporterOwnedAgentAncestor(reporterPid, tree);
  if (!primary?.process || !reporterAgent?.process) return null;
  if (primary.process.pid === reporterAgent.process.pid) return primary;
  // One agent can be a chain of processes (Kiro: `kiro-cli` starts `kiro-cli-chat`, which runs
  // the hooks). The reporter's agent counts when only processes of the same agent lead up to the
  // primary one; an agent the primary started through a shell (a nested `codex exec`) does not.
  if (reporterAgent.agentName !== primary.agentName) return null;
  const visited = new Set<number>();
  for (let current = tree.byPid.get(reporterAgent.process.ppid); current && !visited.has(current.pid); current = tree.byPid.get(current.ppid)) {
    visited.add(current.pid);
    if (current.pid === primary.process.pid) return reporterAgent;
    // By executable only: a shell's arguments may name an agent it was asked to run.
    const kiroTui = primary.agentName === "kiro"
      && current.comm === "bun"
      && /\/kiro-cli\/bun\s+.*\/kiro-cli\/tui\.js(?:\s|$)/.test(current.args);
    if (!kiroTui && detectAgentProcess(current.comm, "") !== primary.agentName) return null;
  }
  return null;
}

export function findLeafInTree(pid: number, tree: ProcessTree): string {
  return findAgentLeafInTree(pid, tree)?.agentName || "";
}

export function findAgentOnTtyProcessInTree(
  tty: string,
  tree: ProcessTree,
  excludedProcessIDs: ReadonlySet<number> = new Set(),
): AgentLeafProcess | null {
  const ttyShort = tty.replace(/^\/dev\//, "");
  const procs = tree.byTty.get(ttyShort);
  if (!procs) return null;
  let best: AgentProcessMatch | null = null;
  for (const p of procs) {
    if (excludedProcessIDs.has(p.pid)) continue;
    const agent = detectAgentProcess(p.comm, p.args);
    if (!agent) continue;
    let depth = 0;
    for (let parent = tree.byPid.get(p.ppid); parent && parent.tty === p.tty; parent = tree.byPid.get(parent.ppid)) {
      depth += 1;
    }
    best = preferredAgentProcess(best, { agentName: agent, process: p, depth });
  }
  return best ? { agentName: best.agentName, process: best.process } : null;
}

export function findAgentOnTtyInTree(tty: string, tree: ProcessTree): string | null {
  return findAgentOnTtyProcessInTree(tty, tree)?.agentName || null;
}

export function buildBranchCache(uniqueCwds: Set<string>): Map<string, string | undefined> {
  const branchCache = new Map<string, string | undefined>();
  for (const dir of uniqueCwds) branchCache.set(dir, gitBranch(dir));
  return branchCache;
}

export function findLeafProcessSync(pid: string): string {
  let leaf = pid;
  for (;;) {
    const child = exec(`pgrep -P ${leaf} 2>/dev/null | head -1`);
    if (!child) break;
    const agent = detectAgentProcess("", exec(`ps -p ${child} -o args= 2>/dev/null`));
    if (agent) return agent;
    leaf = child;
  }
  return detectAgentProcess("", exec(`ps -p ${leaf} -o args= 2>/dev/null`)) || "";
}
