// Starting a program's supervisor, and agent statuses and reports.

import { appControlArgv, appControlVersion } from "./self.js";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { agentSessionFile, agentsCLI, readAgentStateForPane } from "./agent-state.js";
import { changeTaskReport, writeStatusFile } from "./briefs.js";
import { fail } from "./output.js";
import { TMUX_LIMIT, localPaneRef, setPaneOption } from "./panes.js";

import { notifyApp, readJSON, taskPaths, writeFileAtomic } from "./program.js";
import { recordTaskSession, reopenByReport } from "./threads.js";
import { processIdentity } from "./watch.js";
import type { CodedError, CommandParams, PaneRecord, TaskReport } from "./types.js";

export function processAlive(pid: number) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as CodedError).code === "EPERM";
  }
}

/** What a supervisor says of itself every tick. */
export interface SupervisorBeat { pid?: number; version?: string; beatAt?: number }

// This CLI's code, so a supervisor started by an older one (the app updated while its workers
// stayed open) gives way to the current code.
export function cliVersion() {
  return appControlVersion();
}

// A supervisor writes this every tick: a stale one is stuck, a missing one is older code.
export function supervisorBeatFile(program: string) {
  return path.join(program, ".run", "supervisor.json");
}

/** Longer than a step of its tick takes on a computer that hardly answers: at a load of 800 five in a
 *  row were stopped as stuck, each in the middle of its first tick (2026-12-31). */
export const SUPERVISOR_STUCK_MS = 180_000;

/** Whether a process's command is the supervisor of `program`, whose folder may be written another
 *  way there (a link to it): each spelling's supervisor took the other's place, every ten seconds for
 *  a day (2026-12-25). */
export function supervises(command: string, program: string) {
  const named = / supervise --program (.+)$/.exec(command.trim())?.[1];
  if (!named) return false;
  const real = (folder: string) => { try { return fs.realpathSync(folder); } catch { return path.resolve(folder); } };
  return named === program || real(named) === real(program);
}

// The program's supervisor, when the pid in its file is one: a pid left behind by a supervisor that
// died (a restart, a logout) may by now belong to any other process.
export function runningSupervisor(program: string) {
  const pid = Number(readFileOr(path.join(program, ".run", "supervisor.pid"), "").trim());
  if (!pid || pid === process.pid) return undefined;
  const identity = processIdentity(pid);
  if (!identity || !supervises(identity.command, program)) return undefined;
  const beat = readJSON<SupervisorBeat>(supervisorBeatFile(program), {});
  return beat.pid === pid ? { pid, version: beat.version, beatAt: beat.beatAt || 0 } : { pid };
}

/** How many supervisors one program gets started within a minute, whoever asks. It needs one; more
 *  than a few means that something starts them in a circle. */
export const SUPERVISOR_STARTS = 8;
const SUPERVISOR_STARTS_WITHIN_MS = 60_000;

// Each start is written down before it is counted, so of many processes that ask at once no more
// than the limit go on.
function mayStartSupervisor(runDir: string) {
  const file = path.join(runDir, "supervisor-starts");
  const mine = `${Date.now()} ${process.pid}`;
  const recent = (text: string) => text.split("\n").filter(line => Date.now() - Number(line.split(" ")[0] || 0) < SUPERVISOR_STARTS_WITHIN_MS);
  const before = readFileOr(file, "");
  if (before && recent(before).length === 0) fs.rmSync(file, { force: true });
  fs.appendFileSync(file, `${mine}\n`);
  return recent(readFileOr(file, "")).length <= SUPERVISOR_STARTS;
}

