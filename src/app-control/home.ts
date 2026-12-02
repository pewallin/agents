// @ts-nocheck
// The agents' home (threads rework, step 2, M4): one tmux session per project, "<project> · agents",
// that only the CLI writes to and the app never lists (@agents_hidden 1). Each running subagent of
// the coordinator or a thread is one window there, tagged @agents_program, @agents_task (or
// "coordinator") and @agents_run, and lives there for its whole life: it never moves, and the app
// never moves it. The CLI makes the session itself with tmux, not through the app's controls, so
// agents work while the app is closed. remain-on-exit keeps a window a user linked beside them
// ("[ended]"); the CLI closes ended windows nobody linked.
import crypto from "node:crypto";
import { shellQuote } from "./launch.js";
import { agentLaunch } from "./launch.js";
import { programMeta, programName } from "./program.js";
import { runTMux, runTMuxRequired } from "./panes.js";
import { appendEntry, appendRun, newRunID, readRuns, recordDir, updateRun } from "./record.js";

export const HIDDEN_OPTION = "@agents_hidden";
export const RUN_OPTION = "@agents_run";

/** The home's session name: the project's name, then " · agents". tmux takes no "." or ":" in it. */
export function homeSessionName(program) {
  return `${programName(program).replace(/[.:]/g, "-")} · agents`;
}

/** Makes the home on first need; answers its name. */
export function ensureHome(program) {
  const name = homeSessionName(program);
  if (runTMux(["has-session", "-t", `=${name}`]) === undefined) {
    const folder = programMeta(program)?.folder || process.env.HOME;
    const session = runTMuxRequired(["new-session", "-d", "-P", "-F", "#{session_id}", "-s", name, "-c", folder], "tmux new-session (the agents' home)");
    runTMux(["set-option", "-t", session, HIDDEN_OPTION, "1"]);
    runTMux(["set-option", "-t", session, "@agents_program", program]);
  }
  return name;
}

/** The record's running subagent: its run and window, if one runs in the home. */
export function runningSubagent(program, task) {
  const name = homeSessionName(program);
  const listing = runTMux(["list-windows", "-t", `=${name}`, "-F", `#{window_id}\t#{pane_id}\t#{@agents_task}\t#{${RUN_OPTION}}\t#{pane_dead}`]);
  if (!listing) return undefined;
  const own = task || "coordinator";
  for (const line of listing.split("\n")) {
    const [window, pane, windowTask, run, dead] = line.split("\t");
    if (windowTask === own && run && dead !== "1") return { window, pane, run };
  }
  return undefined;
}

/**
 * Starts a subagent for the coordinator (no task) or a thread in the home: one window running the
 * agent under its ACP host in the view's mode (no TUI shown to anyone), tagged so the CLI finds it
 * again. Records the run and answers it with its window and pane. `command` is the agent's TUI
 * command ("kiro-cli", "claude"); `start` and `why` say why it began (subagents page).
 */
export function startSubagent(program, task, { command, agent, start = "fresh", why } = {}) {
  const home = ensureHome(program);
  const dir = recordDir(program, task || undefined);
  const run = newRunID();
  const argv = String(command).trim().split(/\s+/);
  const launch = agentLaunch(argv);
  const folder = programMeta(program)?.folder || process.env.HOME;
  const created = runTMuxRequired([
    "new-window", "-d", "-P", "-F", "#{window_id}\t#{pane_id}", "-t", `=${home}:`, "-n", task || "coordinator", "-c", folder, "/bin/sh",
  ], "tmux new-window (a subagent in the agents' home)");
  const [window, pane] = created.split("\t");
  runTMux(["set-option", "-w", "-t", window, "remain-on-exit", "on"]);
  runTMux(["set-option", "-w", "-t", window, "@agents_task", task || "coordinator"]);
  runTMux(["set-option", "-w", "-t", window, RUN_OPTION, run]);
  for (const [key, value] of [
    ["@agents_program", program], ["@agents_task", task || ""], ["@agents_role", task ? "worker" : "coordinator"],
    ["@agents_open_in", "acp-view"], [RUN_OPTION, run], ["@agents_uuid", crypto.randomUUID().toLowerCase()],
  ]) {
    if (value) runTMux(["set-option", "-p", "-t", pane, key, value]);
  }
  runTMuxRequired(["respawn-pane", "-k", "-t", pane, "-c", folder, launch.shell], "tmux respawn-pane (start the subagent)");
  appendRun(dir, { id: run, agent: agent || argv[0], start, ...(why ? { why } : {}), startedAt: new Date().toISOString(), window });
  return { run, window, pane, home };
}

/** Rests a subagent: its window goes (it never was linked) and its run ends. */
export function restSubagent(program, task, why = "rested") {
  const running = runningSubagent(program, task);
  if (!running) return false;
  runTMux(["kill-window", "-t", running.window]);
  updateRun(recordDir(program, task || undefined), running.run, { endedAt: new Date().toISOString(), why });
  return true;
}

/** A start that failed: said in the record, where the page shows it in place (M3). */
export function recordStartFailure(program, task, run, why) {
  appendEntry(recordDir(program, task || undefined), { kind: "turn", run: run || "none", phase: "end", outcome: "failed", why: String(why).slice(0, 300) });
}

/** The ended windows of a home that nobody linked beside them: closed by the CLI. */
export function closeEndedWindows(program) {
  const name = homeSessionName(program);
  const listing = runTMux(["list-windows", "-t", `=${name}`, "-F", `#{window_id}\t#{pane_dead}\t#{window_linked}\t#{${RUN_OPTION}}\t#{@agents_task}`]);
  if (!listing) return [];
  const closed = [];
  for (const line of listing.split("\n")) {
    const [window, dead, linked, run, task] = line.split("\t");
    if (dead !== "1" || linked === "1") continue;
    runTMux(["kill-window", "-t", window]);
    if (run) {
      const dir = recordDir(program, task && task !== "coordinator" ? task : undefined);
      if (readRuns(dir).some((entry) => entry.id === run && !entry.endedAt)) updateRun(dir, run, { endedAt: new Date().toISOString() });
    }
    closed.push(window);
  }
  return closed;
}

export { shellQuote };