export function ensureSupervisor(program: string) {
  const runDir = path.join(program, ".run");
  fs.mkdirSync(runDir, { recursive: true });
  const running = runningSupervisor(program);
  if (running) {
    const stuck = running.beatAt && Date.now() - running.beatAt > SUPERVISOR_STUCK_MS;
    if (!stuck && running.version === cliVersion()) return;
    // Older code ends at its next tick once the pid file names another supervisor; a stuck one
    // never gets there.
    if (stuck) {
      try {
        process.kill(running.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
  }
  const log = fs.openSync(path.join(runDir, "supervisor.log"), "a");
  if (!mayStartSupervisor(runDir)) {
    fs.writeSync(log, `${new Date().toISOString()} not started: ${SUPERVISOR_STARTS} were started within a minute\n`);
    fs.closeSync(log);
    return;
  }
  fs.rmSync(path.join(runDir, "supervisor.pid"), { force: true });
  const [command, ...commandArgs] = appControlArgv();
  const child = spawn(
    command,
    [...commandArgs, "supervise", "--program", program],
    // The program's supervisor, not the agent whose command started it.
    { detached: true, stdio: ["ignore", log, log], env: supervisorEnvironment() }
  );
  child.unref();
}

// A supervisor that died without ending by itself (it takes its pid file away when it does): the
// queue, the silences and the watches of its program wait on nobody. Started again by whoever sees
// it; one of another version that runs is left alone, so hosts of two versions do not take turns.
// True when it was started.
export function reviveSupervisor(program: string) {
  const pidFile = path.join(program, ".run", "supervisor.pid");
  if (!fs.existsSync(pidFile)) return false;
  const beat = readJSON<SupervisorBeat>(supervisorBeatFile(program), {});
  // A live one beats every two seconds; no process is looked up for it.
  if (Date.now() - (beat.beatAt || 0) < SUPERVISOR_STUCK_MS) return false;
  const running = runningSupervisor(program);
  if (running && !(running.beatAt && Date.now() - running.beatAt > SUPERVISOR_STUCK_MS)) return false;
  // One of several hosts does it: the beat says when somebody last did.
  writeFileAtomic(supervisorBeatFile(program), `${JSON.stringify({ ...beat, beatAt: Date.now() })}\n`);
  if (running) {
    try {
      process.kill(running.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  fs.rmSync(pidFile, { force: true });
  ensureSupervisor(program);
  return true;
}

export function supervisorEnvironment() {
  const env = { ...process.env };
  delete env.AGENTS_APP_AGENT_UUID;
  delete env.AGENTS_APP_TMUX_PANE_ID;
  return env;
}

export function readFileOr<Fallback extends string | undefined>(file: string, fallback: Fallback): string | Fallback {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return fallback;
  }
}

/** What an agent's harness says of it now. */
export interface AgentStatus { status?: string; responsePreview?: string; detail?: string; contextUsed?: number; agent?: string; sessionId?: string }

// Per pane: the agent's state (working, idle, ...) and the beginning of its latest reply.
export function agentStatuses(paneIDs: string[]): Map<string, AgentStatus> {
  const statuses = new Map<string, AgentStatus>();
  if (paneIDs.length === 0) return statuses;
  // The agents CLI finds tmux through $TMUX; AGENTS_APP_TMUX_SOCKET names another server.
  const socket = process.env.AGENTS_APP_TMUX_SOCKET;
  const result = spawnSync(
    agentsCLI(),
    ["runtime", "--json", ...paneIDs.flatMap(paneID => ["--pane", paneID])],
    { encoding: "utf8", ...TMUX_LIMIT, env: socket ? { ...process.env, TMUX: `${socket},0,0` } : process.env }
  );
  // The runtime binds a pane's state to the agent that runs there now. A status without a
  // stateSource is its guess for an agent that never reported (Copilot without its extension,
  // or with reports it could not verify, reads "idle" while it works): the screen decides then.
  let answered = false;
  if (result.status === 0) {
    try {
      for (const entry of JSON.parse(result.stdout)) {
        if (entry.session) {
          // The share of its context window the agent's last turn filled, where it is reported.
          const context = Number(entry.contextTokens) > 0 && Number(entry.contextMax) > 0
            ? Math.min(100, Math.round((Number(entry.contextTokens) / Number(entry.contextMax)) * 100))
            : undefined;
          statuses.set(entry.session, {
            status: entry.stateSource ? entry.status : undefined,
            responsePreview: entry.responsePreview,
            // What a permission or a question in the pane asks, where its agent or host says so.
            detail: typeof entry.detail === "string" ? entry.detail : undefined,
            contextUsed: context,
            // The agent and the session it runs now: a thread records every session (threads.ts).
            agent: typeof entry.agent === "string" ? entry.agent : undefined,
            sessionId: typeof entry.externalSessionId === "string" ? entry.externalSessionId : undefined,
          });
        }
      }
      answered = true;
    } catch {
      // Fall through to the state files.
    }
  }
  for (const paneID of paneIDs) {
    const known = statuses.get(paneID);
    if (known?.status && known.responsePreview) continue;
    // The newest state file of any agent in the pane: maybe one that ran there before. Only
    // without an answer from the runtime does its state count.
    const state = readAgentStateForPane(paneID);
    statuses.set(paneID, {
      status: answered ? known?.status : known?.status || state?.state,
      responsePreview: known?.responsePreview || state?.responsePreview,
      contextUsed: known?.contextUsed,
      detail: known?.detail,
      agent: known?.agent,
      sessionId: known?.sessionId,
    });
  }
  return statuses;
}

export function reportStateFromParams(params: CommandParams) {
  const chosen = ["done", "blocked"].filter(flag => params[flag]);
  if (params.ask) {
    if (!["coordinator", "user"].includes(params.ask)) {
      fail(64, "usage", "agents report --ask must be 'coordinator' or 'user'.");
    }
    chosen.push(params.ask === "coordinator" ? "ask-coordinator" : "ask-user");
  }
  if (chosen.length > 1) fail(64, "usage", "agents report takes one of --done, --blocked or --ask.");
  return chosen[0] || "progress";
}

// Writes the worker's own report: report.json and its rendering, STATUS.md and the pane options
// the app shows. `outputs` adds to the earlier ones; `details` replaces them when given.
export function writeOwnReport(record: PaneRecord, state: string, line: string, { outputs = [], details }: { outputs?: string[]; details?: string } = {}) {
  const files = taskPaths(record.program, record.task);
  // Where the worker's own transcript is, for a worker that takes the task over from it.
  const session = agentSessionFile(record.paneID, Date.now() - 6 * 60 * 60 * 1000);
  // A worker that lives shorter than a supervisor tick is still in its thread's session list.
  if (session) recordTaskSession(record.program, record.task, { agent: session.agent, session: session.sessionId, uuid: record.uuid });
  let previous: TaskReport = {};
  const rendered = changeTaskReport(files, (now = {}) => {
    previous = now;
    const updatedAt = new Date().toISOString();
    return {
      task: record.task,
      state,
      line,
      updatedAt,
      outputs: [...new Set([...(now.outputs || []), ...outputs])],
      details: details === undefined ? now.details : details,
      pane: record.paneID,
      session: session || now.session,
      history: [...(now.history || []), { at: updatedAt, state, line }].slice(-50),
    };
  });
  writeStatusFile(record.program);
  // A report never closes the user's question: workers report right after asking ("waiting for
  // your choice"), and that closed the question within seconds, so Needs you never listed it
  // (Peter's real use, 2026-12-05). It closes when the user answers or the thread is resolved.
  // A worker that reports is at work on its thread again, unless it only ends the turn it was resolved in.
  reopenByReport(record.program, record.task, state);
  const pane = localPaneRef(record.paneID);
  setPaneOption(pane, "@agents_report", line);
  setPaneOption(pane, "@agents_report_state", state);
  setPaneOption(pane, "@agents_report_at", String(Math.floor(Date.now() / 1000)));
  notifyApp(record.sessionName);
  return { files, previous, rendered };
}

/** Its supervisor started unless one runs, be it of another version (keepAgentsBesideApp). */
export function superviseBesideApp(program: string): void {
  const running = runningSupervisor(program);
  if (!running || (running.beatAt && Date.now() - running.beatAt > SUPERVISOR_STUCK_MS)) ensureSupervisor(program);
}
