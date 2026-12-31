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
import { fail } from "./output.js";
import { runTMux, runTMuxStart } from "./panes.js";
import { askServer, askTMux, newSession, TMuxUnanswered } from "../tmux-server.js";
import { backgroundWaitMs, commandsUnder, endCommands, readBackground, stoppedForCoordinator, stoppedLine, stoppedWords, waitWords, type BackgroundTask } from "../background-work.js";
import { parseTerminalQuestion } from "../terminal-question.js";
import { paneRetry, retryText, type AgentRetry } from "./rate-limit.js";
import { acpHostMetadataPath, acpHostRuntimeTempDir } from "../acp-host-paths.js";
import fs from "node:fs";
import path from "node:path";
import { moveQueued } from "./messages.js";
import { appendEntry, appendRun, COMPACTING_FILE, newRunID, openCard, openNotice, readRecord, readRuns, recordDir, recordState, updateRun, withRecordLock, type NoticeReason, type RecordEntry, type RunLine } from "./record.js";
import { sessionFile, turnUsageFromFiles } from "../turn-usage.js";
import { sessionTurnEnd, troubleOf, type Trouble } from "../agent-trouble.js";
import { promptHosted } from "./spawn-support.js";
import { readAgentStateForPane } from "./agent-state.js";
import { AT_PROMPT_STATES } from "./processes.js";
import { screenErrorLine, screenState, type DeliveryNote } from "./delivery.js";
import { effectiveSettings, restCompaction } from "./agent-settings.js";
import { sameAgent } from "../agent-registry.js";
import { newSessionCommand } from "../agent-options.js";
import { commandWords } from "../command-words.js";
import { runnerOf } from "./runner-threads.js";
import { resumesAt, resumeWhen, RESUME_TRIES, standingFailure } from "./resume.js";
import { processAlive, type AgentStatus } from "./supervisor-control.js";
import { processIdentity } from "./watch.js";
import type { MessageRecord, SubagentStart } from "./types.js";

type TurnEntry = Extract<RecordEntry, { kind: "turn" }>;

export const HIDDEN_OPTION = "@agents_hidden";
export const RUN_OPTION = "@agents_run";
/** The address of a project's coordinator, whichever of its subagents runs (or none yet): what a
 *  thread's subagent tells when no coordinator runs as it starts. The supervisor delivers to the one
 *  running, or starts one (record-send.ts coordinatorFor). */
export const COORDINATOR_ADDRESS = "coordinator";

/** Whether `uuid` is the project's coordinator: its address, or one of its subagents, running or
 *  gone. What is sent to a gone one is for whichever runs now. */
export function isCoordinatorAddress(program: string, uuid: string | undefined) {
  if (!uuid) return false;
  if (uuid === COORDINATOR_ADDRESS) return true;
  if (readRuns(recordDir(program)).some((run) => run.uuid === uuid)) return true;
  // The coordinator that started a thread (task.json parentUUID; a sub-worker's is its worker).
  try {
    return fs.readdirSync(path.join(program, "tasks")).some((task) => {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(program, "tasks", task, "task.json"), "utf8"));
        return meta.parentUUID === uuid && !meta.parentTask;
      } catch { return false; }
    });
  } catch { return false; }
}

const THREAD_ADDRESS = "thread.";

/** Where a record's lines wait while none of its subagents runs: the one that starts takes them. */
export function recordAddress(task: string | undefined) {
  return task ? `${THREAD_ADDRESS}${task}` : COORDINATOR_ADDRESS;
}

/** The record an agent address belongs to: `{ task: undefined }` for the coordinator's, `{ task }`
 *  for a thread whose record has a run with that address, undefined for none. What was sent to a
 *  subagent that is gone or hands over is its record's, for whichever subagent runs it next. */
export function recordOfAddress(program: string, uuid: string | undefined) {
  if (!uuid) return undefined;
  if (isCoordinatorAddress(program, uuid)) return { task: undefined };
  let tasks: string[] = [];
  try { tasks = fs.readdirSync(path.join(program, "tasks")); } catch { return undefined; }
  if (uuid.startsWith(THREAD_ADDRESS)) {
    const named = uuid.slice(THREAD_ADDRESS.length);
    return tasks.includes(named) ? { task: named } : undefined;
  }
  const task = tasks.find((name) => readRuns(recordDir(program, name)).some((run) => run.uuid === uuid));
  return task ? { task } : undefined;
}

/** Whether the subagent at `uuid` hands its record over to another agent once its turn ends. */
export function handsOver(program: string, uuid: string | undefined) {
  const owner = recordOfAddress(program, uuid);
  if (!owner) return false;
  const run = readRuns(recordDir(program, owner.task)).find((entry) => entry.uuid === uuid);
  return Boolean(run?.switchAfterTurn && !run.endedAt);
}

/**
 * The agent a record's settings name is the one that answers it (Peter, 2026-12-21: he switched a
 * project from Kiro to Codex, and his answer went to the Kiro that still ran, and was lost with it).
 * A running subagent of another agent hands over: at once when it is in no turn ("now": its window
 * goes and its run ends), else once its turn ends ("afterTurn", homeTick). Its queued lines go to the
 * one that starts next (startSubagent, the supervisor). Undefined when it runs the agent named.
 */
export function followSettings(program: string, task: string | undefined, running = runningSubagent(program, task), now = Date.now()) {
  if (!running) return undefined;
  const dir = recordDir(program, task || undefined);
  const run = readRuns(dir).find((entry) => entry.id === running.run);
  const wanted = String(effectiveSettings(program, task || undefined).agent || "").trim().split(/\s+/)[0];
  if (!run || !wanted) return undefined;
  if (sameAgent(wanted, run.agent)) {
    // Chosen again before its turn ended: it stays.
    if (run.switchAfterTurn) updateRun(dir, running.run, { switchAfterTurn: false });
    return undefined;
  }
  const last = readRecord(dir).filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === running.run).at(-1);
  if (last?.phase === "start") {
    const activityAt = Number(runTMux(["display-message", "-p", "-t", running.pane, "#{window_activity}"])) * 1000 || undefined;
    const sessionAt = sessionWrittenAt(run.agent, run.session);
    if (turnShowsLife(last, { activityAt, screen: () => runTMux(["capture-pane", "-p", "-t", running.pane]), sessionAt }, now)) {
      if (!run.switchAfterTurn) updateRun(dir, running.run, { switchAfterTurn: true });
      return "afterTurn";
    }
    endSilentTurn(dir, running.run, sessionAt ?? activityAt);
  }
  runTMux(["kill-window", "-t", running.window]);
  updateRun(dir, running.run, { endedAt: new Date(now).toISOString(), why: "switched to another agent" });
  return "now";
}

/** What tells whether a turn in a terminal goes on: its window's last output and its agent's last
 *  report (ms), and its screen. */
interface TurnSigns { activityAt?: number; stateAt?: number; screen?: string | (() => string | undefined); sessionAt?: number }

/** How long a turn in a subagent's terminal whose screen says nothing (no spinner, no prompt) may
 *  print nothing and still be waited on for a handover. */
export const HANDOVER_SILENT_MS = 30_000;
/** How long a turn whose screen says working may write nothing to its session before another
 *  agent the user chose takes over anyway. */
export const SWITCH_SILENT_MS = 90_000;
/** A subagent gone by itself this soon after its start, before any turn, failed to start (bd-198q). */
export const START_FAILED_MS = 30_000;
/** A turn that began this recently is waited on whatever its screen shows: its spinner may not be up. */
const TURN_GRACE_MS = 10_000;
/** How long the hooks' last "working" may be old before a screen at its prompt ends the turn. */
export const STALE_WORKING_MS = 60_000;

/**
 * Whether a subagent's open turn is one to wait on before another agent takes over: a turn its
 * host holds (not `terminal`) ends through the host; one seen in its terminal is alive while its
 * screen shows work or a choice, gone when it shows the prompt, and else alive while its window
 * printed something in the last HANDOVER_SILENT_MS. Peter's Codex coordinator and thread
 * (2026-12-21) had turns their hooks opened and never closed (no Stop hook after Esc or an
 * internal error), and his switch to Kiro waited on them for good, his messages held behind it.
 */
export function turnShowsLife(last: TurnEntry | undefined, { activityAt, screen, sessionAt }: TurnSigns = {}, now = Date.now()) {
  if (!last?.terminal) return true;
  const turnAt = Date.parse(last.at ?? "") || 0;
  if (now - turnAt < TURN_GRACE_MS) return true;
  const shown = screenState(typeof screen === "function" ? screen() : screen);
  if (shown === "choice") return true;
  // A screen that says working, whose agent has written nothing to its session for
  // SWITCH_SILENT_MS, waits on something that does not come (a provider that never answers): the
  // agent the user chose instead takes over. Its turn timer kept the screen "working" for good
  // (2026-12-22, Codex on a hung stream: the switch to Claude never came).
  if (shown === "working") return sessionAt === undefined || now - Math.max(sessionAt, turnAt) < SWITCH_SILENT_MS;
  if (shown === "prompt") return false;
  return now - Math.max(activityAt || 0, turnAt) < HANDOVER_SILENT_MS;
}

/**
 * Whether a turn seen in a terminal is over though its hooks never said so: their last report
 * ("working") is STALE_WORKING_MS old, and the screen is at its prompt and has stood still for a
 * few seconds. Codex reports no end after Esc or a failed turn; its page then said "working" for
 * an hour, with a Stop that could not stop it (Peter, 2026-12-21).
 */
export function turnOverOnScreen(last: TurnEntry | undefined, { stateAt, activityAt, screen }: TurnSigns = {}, now = Date.now()) {
  if (last?.phase !== "start" || !last.terminal) return false;
  const turnAt = Date.parse(last.at ?? "") || 0;
  if (now - Math.max(turnAt, stateAt || 0) < STALE_WORKING_MS) return false;
  if (activityAt && now - activityAt < 5_000) return false;
  return screenState(typeof screen === "function" ? screen() : screen) === "prompt";
}

/** The message the open turn `last` began on and never answered: the latest user's or
 *  coordinator's message at or before that turn's start, after the turn before it ended. */
export function unansweredMessage(entries: RecordEntry[], last: { at?: string } | undefined): Extract<RecordEntry, { kind: "message" }> | undefined {
  const startAt = last?.at ?? "";
  const before = entries.filter((entry) => !entry.at || entry.at <= startAt);
  const endAt = before.filter((entry) => entry.kind === "turn" && entry.phase === "end").at(-1)?.at ?? "";
  return before.filter((entry): entry is Extract<RecordEntry, { kind: "message" }> => entry.kind === "message" && !entry.rides && typeof entry.text === "string" && (entry.at ?? "") > endAt).at(-1);
}

/** Closes a turn that shows no life, saying so on its page. */
function endSilentTurn(dir: string, run: string, activityAt: number | undefined) {
  const since = activityAt ? ` since ${clock(activityAt)}` : "";
  appendEntry(dir, { kind: "turn", run, phase: "end", outcome: "stopped", terminal: true, why: `its agent had shown no sign of life${since} when another agent was chosen` });
}

/** The home's session name: "_agents_<project> · agents". The "_agents_" start is what the app
 *  takes for its own sessions, so it never lists or mirrors it; tmux takes no "." or ":" in it. */
export function homeSessionName(program: string) {
  return `_agents_${programName(program).replace(/[.:]/g, "-")} · agents`;
}

/** Whether a pane lives in an agents' home (its session is hidden). Throws where tmux cannot say. */
export function inHome(paneID: string) {
  return askTMux(["display-message", "-p", "-t", paneID, `#{${HIDDEN_OPTION}}`]) === "1";
}

/** Makes the home on first need; answers its name. */
export function ensureHome(program: string) {
  const name = homeSessionName(program);
  const there = () => askServer(["has-session", "-t", `=${name}`]);
  const found = there();
  if (found.kind === "ok") return name;
  if (found.kind === "unanswered") throw found.error;
  // One whose socket was taken away runs on out of tmux's sight, with this project's agents in it.
  if (found.kind === "none" && tmuxServers(program).some(tmuxServerRuns)) throw new TMuxUnanswered("the tmux server of this project's agents runs and cannot be reached. Try again in a moment");
  const folder = programMeta(program)?.folder || process.env.HOME!;
  // The app's inventory skips internal panes (@agents_internal, read through the session): the home
  // and its subagents are never listed or shown. All in one command, so it is never half made.
  const options = [[HIDDEN_OPTION, "1"], ["@agents_internal", "1"], ["@agents_program", program]];
  const made = newSession(["-d", "-s", name, "-c", folder, ...options.flatMap(([key, value]) => [";", "set-option", "-t", `=${name}:`, key, listWord(value)])]);
  if (made.kind === "ok") return name;
  if (made.kind === "unanswered") throw made.error;
  // Another start of this project made it meanwhile.
  if (there().kind === "ok") return name;
  throw new Error(`tmux new-session (the agents' home) failed: ${made.detail}`);
}

/** A word in a list of tmux commands: one that ends in ";" would end its command there. */
function listWord(value: string) {
  return value.replace(/;$/, "\\;");
}

function samePath(a: string | undefined, b: string | undefined) {
  if (!a || !b) return false;
  const real = (value: string) => { try { return fs.realpathSync(value); } catch { return path.resolve(value); } };
  return path.resolve(a) === path.resolve(b) || real(a) === real(b);
}

/**
 * The lines `list-windows` gives for a project's home, `format` per window, of its own windows only.
 * A home is named after its project's name, which two projects can share (one made again under the
 * same name, or a project and an older program): each window says whose it is (@agents_program),
 * and another project's is none of this one's. Its coordinator's window once stood for this
 * project's coordinator, which then never started and whose messages went to the other (Peter's
 * work Mac, 2026-12-07: Working, no agent listed, "A message waits for Its agent").
 * Undefined: there are none. Throws TMuxUnanswered where tmux cannot say.
 */
function homeWindows(program: string, format: string) {
  const listing = askTMux(["list-windows", "-t", `=${homeSessionName(program)}`, "-F", `#{@agents_program}\t${format}`]);
  if (!listing) return undefined;
  const own = listing.split("\n").flatMap((line) => {
    const at = line.indexOf("\t");
    return samePath(line.slice(0, at), program) ? [line.slice(at + 1)] : [];
  });
  return own.length ? own.join("\n") : undefined;
}

/** Whether any subagent of the project runs in its home: then its supervisor must, or no turn of
 *  theirs ends on its page (2026-12-22: a supervisor gone mid-turn left a Codex turn on Working
 *  after its agent was done, until something else started one). */
export function homeHasRuns(program: string) {
  const listing = homeWindows(program, `#{${RUN_OPTION}}\t#{pane_dead}`);
  return Boolean(listing?.split("\n").some((line) => {
    const [run, dead] = line.split("\t");
    return run && dead !== "1";
  }));
}

/** The record's running subagent: its run, window and address, if one runs in the home. Undefined
 *  only when none does: where tmux cannot say it throws TMuxUnanswered, so nobody starts a second
 *  agent beside one that was only not heard of. */
export function runningSubagent(program: string, task: string | undefined) {
  const listing = homeWindows(program, `#{window_id}\t#{pane_id}\t#{@agents_task}\t#{${RUN_OPTION}}\t#{pane_dead}\t#{@agents_uuid}`);
  if (!listing) return undefined;
  const own = task || "coordinator";
  // Only a run its record has and that has not ended is its subagent: a window left by a start
  // that went wrong once stood for the coordinator, which then never started (Peter's work Mac,
  // 2026-12-07: "Its agent has not begun on the message").
  const runs = readRuns(recordDir(program, task || undefined));
  for (const line of listing.split("\n")) {
    const [window, pane, windowTask, run, dead, uuid] = line.split("\t");
    // Without an address it is only being started, or its start was cut off: a message that took it
    // for the agent found nobody to deliver to. Who waits for the start (whileStarting) finds it.
    if (windowTask === own && run && uuid && dead !== "1" && runs.some((entry) => entry.id === run && !entry.endedAt)) return { window, pane, run, uuid };
  }
  return undefined;
}

/** Runs `work`, which looks whether a record's subagent runs and starts one, while nobody else does
 *  so for that record: two messages at once, or a message as the supervisor started an agent for
 *  what waited, each found none and started one, and two agents worked on the same thread. */
export function whileStarting<T>(program: string, task: string | undefined, work: () => T): T {
  // A start on a busy computer takes minutes, and its lock taken from it let a second one in. One
  // whose process is gone is free at once; the age is only for a pid that is another's by now.
  let began = false;
  try {
    return withRecordLock(recordDir(program, task || undefined), () => { began = true; return work(); }, { name: "start.lock", waitMs: 40_000, staleMs: START_STALE_MS });
  } catch (error) {
    if (began) throw error;
    throw new TMuxUnanswered("its agent is still being started. Try again in a moment");
  }
}

const START_STALE_MS = 15 * 60_000;

/** Closes what a start or an end that tmux never answered left behind: a window of the record whose
 *  run is over may still hold its agent. */
function closeLeftovers(program: string, task: string | undefined) {
  const over = new Set(readRuns(recordDir(program, task || undefined)).filter((run) => run.endedAt).map((run) => run.id));
  for (const line of homeWindows(program, `#{window_id}\t#{@agents_task}\t#{${RUN_OPTION}}\t#{pane_dead}`)?.split("\n") ?? []) {
    const [window, windowTask, run, dead] = line.split("\t");
    if (windowTask === (task || "coordinator") && dead !== "1" && over.has(run)) askTMux(["kill-window", "-t", window]);
  }
}

/** What to do with a record's subagent once tmux answers: noted on its run, for the supervisor
 *  (homeTick). Any other error than no answer is thrown on. */
export function noteForLater(program: string, task: string | undefined, error: unknown, change: Pick<Partial<RunLine>, "switchAfterTurn" | "restAfterTurn">) {
  if (!(error instanceof TMuxUnanswered)) throw error;
  const dir = recordDir(program, task || undefined);
  const run = readRuns(dir).find((entry) => !entry.endedAt);
  if (run) updateRun(dir, run.id, change);
  return Boolean(run);
}

/** The longest a start takes, from its window to its agent in it. */
const START_SECONDS = 30;

/**
 * Starts a subagent for the coordinator (no task) or a thread in the home: one window running the
 * agent under its ACP host in the view's mode (no TUI shown to anyone), tagged so the CLI finds it
 * again. Records the run and answers it with its window and pane. `command` is the agent's TUI
 * command ("kiro-cli", "claude"); `start` and `why` say why it began (subagents page).
 */
export function startSubagent(program: string, task: string | undefined, { command, agent, start = "fresh", why }: SubagentStart = {}) {
  const dir = recordDir(program, task || undefined);
  // One computer runs a thread: this one never starts an agent for a thread another one has.
  const elsewhere = runnerOf(program, task);
  if (elsewhere) throw new Error(`this thread runs on ${elsewhere.name}`);
  const run = newRunID();
  // A run that does not go on in a session gets one of its own, whatever its command names: the
  // record says so, and the session named is another agent's.
  const runs = start === "continued" ? String(command).trim() : newSessionCommand(String(command));
  const argv = commandWords(runs);
  const launch = agentLaunch(argv);
  const folder = programMeta(program)?.folder || process.env.HOME!;
  // What stands in the window until its agent does ends by itself: where the CLI that starts it dies
  // midway, a shell left there stood for the agent for ever, and no message started another.
  const newWindow = () => ["new-window", "-d", "-P", "-F", "#{window_id}\t#{pane_id}\t#{pid}", "-t", `=${ensureHome(program)}:`, "-n", task || "coordinator", "-c", folder, `exec sleep ${START_SECONDS}`];
  // A home whose last pane closes goes with it, also between its look-up and this: made again once.
  closeLeftovers(program, task);
  const created = askTMux(newWindow()) ?? runTMuxStart(newWindow(), "tmux new-window (a subagent in the agents' home)");
  const [window, pane, server] = created.split("\t");
  const uuid = crypto.randomUUID().toLowerCase();
  // Whom a thread's subagent tells (its report, its question, its silence): the coordinator that
  // runs now, else the project's coordinator address, delivered to whichever runs then.
  let parent: string | undefined;
  if (task) try { parent = runningSubagent(program, undefined)?.uuid ?? COORDINATOR_ADDRESS; } catch { parent = COORDINATOR_ADDRESS; }
  // Its run is recorded before its window says it is that run: a window with a run its record
  // does not have is none of the record's (runningSubagent, homeTick).
  appendRun(dir, { id: run, agent: agent || argv[0], start, ...(why ? { why } : {}), startedAt: new Date().toISOString(), window, pane, uuid, server: Number(server) });
  try {
    // In one command, which is done or not: an agent whose window had lost its name was found by
    // nobody, and the next message started another.
    const named = [["remain-on-exit", "on"], ["@agents_task", task || "coordinator"], [RUN_OPTION, run]].map(([key, value]) => ["set-option", "-w", "-t", window, key, value]);
    for (const [key, value] of [
      ["@agents_program", program], ["@agents_task", task || ""], ["@agents_role", task ? "worker" : "coordinator"],
      ["@agents_open_in", "acp-view"], [RUN_OPTION, run], ["@agents_parent", parent],
      // What it runs, so a coordinator here starts its threads with the same agent.
      ["@agents_command_launch", runs], ["@agents_command_cwd", folder],
      // Last: from now on it is the record's agent (runningSubagent).
      ["@agents_uuid", uuid],
    ] as Array<[string, string | undefined]>) {
      if (value) named.push(["set-option", "-p", "-t", pane, key, listWord(value)]);
    }
    runTMuxStart(named.flatMap((command, at) => at ? [";", ...command] : command), "tmux set-option (name the subagent)");
    // Lines a run before it never took (it ended in its turn, was resolved or rested with the
    // coordinator's message still held) go to this one, first: a held line was never read and
    // silently lost (Peter's real use, 2026-12-05).
    for (const earlier of readRuns(dir)) if (earlier.uuid) moveQueued(program, earlier.uuid, uuid);
    // And what was sent while none ran, which is why it starts.
    moveQueued(program, recordAddress(task), uuid);
    runTMuxStart(["respawn-pane", "-k", "-t", pane, "-c", folder, launch.shell], "tmux respawn-pane (start the subagent)");
  } catch (error) {
    // A start that went wrong leaves no window behind that would stand for its agent.
    runTMux(["kill-window", "-t", window]);
    updateRun(dir, run, { endedAt: new Date().toISOString(), why: `its start failed: ${error instanceof Error ? error.message : String(error)}` });
    throw error;
  }
  return { run, window, pane, uuid, home: homeSessionName(program) };
}

/**
 * `agents subagent-window --program <dir> --run <id>` (Open Terminal): where a subagent runs now,
 * found by its run's own id in tmux, never by a window or pane id the record kept (tmux renumbers
 * them, and a replaced subagent's are gone). A run nobody can find has ended: it is said so, and
 * its record says so too.
 */
export function runSubagentWindow(args: string[]) {
  const words = [...args];
  const flag = (name: string) => { const at = words.indexOf(`--${name}`); return at < 0 ? undefined : words[at + 1]; };
  const program = flag("program");
  const run = flag("run");
  if (!program || !run) fail(64, "usage", "agents subagent-window --program <dir> --run <id>");
  const listing = askTMux(["list-windows", "-a", "-F", `#{window_id}\t#{pane_id}\t#{${RUN_OPTION}}\t#{pane_dead}`]) || "";
  const found = listing.split("\n").map((line) => line.split("\t")).find(([, , id, dead]) => id === run && dead !== "1");
  if (!found) {
    endGoneRuns(program);
    fail(2, "notRunning", "This subagent is not running any more. Write in the thread to start it again.", { run });
  }
  return { id: `cli-${Date.now()}`, ok: true, result: { run, window: found[0], pane: found[1] } };
}

/** Rests a subagent: its window goes (it never was linked) and its run ends. */
export function restSubagent(program: string, task: string | undefined, why = "rested") {
  const running = runningSubagent(program, task);
  if (!running) return false;
  const [hosted, panePid] = (runTMux(["display-message", "-p", "-t", running.pane, "#{@agents_acp_hosted}\t#{pane_pid}"]) || "").split("\t");
  endWindow(recordDir(program, task || undefined), { ...running, hosted, panePid }, { closed: true, why });
  return true;
}

/** What a subagent has running in the background: as its host says, or as its pane's processes show. */
function backgroundOf(dir: string, run: string, hosted: string, panePid: string): BackgroundTask[] {
  const said = hosted === "1" ? readBackground(dir, run) : undefined;
  if (said) return said.tasks;
  try { return Number(panePid) ? commandsUnder(Number(panePid)) : []; } catch { return []; }
}

/** The last look at an idle subagent's processes: a tick comes every two seconds, and `ps` lists the
 *  whole computer. */
const backgroundSeen = new Map<string, { at: number; ran: number }>();
const BACKGROUND_LOOK_MS = 30_000;
/** Until when a subagent had something running in the background (ms), `now` while it has, 0 for none
 *  known. The agent has a moment between its command's end and the turn that starts: idle counts from
 *  here too, or its rest came in just there (tried with a real Claude, 2026-12-27: its compaction
 *  before the rest took that turn's place). */
function backgroundUntil(dir: string, run: string, hosted: string, panePid: string, now: number): number {
  const said = hosted === "1" ? readBackground(dir, run) : undefined;
  if (said) return said.tasks.length ? now : said.at;
  const seen = backgroundSeen.get(run);
  if (seen && Math.abs(now - seen.at) < BACKGROUND_LOOK_MS) return seen.ran;
  const ran = backgroundOf(dir, run, hosted, panePid).length ? now : seen?.ran ?? 0;
  backgroundSeen.set(run, { at: now, ran });
  return ran;
}

/** Ends a subagent: its window goes, and with it what it left running in the background, which its
 *  record says in a quiet line. Answers what was stopped. */
function endWindow(dir: string, { window, run, hosted, panePid }: { window: string; run: string; hosted: string; panePid: string }, how: Partial<RunLine>, now = Date.now()): BackgroundTask[] {
  const stopped = backgroundOf(dir, run, hosted, panePid);
  backgroundSeen.delete(run);
  runTMux(["kill-window", "-t", window]);
  if (stopped.length) {
    endCommands(stopped);
    const words = stoppedWords(stopped);
    appendEntry(dir, { kind: "notice", notice: `stopped-${run}-${now}`, reason: "stopped", run, ended: true, text: `${words.charAt(0).toUpperCase()}${words.slice(1)}: ${how.why ?? "its agent was put to rest"}` }, new Date(now));
  }
  updateRun(dir, run, { endedAt: new Date(now).toISOString(), ...how });
  return stopped;
}

/**
 * Rests a subagent once its turn ends, at once when it is in none: what its coordinator closes or
 * resolves (`agents close`, `agents resolve`) finishes the turn it is in first. Killing it there cut
 * off its last words and its page said "Kiro failed: Kiro's window closed" on a thread that was done
 * (Peter's real use, 2026-12-18: every Kiro thread its coordinator resolved). Answers whether a
 * subagent of the record runs.
 */
export function restAfterTurn(program: string, task: string | undefined, why: string) {
  let running: ReturnType<typeof runningSubagent>;
  try { running = runningSubagent(program, task); } catch (error) { return noteForLater(program, task, error, { restAfterTurn: why }); }
  if (!running) return false;
  const dir = recordDir(program, task || undefined);
  const last = readRecord(dir).filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === running.run).at(-1);
  if (last?.phase === "start") updateRun(dir, running.run, { restAfterTurn: why });
  else restSubagent(program, task, why);
  return true;
}

/** A start that failed: said in the record, where the page shows it in place (M3). */
export function recordStartFailure(program: string, task: string | undefined, run: string | undefined, why: string) {
  appendEntry(recordDir(program, task || undefined), { kind: "turn", run: run || "none", phase: "end", outcome: "failed", why: String(why).slice(0, 300) });
}

/** The ended windows of a home that nobody linked beside them: closed by the CLI. */
export function closeEndedWindows(program: string) {
  let listing: string | undefined;
  try { listing = homeWindows(program, `#{window_id}\t#{pane_dead}\t#{window_linked}\t#{${RUN_OPTION}}\t#{@agents_task}`); } catch { /* the next look */ }
  if (!listing) return [];
  const closed: string[] = [];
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

/** The tmux servers the project's subagents were started on, by pid. */
function tmuxServers(program: string): number[] {
  const dirs = [recordDir(program)];
  try { for (const task of fs.readdirSync(path.join(program, "tasks"))) dirs.push(recordDir(program, task)); } catch { /* no threads */ }
  return [...new Set(dirs.flatMap((dir) => readRuns(dir).flatMap((run) => run.server ?? [])))];
}

/** Whether a tmux server's process still runs; a pid may by now be another program's. */
function tmuxServerRuns(pid: number): boolean {
  if (!processAlive(pid)) return false;
  const command = processIdentity(pid)?.command;
  return command === undefined || command.includes("tmux");
}

/** The running subagents of the tmux server, by run: nil when tmux cannot be asked (a sandbox), an
 *  empty set when no server runs (it was restarted or quit: every subagent is gone with it).
 *  "no server running" alone does not say that: a server too busy to take connections (a Mac at a
 *  load of 800, 2026-12-31) refuses them in the same words, and every agent of the project was
 *  taken for gone and stopped in its work (tmux-server.ts tells them apart). None of `servers` may
 *  run any more either: one whose socket was taken away is out of tmux's sight. */
export function liveRuns(servers: number[] = []): Set<string> | undefined {
  const answer = askServer(["list-windows", "-a", "-F", `#{${RUN_OPTION}}\t#{pane_dead}`], { timeout: 3000, waitMs: 0 });
  if (answer.kind !== "ok") return answer.kind === "none" && !servers.some(tmuxServerRuns) ? new Set() : undefined;
  return new Set(answer.output.split("\n").filter((line) => line && line.split("\t")[1] !== "1").map((line) => line.split("\t")[0]).filter(Boolean));
}

/**
 * Runs whose subagent is gone without saying so (its window closed, its tmux server restarted):
 * they end, so no page shows one running that is not and Open Terminal never links a window that
 * is no longer its. A run is matched by its own id in tmux, never by a window id tmux may reuse.
 */
/** How long a run may stand without its window in tmux before it counts as gone. */
export const GONE_GRACE_MS = 15_000;

export function endGoneRuns(program: string, live = liveRuns(tmuxServers(program)), now = new Date()) {
  if (!live) return [];
  const ended: string[] = [];
  const dirs = [recordDir(program)];
  try {
    // What runs on another computer is not in this one's tmux, and has not gone for that.
    for (const task of fs.readdirSync(path.join(program, "tasks"))) if (!runnerOf(program, task)) dirs.push(recordDir(program, task));
  } catch { /* no threads */ }
  for (const dir of dirs) {
    for (const run of readRuns(dir)) {
      if (run.endedAt || live.has(run.id)) continue;
      // One just started may not carry its run in tmux yet (startSubagent records it first).
      if (now.getTime() - (Date.parse(run.startedAt ?? "") || 0) < GONE_GRACE_MS) continue;
      // A turn it was in ends with it, said on its page, so the page never shows it working on.
      const last = readRecord(dir).filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === run.id).at(-1);
      // A resolved thread's agent that went is no failure: its thread is over (a closed tab of
      // it, or a CLI that closed it before its turn ended).
      if (last?.phase === "start" && recordState(readRecord(dir), readRuns(dir)) === "resolved") appendEntry(dir, { kind: "turn", run: run.id, phase: "end", outcome: "stopped", why: "its thread was resolved" });
      else if (last?.phase === "start") appendEntry(dir, { kind: "turn", run: run.id, phase: "end", outcome: "interrupted", why: `${agentName(run.agent)}'s window closed` });
      // The newest run, gone before it began on the message that waits: that start failed.
      else if (unbegunMessage(readRecord(dir)) && readRuns(dir)[0]?.id === run.id) appendEntry(dir, { kind: "turn", run: run.id, phase: "end", outcome: "failed", why: "its window closed before it began" });
      updateRun(dir, run.id, { endedAt: now.toISOString(), why: "its window is gone" });
      noteNotices(program, dir, run.id, { agent: run.agent, ended: true }, now.getTime());
      ended.push(run.id);
    }
  }
  return ended;
}

/** A subagent rests after this long idle with no open card (and when its thread is resolved, once its turn ends). */
export const REST_IDLE_MS = 30 * 60 * 1000;
/** The coordinator's own: AGENTS_COORDINATOR_REST_IDLE_MS shortens it for the usage scenarios
 *  (scripts/usage-scenarios), which test a coordinator's rest while its threads work on. */
export const COORDINATOR_REST_IDLE_MS = Number(process.env.AGENTS_COORDINATOR_REST_IDLE_MS) > 0 ? Number(process.env.AGENTS_COORDINATOR_REST_IDLE_MS) : REST_IDLE_MS;
/** How long a resolved thread's agent may finish the turn it is in before it rests anyway. */
export const RESOLVED_TURN_MS = 5 * 60 * 1000;
/** A context this large compacts before it rests, at most: the app's rule for a large context
 *  (InventoryContextPill.largeContextTokens, the page's LARGE_CONTEXT_TOKENS). */
export const REST_COMPACT_TOKENS = 150_000;

/**
 * How large a subagent's context must be before it compacts at rest, by what its agent said its
 * window holds (usage.json `size`): half of it, and never more than REST_COMPACT_TOKENS. A smaller
 * context keeps every detail (Peter, 2026-12-19: compact only once the context grows large, which
 * depends on the agent). Claude's 1M window gives 150k, Codex's about 258k gives 129k, a 128k
 * Copilot model 64k; an agent that gave no size gets REST_COMPACT_TOKENS.
 */
export function restCompactTokens(size: unknown): number {
  const window = Number(size);
  return window > 0 ? Math.min(REST_COMPACT_TOKENS, Math.round(window / 2)) : REST_COMPACT_TOKENS;
}
/** Idle longer than this, an agent's prompt cache (one hour for Claude Code) is gone, or as good
 *  as: compacting then pays for the whole context at the dearest price, for a session that may
 *  never be woken. It rests as it is (a computer that slept through its 30 minutes). */
export const REST_COMPACT_WARM_MS = 55 * 60 * 1000;
/** How long a compaction of the session may take before its agent rests anyway. */
export const COMPACT_WAIT_MS = 10 * 60 * 1000;

/**
 * Whether a subagent should compact before it rests (Peter, 2026-12-07 for the coordinator,
 * 2026-12-09 for threads too: Compact when resting, on by default, agent-settings.ts). It rests
 * after 30 minutes idle, while its agent's prompt cache (one hour for Claude Code) is still warm;
 * a later wake resumed its whole session cold, which re-wrote it all to the cache at the dearest
 * price (a 180k context cost about ten times what compacting it warm does; 40% of a coordinator's
 * tokens in his real use). Only when the setting is on, its host holds the session (the host turns
 * "/compact" into what its agent does), its session offered to compact (an old Copilot offers no
 * commands, and takes "/compact" as a message for its model), its last known size is this run's and large
 * for its agent (restCompactTokens), and that size was said
 * after any compaction it had: a compaction that did not shrink it is not tried again.
 */
export function compactsBeforeRest(dir: string, run: string, hosted: string, program: string | undefined = undefined, task: string | undefined = undefined) {
  if (hosted !== "1") return false;
  if (program && !restCompaction(program, task).on) return false;
  // Its session offered `compact` (its host noted it on the run): an agent that offers none says
  // nothing, so nothing is taken for granted.
  if (readRuns(dir).find((entry) => entry.id === run)?.compacts !== true) return false;
  if (fs.existsSync(path.join(dir, COMPACTING_FILE))) return false;
  let usage: { run?: string; tokens?: number; size?: number; at?: string } | undefined;
  try { usage = JSON.parse(fs.readFileSync(path.join(dir, "usage.json"), "utf8")); } catch { return false; }
  if (usage?.run !== run || !(Number(usage?.tokens) >= restCompactTokens(usage?.size))) return false;
  const compacted = readRecord(dir).filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === run && (entry.outcome === "compacted" || entry.outcome === "compact-failed")).at(-1);
  if (compacted && (!usage.at || usage.at <= compacted.at)) return false;
  return true;
}

/** When a run's host did not take a compaction: one that waits on the user stays, and asking it at
 *  every tick held the whole project's supervisor up (up to 45 s each time). */
const compactRefused = new Map<string, number>();

function remindedFile(program: string) {
  return path.join(program, ".run", "reminded-turns.json");
}

/** How many looked-at turns the file keeps: only a subagent's last two ends are ever looked up, and
 *  every one was kept (800 in Peter's project after two weeks, read on every tick). */
export const REMINDED_KEEP = 200;

/** The newest REMINDED_KEEP of the looked-at turns, in the order they were noted. */
export function keptReminded(reminded: Record<string, string>) {
  const ids = Object.keys(reminded);
  return ids.length <= REMINDED_KEEP ? reminded : Object.fromEntries(ids.slice(-REMINDED_KEEP).map((id) => [id, reminded[id]]));
}

/**
 * The supervisor's look at the home, every tick: a subagent that died mid-turn is an interrupted
 * turn; an idle one rests after 30 minutes with no open card, a resolved thread's at once; a turn
 * that ended with neither a post nor quiet gets one short reminder; ended windows nobody linked
 * close. Answers how many subagents run, which keeps the supervisor going. `remind(uuid, text)`
 * queues the reminder line.
 */
/** The waits on the user a subagent's terminal shows (a permission, a question), by run: the card
 *  each opened, so it closes when the wait ends. */
function waitsFile(program: string) {
  return path.join(program, ".run", "home-waits.json");
}

/** Whether the pane's ACP host shares its agent's session with the TUI (a Codex's live mode). It
 *  records only the turns its own clients prompt; the lines the CLI types into the TUI, and what
 *  the user writes there, it never sees (a Codex thread's page and row said Working from its first
 *  message until it rested, 2026-12-17). */
function liveHost(pane: string) {
  try {
    const meta = JSON.parse(fs.readFileSync(acpHostMetadataPath(acpHostRuntimeTempDir(), pane), "utf8"));
    if (meta?.mode !== "live" || !Number(meta.processId)) return false;
    process.kill(Number(meta.processId), 0);
    return true;
  } catch {
    return false;
  }
}

/** What a menu on a pane's screen asks: the line over its first option ("Do you want to proceed?"),
 *  not the first of the lines above it, which may be the end of a command it shows. */
export function menuAsks(text: string[]) {
  const first = text.findIndex((line) => /^[›❯▶➤➜→>]?\s*1[.)]\s/.test(line.trim()));
  return first > 0 ? text[first - 1] : text[0];
}

/** What a turn its agent ran in its terminal used, from the agent's own files (turn-usage.ts). */
function terminalTurnUsage(dir: string, run: string, from: number) {
  const known = readRuns(dir).find((entry) => entry.id === run);
  if (!known?.agent || !known.session || !from) return undefined;
  try {
    return turnUsageFromFiles(known.agent, known.session, from, Date.now());
  } catch {
    return undefined;
  }
}

/** How a turn its agent ran in its terminal ended, by the agent's own file (agent-trouble.ts), as
 *  its end entry says it; undefined where the file says nothing. */
function terminalTurnEnd(dir: string, run: string, since: number) {
  const known = readRuns(dir).find((entry) => entry.id === run);
  if (!known?.agent || !known.session) return undefined;
  let own: ReturnType<typeof sessionTurnEnd>;
  try { own = sessionTurnEnd(known.agent, known.session, since); } catch { return undefined; }
  if (!own) return undefined;
  return {
    final: own.final,
    entry: { outcome: own.outcome, ...(own.outcome === "failed" ? { why: `${agentName(known.agent)}: ${own.text}`.slice(0, 300), trouble: own.trouble } : {}) },
  };
}

/** Hook states in which an agent works on a turn. */
const TURN_STATES = new Set<string | undefined>(["working", "compacting", "attention", "approval"]);

/**
 * The turns of a subagent whose agent runs in its terminal (the user switched its pane there, or
 * it has no ACP host): no host sees them, so its own hooks' state says when one begins and ends.
 * Without them its page said Working for as long as it ran, never took a message written then as
 * taken, and never asked it to post what it answered (Peter, 2026-12-11: a Kiro thread switched to
 * its terminal showed "Working 10m" over an answer it had finished).
 * `stateAt` is when the agent last reported (ms), `deliveredAt` when a line was last typed into
 * its pane: a turn shorter than a supervisor tick still counts once the agent reported back at its
 * prompt after a line went in. Answers what it wrote: "started", "ended", "both" or undefined.
 * An agent runs no hook for a turn that failed or was interrupted (Codex, Claude): its own session
 * file says when its turn is over and how, at once, whatever its hooks last said (terminalTurnEnd).
 * `ownOnly`: its pane's host records the turns its clients prompt (live mode), so only a turn begun
 * here is ended here; one the host began, the host ends.
 */
export function noteTerminalTurns(dir: string, run: string, status: string | undefined, { stateAt, deliveredAt, ownOnly = false }: { stateAt?: number; deliveredAt?: string; ownOnly?: boolean } = {}) {
  const last = readRecord(dir).filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === run).at(-1);
  const open = last?.phase === "start";
  if (open && ownOnly && !last.terminal) return undefined;
  const lastAt = Date.parse(last?.at ?? "") || 0;
  const typedAt = Date.parse(deliveredAt ?? "") || 0;
  // A report from before the last turn ended opens none: a turn closed on its page (Stop, a
  // handover) while its hooks still said working would open again at once.
  if (!open && TURN_STATES.has(status) && !(stateAt && last?.phase === "end" && stateAt < lastAt - 1_000)) {
    // Nor one closed from its file in the very second its hooks said working.
    if (last?.terminal && stateAt && stateAt <= lastAt && last.outcome !== "ok" && terminalTurnEnd(dir, run, stateAt)?.final) return undefined;
    // No line of ours went in since the last turn: someone wrote in its terminal, and reads its answer there.
    appendEntry(dir, { kind: "turn", run, phase: "start", terminal: true, ...(typedAt > lastAt ? {} : { typedThere: true, cause: "user" }) });
    return "started";
  }
  if (open && last.terminal && TURN_STATES.has(status)) {
    // Over since the hooks' last report, by its own file: a turn that began after that report's
    // second would have been reported itself.
    const over = terminalTurnEnd(dir, run, Math.floor((stateAt || lastAt - TURN_GRACE_MS) / 1000) * 1000);
    if (!over?.final) return undefined;
    const usage = terminalTurnUsage(dir, run, lastAt);
    appendEntry(dir, { kind: "turn", run, phase: "end", terminal: true, ...over.entry, ...(usage ? { usage } : {}) });
    return "ended";
  }
  if (!AT_PROMPT_STATES.has(status)) return undefined;
  // Back at its prompt since the turn began (a report from before it says nothing of it).
  if (open && (!stateAt || stateAt >= lastAt - 1_000)) {
    const usage = terminalTurnUsage(dir, run, lastAt);
    const end = terminalTurnEnd(dir, run, lastAt - TURN_GRACE_MS)?.entry ?? { outcome: "ok" };
    appendEntry(dir, { kind: "turn", run, phase: "end", terminal: true, ...end, ...(usage ? { usage } : {}) });
    return "ended";
  }
  if (!open && stateAt && typedAt > lastAt && stateAt > typedAt) {
    appendEntry(dir, { kind: "turn", run, phase: "start", terminal: true });
    const usage = terminalTurnUsage(dir, run, typedAt);
    const end = terminalTurnEnd(dir, run, typedAt)?.entry ?? { outcome: "ok" };
    appendEntry(dir, { kind: "turn", run, phase: "end", terminal: true, ...end, ...(usage ? { usage } : {}) });
    return "both";
  }
  return undefined;
}

/**
 * A subagent in the home that waits on something in its terminal (its agent's state is attention
 * or question) is seen by nobody: its thread gets an orange card saying so, with what it asks when
 * its agent says, and Open Terminal on the page. The card closes by itself when the wait ends.
 */
export function noteTerminalWaits(program: string, dir: string, run: string, status: AgentStatus | undefined, now = Date.now()) {
  let waits: Record<string, string> = {};
  try { waits = JSON.parse(fs.readFileSync(waitsFile(program), "utf8")); } catch { /* none yet */ }
  // Only a wait its terminal alone can answer (a permission, a menu): an agent at its prompt whose
  // last words asked something ("question") waits on words, which the page's field gives it. Its
  // answer reaching the page is the post a turn's end asks for (Peter, 2026-12-11: a Kiro thread in
  // its terminal showed its answer as "Kiro asks in its terminal: Här är en lite mer neutral version:").
  const waiting = status?.status === "attention";
  const open = waits[run];
  let changed = false;
  if (waiting && !open && !openCard(readRecord(dir))) {
    const agent = readRuns(dir).find((entry) => entry.id === run)?.agent || "its agent";
    const name = `${agent.replace(/-cli$/, "").charAt(0).toUpperCase()}${agent.replace(/-cli$/, "").slice(1)}`;
    const asks = typeof status.detail === "string" && status.detail.trim() ? `: ${status.detail.trim().slice(0, 300)}` : "";
    const card = `wait-${run}-${now}`;
    appendEntry(dir, { kind: "card", card, ask: "permission", run, terminal: true, text: `${name} asks in its terminal${asks}` });
    waits[run] = card;
    changed = true;
  } else if (!waiting && open) {
    if (openCard(readRecord(dir))?.card === open) appendEntry(dir, { kind: "answer", card: open });
    delete waits[run];
    changed = true;
  }
  if (changed) {
    fs.mkdirSync(path.dirname(waitsFile(program)), { recursive: true });
    fs.writeFileSync(waitsFile(program), `${JSON.stringify(waits)}\n`);
  }
  return waiting;
}

/** An agent's name as people say it: "kiro-cli" is Kiro. */
function agentName(agent: string | undefined) {
  const name = String(agent || "its agent").replace(/-cli$/, "");
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

/** A subagent in its turn that has shown nothing this long gets a notice on its page. */
export const SILENT_MS = 10 * 60 * 1000;
/** A message for a subagent that has not said whether it is at its prompt this long: a notice. */
export const HELD_MS = 60 * 1000;
/** A message its subagent has not begun on this long: the page says so, with why where it is
 *  known (Peter, 2026-12-07: a Kiro that never started showed Working for minutes, and nothing else). */
export const BEGIN_MS = 20 * 1000;

/**
 * The message a record's subagent has not begun on: the first one written (by the user, or the
 * coordinator) after the last turn began, unless a start failed after it, with when its wait began
 * (the end of the turn it waited for, when that came later). Undefined when every message was begun on.
 */
export function unbegunMessage(entries: RecordEntry[]) {
  const lastStart = entries.findLastIndex((entry) => entry.kind === "turn" && entry.phase === "start");
  const after = entries.slice(lastStart + 1);
  const at = after.findIndex((entry) => ((entry.kind === "message" && !entry.rides) || (entry.kind === "answer" && (entry.text || entry.files?.length))) && !entry.steer);
  if (at < 0) return undefined;
  const ends = after.filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.phase === "end");
  if (after.slice(at + 1).some((entry) => entry.kind === "turn" && entry.phase === "end" && ["failed", "interrupted"].includes(entry.outcome as string))) return undefined;
  const message = after[at];
  const since = Math.max(Date.parse(message.at) || 0, Date.parse(ends.at(-1)?.at ?? "") || 0);
  return { message, since };
}

/** Why a message has not reached its subagent's work, in a few words, from where its delivery
 *  stands (its message record, else the queue's note); undefined when nothing says. */
function messageRecord(program: string, message: RecordEntry | undefined): MessageRecord | undefined {
  const id = (message as { delivery?: string } | undefined)?.delivery ?? message?.id;
  try { return id ? JSON.parse(fs.readFileSync(path.join(program, ".run", "messages", `${id}.json`), "utf8")) : undefined; } catch { return undefined; }
}

/** States of a message record that say its agent began on it, though no turn of its was recorded
 *  (its TUI has the session, which the host does not see). */
const BEGUN_STATES = new Set<string | undefined>(["begun", "steered", "acknowledged", "answered"]);

/** Why a pane's agent could not open its session in the view, as its hand-off last said
 *  (acp-handoff.ts status): undefined while it has none, or the view has its session. */
function handoffError(pane: string | undefined) {
  if (!pane) return undefined;
  try {
    const status = JSON.parse(fs.readFileSync(acpHostMetadataPath(acpHostRuntimeTempDir(), pane).replace(/\.json$/, ".status.json"), "utf8"));
    return status?.phase !== "in-view" && typeof status?.error === "string" && status.error.trim() ? status.error.trim().slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

function unbegunCause(program: string, message: RecordEntry | undefined, delivery: Partial<DeliveryNote> | undefined, handoff: string | undefined) {
  // Its agent could not open its session at all: that is why, whatever its queue says.
  if (handoff) return handoff;
  const record = messageRecord(program, message);
  switch (record?.state) {
    case "notTaken": return "it did not take the message up";
    case "delivered": return "it was given the message and has not started on it";
    case "typing": return "the message is being given to it";
    case "undelivered": return "its window went before it was given the message";
    default: break;
  }
  if (!(Number(delivery?.queued) > 0)) return undefined;
  const waiting = String(delivery?.waiting ?? "");
  if (/unknown state/.test(waiting)) return "it has not said that it is ready";
  const status = /is (attention|question), not waiting/.exec(waiting);
  if (status) return "it waits on a question in its terminal";
  const other = /is (\S+), not waiting at its prompt/.exec(waiting);
  if (other) return `it is ${other[1]}`;
  if (/is typing|unsent draft/.test(waiting)) return "someone is typing in its terminal";
  return undefined;
}

function noticesFile(program: string) {
  return path.join(program, ".run", "home-notices.json");
}

function clock(ms: number) {
  return new Date(ms).toTimeString().slice(0, 5);
}

/** What is known of a running subagent when its notices are looked at. */
interface RunSigns {
  agent?: string;
  turnOpen?: boolean;
  /** Its window's last output (ms). */
  activityAt?: number;
  delivery?: Partial<DeliveryNote>;
  /** The wait its provider puts it to. */
  retry?: AgentRetry;
  /** Why its session did not open in the view. */
  handoff?: string;
  screenError?: string;
  ended?: boolean;
}

/**
 * What the page should say about a running subagent nobody sees (M3, problems said in place): it
 * has shown no output for SILENT_MS in its turn, or a message for it is held because its agent
 * does not say whether it is at its prompt (its status hooks do not report). A notice opens once
 * and ends by itself when that stops being so. `activityAt` is its window's last output (ms);
 * `delivery` the supervisor's note of the lines queued for it.
 */
export function noteNotices(program: string, dir: string, run: string, { agent, turnOpen, activityAt, delivery, retry, handoff, screenError = undefined, ended = false }: RunSigns, now = Date.now()) {
  let notices: Record<string, Partial<Record<NoticeReason, string>>> = {};
  try { notices = JSON.parse(fs.readFileSync(noticesFile(program), "utf8")); } catch { /* none yet */ }
  const mine = notices[run] || {};
  const name = agentName(agent);
  const entries = readRecord(dir);
  const card = openCard(entries);
  const wanted: Partial<Record<NoticeReason, { text: string; since: string }>> = {};
  // Silence counts from the turn's start at the earliest: an agent that rested quietly and was just
  // given a message is not silent (a "No output since" line flashed on real use, 2026-12-05).
  const turnAt = Date.parse(entries.filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === run && entry.phase === "start").at(-1)?.at ?? "") || 0;
  activityAt = activityAt ? Math.max(activityAt, turnAt) : activityAt;
  // Its provider makes it wait (a rate limit): said with when it tries again, and no "no output".
  if (turnOpen && retry) {
    wanted.limited = { text: retryText(retry, name), since: new Date(now).toISOString() };
  } else if (turnOpen && !card && activityAt && now - activityAt >= SILENT_MS) {
    wanted.silent = { text: `No output from ${name} since ${clock(activityAt)}`, since: new Date(activityAt).toISOString() };
  }
  // A message it has not begun on for a while, its turn not under way: said with why where known,
  // in place of the page's Working row (which was only the page's own hope).
  // One that waits with its thread for the agent's limit to open again is told by that wait (resume.ts).
  const waits = !turnOpen && !card && openNotice(entries)?.reason !== "resume" ? unbegunMessage(entries) : undefined;
  if (waits && now - waits.since >= BEGIN_MS && !BEGUN_STATES.has(messageRecord(program, waits.message)?.state)) {
    // An error its terminal shows last (Codex out of usage takes the line and answers with it).
    const cause = screenError || unbegunCause(program, waits.message, delivery, handoff);
    wanted.unbegun = { text: `${name} has not begun on the message since ${clock(waits.since)}${cause ? `: ${cause}` : ""}`, since: new Date(waits.since).toISOString() };
  }
  const heldSince = Date.parse(delivery?.waitingSince ?? "");
  if (!card && !wanted.unbegun && Number(delivery?.queued) > 0 && /unknown state/.test(delivery?.waiting ?? "") && now - heldSince >= HELD_MS) {
    wanted.held = { text: `A message waits for ${name}: it has not said whether it is at its prompt since ${clock(heldSince)}`, since: new Date(heldSince).toISOString() };
  }
  // A run that ended keeps none: what it said stands no more.
  if (ended) for (const reason of Object.keys(wanted) as NoticeReason[]) delete wanted[reason];
  let changed = false;
  for (const reason of ["silent", "held", "limited", "unbegun"] as const) {
    const open = mine[reason];
    if (wanted[reason] && !open) {
      const notice = `${reason}-${run}-${now}`;
      appendEntry(dir, { kind: "notice", notice, reason, run, ...wanted[reason] });
      mine[reason] = notice;
      changed = true;
    } else if (!wanted[reason] && open) {
      if (readRecord(dir).some((entry) => entry.kind === "notice" && entry.notice === open && !entry.ended)) {
        appendEntry(dir, { kind: "notice", notice: open, reason, run, text: "", ended: true });
      }
      delete mine[reason];
      changed = true;
    }
  }
  if (changed) {
    if (Object.keys(mine).length) notices[run] = mine; else delete notices[run];
    fs.mkdirSync(path.dirname(noticesFile(program)), { recursive: true });
    fs.writeFileSync(noticesFile(program), `${JSON.stringify(notices)}\n`);
  }
  return Object.keys(wanted);
}

/** A dead pane's last words: the last line it printed before tmux's own. */
function lastWords(pane: string) {
  const screen = runTMux(["capture-pane", "-p", "-J", "-t", pane, "-S", "-40"]) || "";
  const lines = screen.split("\n").map((line) => line.trim()).filter((line) => line && !/^Pane is dead/.test(line));
  // Cut by characters, never through one (an emoji in a shell prompt).
  const last = lines.at(-1);
  return last === undefined ? undefined : Array.from(last).slice(0, 200).join("");
}

/** The lines queued for a pane's agent, as the supervisor last noted them (delivery.ts). */
function deliveryNote(program: string, uuid: string | undefined) {
  if (!uuid) return undefined;
  try { return JSON.parse(fs.readFileSync(path.join(program, ".run", "delivery", `${uuid}.json`), "utf8")); } catch { return undefined; }
}

function toldFile(program: string) {
  return path.join(program, ".run", "told-failures.json");
}

/** Queues a line that wakes an agent, for the thread it is of. */
type Wake = (uuid: string, text: string, summary: string, task: string) => unknown;

/** What a thread's coordinator is told when its subagent stopped unexpectedly in a turn. */
export function failureLine(task: string, why: string | undefined, login = false, { goesOnAt = undefined, trouble = undefined, tries = 0, now = Date.now() }: { goesOnAt?: number; trouble?: Trouble; tries?: number; now?: number } = {}) {
  // Not a failure of the work: nothing goes on, for this thread or any other of the same agent,
  // until the user logs in. Its pane offers the login; the refused turn goes again after it.
  if (login) return `Worker ${task} cannot go on: its agent is not logged in (${why || "its login expired"}). This is no ordinary failure and sending it more work does not help: the user has to log in. Its page says so with Log In, which opens the agent where Enter in its terminal logs it in; the refused turn then goes on by itself in the same session. Tell the user, naming the thread by its title; other threads of the same agent need the same login.`;
  why = why?.replace(/\.$/, "");
  // On something that passes: it goes on by itself, and anything done for it now is refused too.
  if (goesOnAt !== undefined) return `Worker ${task} stopped: ${why || "its agent could not go on"}. It goes on by itself at ${resumeWhen(goesOnAt, now)}, in the same session, and its page says so. Do nothing for it: what you send it waits until then, and closing or starting it again does not help. Other threads of the same agent stop on the same limit and go on by themselves too, one at a time. Tell the user only if the wait changes something for them.`;
  if (trouble?.kind === "usage" || trouble?.kind === "billing") return `Worker ${task} stopped: ${why || "its agent is out of usage"}. It does not go on by itself${trouble.resetsAt ? `: its limit opens again only at ${resumeWhen(Date.parse(trouble.resetsAt), now)}` : tries >= RESUME_TRIES ? `: it has tried ${tries} times` : ""}. Sending it more work does not help. Tell the user, naming the thread by its title; choosing another agent for it on its page lets it go on at once.`;
  if (trouble?.kind === "login") return `Worker ${task} cannot go on: its agent is not logged in (${why || "its login expired"}). Sending it more work does not help: the user has to log in to it, in a terminal. Tell the user, naming the thread by its title; other threads of the same agent need the same login.`;
  return `Worker ${task} stopped unexpectedly in its turn: ${why || "its agent ended"}.${tries >= RESUME_TRIES ? ` It has gone on by itself ${tries} times already and does not again.` : ""} Its page says so in red, and the thread shows as failed until something comes after. Tell the user, naming the thread by its title; their next message in the thread goes on in the same session, or agents send --to ${task} "<what to do>".`;
}

/**
 * A thread's turn that ended interrupted or failed (its agent died, its window went, its start
 * failed) wakes its coordinator once (spec: the coordinator is woken by every failure and decides
 * whether to tell the user). `wake(uuid, text, summary, task)` queues the line.
 */
export function tellFailures(program: string, task: string | undefined, pane: string | undefined, entries: RecordEntry[], wake: Wake | undefined, now = Date.now()) {
  if (!task || !wake) return false;
  const last = entries.filter((entry): entry is TurnEntry => entry.kind === "turn").at(-1);
  if (last?.phase !== "end" || !["interrupted", "failed"].includes(last.outcome as string)) return false;
  let told: Record<string, string> = {};
  try { told = JSON.parse(fs.readFileSync(toldFile(program), "utf8")); } catch { /* none yet */ }
  if (told[last.id]) return false;
  const parent = (pane && runTMux(["show-options", "-p", "-v", "-t", pane, "@agents_parent"])) || COORDINATOR_ADDRESS;
  const failed = standingFailure(entries, readRuns(recordDir(program, task)));
  const goesOnAt = failed && resumesAt(failed, { now });
  wake(parent, failureLine(task, last.why, last.login === true, { goesOnAt, trouble: last.trouble, tries: failed?.tries ?? 0, now }),
    last.login || last.trouble?.kind === "login" ? `Worker ${task} is not logged in` : goesOnAt !== undefined ? `Worker ${task} stopped and goes on by itself at ${resumeWhen(goesOnAt, now)}` : `Worker ${task} stopped unexpectedly`, task);
  told[last.id] = new Date(now).toISOString();
  fs.mkdirSync(path.dirname(toldFile(program)), { recursive: true });
  fs.writeFileSync(toldFile(program), `${JSON.stringify(told)}\n`);
  return true;
}

/** When the agent last wrote its session's file (ms): what it did, not its screen, whose turn timer
 *  ("Working (11m 3s)") is output every second, so a turn whose provider never answers was only
 *  "Working 11m" on its page, never "No output since" (2026-12-22, Codex on a stream that hung).
 *  Undefined when its file is not known. */
function sessionWrittenAt(agent: string | undefined, session: string | undefined) {
  if (!agent || !session) return undefined;
  try {
    const file = sessionFile(agent, session);
    return file ? fs.statSync(file).mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

/** The retry delay a pane's agent waits out now (rate-limit.ts); never fails a tick. */
function retryOf(panePid: string | number, now: number) {
  try { return paneRetry(panePid, { now }); } catch { return undefined; }
}

export function homeTick(program: string, remind: (uuid: string, text: string) => unknown, now = Date.now(), statuses: Map<string, AgentStatus> | undefined = undefined, wake: Wake | undefined = undefined, compact = (pane: string) => promptHosted(pane, "/compact", false), takeOver: ((task: string | undefined, line: string) => unknown) | undefined = undefined, wakeStopped: ((task: string | undefined, line: string) => unknown) | undefined = undefined) {
  let listing: string | undefined;
  try {
    listing = homeWindows(program, `#{window_id}\t#{pane_id}\t#{@agents_task}\t#{${RUN_OPTION}}\t#{pane_dead}\t#{pane_dead_status}\t#{window_activity}\t#{@agents_uuid}\t#{@agents_acp_hosted}\t#{pane_pid}`);
  } catch {
    // tmux does not answer: what runs is looked at the next time, and the supervisor stays for it.
    return 1;
  }
  if (!listing) {
    try { endGoneRuns(program, undefined, new Date(now)); } catch { /* tmux could not say */ }
    return 0;
  }
  let reminded: Record<string, string> = {};
  try { reminded = JSON.parse(fs.readFileSync(remindedFile(program), "utf8")); } catch { /* none yet */ }
  let running = 0;
  for (const line of listing.split("\n")) {
    const [window, pane, windowTask, run, dead, deadStatus, activity, uuid, hosted, panePid] = line.split("\t");
    if (!run) continue;
    const task = windowTask && windowTask !== "coordinator" ? windowTask : undefined;
    const dir = recordDir(program, task);
    // A window whose run its record does not have, or has ended, is no subagent of it: closed.
    const runLine = readRuns(dir).find((entry) => entry.id === run);
    if (!runLine || (runLine.endedAt && dead !== "1")) {
      runTMux(["kill-window", "-t", window]);
      // What was said about it stands no more.
      noteNotices(program, dir, run, { agent: runLine?.agent, ended: true }, now);
      continue;
    }
    let entries = readRecord(dir);
    let turns = entries.filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === run);
    let last = turns.at(-1);
    const agent = readRuns(dir).find((entry) => entry.id === run)?.agent;
    if (dead === "1") {
      // Said on its page with how it ended and the last it printed, in its turn or not: a
      // subagent that ended by itself is something the user may need to know.
      if (!readRuns(dir).find((entry) => entry.id === run)?.endedAt) {
        const status = deadStatus && deadStatus !== "0" ? ` with exit status ${deadStatus}` : "";
        const words = lastWords(pane);
        const why = `${agentName(agent)} ended${status}${words ? `: ${words}` : ""}`;
        // Gone before it began any turn, soon after its start: its start failed, whatever woke it.
        const startFailed = !last && now - (Date.parse(runLine.startedAt) || now) < START_FAILED_MS;
        if (last?.phase === "start") appendEntry(dir, { kind: "turn", run, phase: "end", outcome: "interrupted", why });
        // It ended before it began on the message it was started for (its agent never came up), or
        // on what a thread had for it: a start that failed, said in red on its page with how it
        // ended (Peter, 2026-12-07: the page said Working and listed no agent). Said once: no other
        // run of the same agent starts for what waits (bd-198q).
        else if (readRuns(dir)[0]?.id === run && (startFailed || unbegunMessage(entries))) appendEntry(dir, { kind: "turn", run, phase: "end", outcome: "failed", why: `it could not start${status}${words ? `: ${words}` : ""}` });
        updateRun(dir, run, { endedAt: new Date(now).toISOString(), why: last?.phase === "start" ? `ended in its turn: ${why}` : why, ...(startFailed ? { startFailed: true } : {}) });
        noteNotices(program, dir, run, { agent, ended: true }, now);
      }
      tellFailures(program, task, pane, readRecord(dir).filter((entry) => entry.kind !== "turn" || entry.run === run), wake, now);
      continue;
    }
    tellFailures(program, task, pane, entries.filter((entry) => entry.kind !== "turn" || entry.run === run), wake, now);
    running += 1;
    // What it waits on in its terminal, said on its thread's page.
    // A subagent in its TUI (its host gave the session back, or has none) may wait on a question
    // its agent's hooks never report, such as Kiro's workspace trust before it starts: read from
    // its screen by the rules the app reads a pane by.
    const screenText = hosted !== "1" ? runTMux(["capture-pane", "-p", "-t", pane]) || "" : "";
    const question = hosted !== "1" ? parseTerminalQuestion(screenText) : null;
    // A pane whose host holds the session asks for permission through its host, which puts the
    // card on the page itself: the agent's state then says nothing about its terminal.
    const asked = question ? { status: "attention", detail: question.kind === "menu" ? menuAsks(question.text) : question.text.join(" ") } : hosted === "1" ? undefined : statuses?.get(pane);
    noteTerminalWaits(program, dir, run, asked, now);
    if (hosted !== "1") {
      // Its state and when it was said, read now from the same report: the tick's statuses were
      // read before it typed a line in, and took that line's turn for one already over.
      const state = readAgentStateForPane(pane);
      // Its session, as its hooks name it: no host records one for a subagent in its terminal
      // (Codex on its app-server), and a run without one started afresh at each wake (Peter's
      // Codex threads, 2026-12-21). A /new there moves it on to the new session.
      const session = typeof state?.externalSessionId === "string" ? state.externalSessionId : undefined;
      if (session && sameAgent(state.agent, agent) && runLine.session !== session) updateRun(dir, run, { session });
      const stateAt = state?.state && Number(state.ts) > 0 ? Number(state.ts) * 1000 : undefined;
      let changed: string | undefined = noteTerminalTurns(dir, run, state?.state ?? statuses?.get(pane)?.status, { stateAt, deliveredAt: deliveryNote(program, uuid)?.deliveredAt, ownOnly: liveHost(pane) });
      const open = readRecord(dir).filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === run).at(-1);
      if (open?.phase === "start" && open.terminal && turnOverOnScreen(open, { stateAt, activityAt: Number(activity) * 1000 || undefined, screen: screenText }, now)) {
        // An error it ended on (Codex out of usage) is the turn's failure, said on its page in red
        // and told to the coordinator once (tellFailures); never a quiet stop that a reminder wakes.
        const error = screenErrorLine(screenText);
        appendEntry(dir, error
          ? { kind: "turn", run, phase: "end", outcome: "failed", terminal: true, why: `${agentName(agent)}: ${error}`, trouble: troubleOf(error, now) }
          : { kind: "turn", run, phase: "end", outcome: "stopped", terminal: true, why: "its agent was back at its prompt without saying the turn had ended" });
        changed = "ended";
      }
      if (changed) {
        entries = readRecord(dir);
        turns = entries.filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === run);
        last = turns.at(-1);
      }
    }
    // No output for long in its turn, or a message it cannot be given: said on its page.
    const turnOpen = last?.phase === "start";
    noteNotices(program, dir, run, { agent, turnOpen, activityAt: (turnOpen ? sessionWrittenAt(agent, runLine.session ?? readRuns(dir).find((entry) => entry.id === run)?.session) : undefined) ?? (Number(activity) * 1000 || undefined), delivery: deliveryNote(program, uuid), retry: turnOpen ? retryOf(panePid, now) : undefined, handoff: hosted !== "1" ? handoffError(pane) : undefined, screenError: hosted !== "1" ? screenErrorLine(screenText) : undefined }, now);
    // Switch Now in a turn: the subagent ends once its turn does, so the next message starts the
    // agent the settings name now. One its coordinator closed in a turn rests the same way.
    const afterTurn = readRuns(dir).find((entry) => entry.id === run);
    // A turn that shows no life is not waited on for a handover (turnShowsLife).
    let cut: Extract<RecordEntry, { kind: "message" }> | undefined;
    const cutSessionAt = afterTurn?.switchAfterTurn && last?.phase === "start" ? sessionWrittenAt(afterTurn.agent, afterTurn.session) : undefined;
    if (afterTurn?.switchAfterTurn && last?.phase === "start" && !turnShowsLife(last, { activityAt: Number(activity) * 1000 || undefined, screen: () => runTMux(["capture-pane", "-p", "-t", pane]), sessionAt: cutSessionAt }, now)) {
      cut = unansweredMessage(readRecord(dir), last);
      // The session file is the last real sign: a TUI's turn timer keeps the window busy.
      endSilentTurn(dir, run, cutSessionAt ?? (Number(activity) * 1000 || undefined));
      last = readRecord(dir).filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.run === run).at(-1);
    }
    if (last?.phase !== "start" && (afterTurn?.switchAfterTurn || afterTurn?.restAfterTurn)) {
      endWindow(dir, { window, run, hosted, panePid }, afterTurn.switchAfterTurn ? { why: "switched to another agent" } : { closed: true, why: afterTurn.restAfterTurn }, now);
      running -= 1;
      // The turn it was cut off in had words it never answered (the user's question to a Codex
      // whose provider hung): the agent chosen takes them over now, not at the next wake that may
      // never come (2026-12-22: the page said Stopped under his question, and nothing ran).
      if (cut && takeOver) takeOver(task, `${agentName(afterTurn.agent)} was stopped in its turn when you were chosen, before it answered this. Take it over:\n${cut.text}`);
      continue;
    }
    const resolved = recordState(entries, readRuns(dir), now) === "resolved";
    // Idle counts from its last entry or its start, whichever is later: a subagent started for
    // something that writes no entry (a thread's failure told to the coordinator) is not idle for
    // as long as its record has been quiet. That rested each new coordinator two seconds after its
    // start, and the next notice started another (ten panes in 20 s, 2026-12-05).
    const startedAt = Date.parse(readRuns(dir).find((entry) => entry.id === run)?.startedAt ?? "") || 0;
    const lastAt = Math.max(Date.parse(entries.at(-1)?.at ?? "") || now, startedAt);
    // A thread resolved while its agent finishes its turn (its last post written, its report on
    // the way) rests when that turn ends, not in it: its page said "failed: window closed" on a
    // thread that was done (Peter's real use, 2026-12-05). One that never ends its turn rests after
    // RESOLVED_TURN_MS, its turn said stopped.
    const inTurn = last?.phase === "start";
    const resolvedAt = Date.parse([...entries].reverse().find((entry) => entry.kind === "resolved")?.at ?? "") || now;
    // One started after that was opened by the user (Show Agent on a resolved thread): it rests as
    // any idle agent does. Its tab was gone half a second after the click (2026-12-22).
    const restsResolved = resolved && startedAt <= resolvedAt && (!inTurn || now - resolvedAt >= RESOLVED_TURN_MS);
    // One that asked the user something does not rest, but its cache cools as any other's: it
    // compacts too, and stays (2026-12-22: threads that waited an hour or two for an answer read
    // 190-400k of context cold when it came). The answer carries the question it answers.
    const asks = Boolean(openCard(entries));
    const restIdle = task ? REST_IDLE_MS : COORDINATOR_REST_IDLE_MS;
    // One whose command still runs (a build, a test run) waits for it, as for an answer: its rest
    // would end the command, and the turn its end starts never came (bd-dovn, 2026-12-27). Not for
    // ever: a server or a hung test never ends.
    const idle = !inTurn && now - lastAt >= restIdle;
    const ranUntil = idle && !restsResolved ? backgroundUntil(dir, run, hosted, panePid, now) : 0;
    const waits = ranUntil === now;
    const waited = waits && now - lastAt >= backgroundWaitMs();
    if (restsResolved || (idle && (waits || now - ranUntil >= restIdle))) {
      // It compacts first, while its cache is warm; it rests once that turn has ended and it has
      // been idle again (its next wake then resumes the summary, not it all).
      const mark = path.join(dir, COMPACTING_FILE);
      // A compaction asked for (here or by the page's Compact) is not cut off by the rest: its
      // turn may not have begun yet.
      let compacting: { run?: string; at?: string } | undefined;
      try { compacting = JSON.parse(fs.readFileSync(mark, "utf8")); } catch { compacting = undefined; }
      if (!resolved && compacting?.run === run && now - (Date.parse(compacting.at!) || 0) < COMPACT_WAIT_MS) continue;
      const usedAt = Math.max(Date.parse(last?.at ?? "") || 0, startedAt);
      if (!resolved && now - usedAt < REST_COMPACT_WARM_MS && now - (compactRefused.get(run) ?? -Infinity) >= COMPACT_WAIT_MS && compactsBeforeRest(dir, run, hosted, program, task)) {
        fs.writeFileSync(mark, `${JSON.stringify({ run, at: new Date(now).toISOString(), by: "rest" })}\n`);
        if (compact(pane)) continue;
        compactRefused.set(run, now);
        fs.rmSync(mark, { force: true });
      }
      if (restsResolved || (!asks && (waited || !waits))) {
        if (inTurn) appendEntry(dir, { kind: "turn", run, phase: "end", outcome: "stopped", why: "its thread was resolved" });
        const parent = task ? runTMux(["show-options", "-p", "-v", "-t", pane, "@agents_parent"]) || COORDINATOR_ADDRESS : undefined;
        const stopped = endWindow(dir, { window, run, hosted, panePid }, { why: restsResolved ? "its thread was resolved" : `rested after ${waited ? waitWords() : "30 minutes"} idle` }, now);
        running -= 1;
        // Its work stopped with it: it hears so at once, in its session, and so does its coordinator.
        // A resolved thread's work is over: its record says it.
        if (stopped.length && !restsResolved) {
          if (task && parent) wake?.(parent, stoppedForCoordinator(task, stopped), `Thread ${task} was put to rest with a command running`, task);
          wakeStopped?.(task, stoppedLine(stopped));
        }
        continue;
      }
    }
    // A turn that ended ok with neither a post nor quiet since it began: one short reminder.
    // A turn someone began by writing in its terminal is answered there: no reminder in their way.
    if (last?.phase === "end" && last.outcome === "ok" && !reminded[last.id] && !turns.filter((entry) => entry.phase === "start").at(-1)?.typedThere) {
      const startAt = turns.findLast?.((entry) => entry.phase === "start")?.at ?? turns.filter((entry) => entry.phase === "start").at(-1)?.at;
      // A question for the user (a card) or a report says something too.
      // A permission its agent asked for (or a wait in its terminal) is the agent's own question,
      // not something said to the user: it keeps the reminder.
      // A report is for the coordinator and never shows on the page: a turn that only reported
      // has told the user nothing (Peter, 2026-12-03: a thread's answer and its question for him
      // stayed in its terminal and its report).
      const posted = entries.some((entry) => (entry.kind === "post" || (entry.kind === "card" && entry.ask !== "permission" && !entry.terminal)) && (!startAt || entry.at >= startAt));
      // The turn a reminder began gets none of its own: one reminder, never a chain of them.
      const ends = turns.filter((entry) => entry.phase === "end");
      // Every turn looked at is noted, so it is looked at once; only one that was reminded says so.
      const previous = ends.length > 1 ? reminded[ends[ends.length - 2].id] : undefined;
      const afterReminder = Boolean(previous) && previous !== "checked";
      // A turn the user's own message began is an answer they wait for, also when the turn before
      // this one failed on it and its agent went on from there. The turn before may be an earlier
      // run's: the first wake after a rest answered no message of theirs, and a reminder made a
      // resumed coordinator post again what it had posted before it rested (2026-12-22: a whole
      // extra turn after each rest, in the usage rig and the robustness test alike). A turn that was
      // cut off answered nothing, and an earlier run's counts only when it ended by itself: one
      // stopped there may have been handed over, for this run to answer.
      const answered = (end: TurnEntry) => end.outcome === "ok" || end.outcome === "quiet" || (end.run === run && end.outcome !== "failed" && end.outcome !== "interrupted");
      const answeredUpTo = entries.filter((entry): entry is TurnEntry => entry.kind === "turn" && entry.phase === "end" && answered(entry) && Boolean(startAt) && entry.at < startAt!).at(-1)?.at ?? "";
      const asked = entries.some((entry) => entry.kind === "message" && entry.from === "user" && startAt && entry.at <= startAt && entry.at > answeredUpTo);
      // A thread posts only what is for the user (Peter, 2026-12-16: threads ended every turn by
      // posting their report to him): a turn that only moved the work along owes them nothing. One
      // that reported done or blocked does: the result, or what stops it, is theirs to read.
      const outcome = entries.find((entry) => entry.kind === "report" && entry.state && (!startAt || entry.at >= startAt));
      // The coordinator owes the user an answer only to their own message: a turn a thread's note or
      // report began is that thread's to show, and a reminder of it cost a whole turn of the
      // coordinator's context (6 of a Codex coordinator's 31 turns in an hour, Peter's work Mac,
      // 2026-12-21).
      const owesUser = asked || (Boolean(task) && Boolean(outcome));
      const remindNow = !posted && !afterReminder && owesUser;
      if (remindNow) {
        const uuid = runTMux(["show-options", "-p", "-v", "-t", pane, "@agents_uuid"]);
        if (uuid) remind(uuid, asked
          ? "The user wrote to you and sees nothing of your turn's text: post your answer to them now with `agents post \"<answer>\"`."
          : `You reported ${outcome?.kind === "report" && outcome.state === "blocked" ? "blocked" : "done"}, and the user reads only what you post, never your report. Post ${outcome?.kind === "report" && outcome.state === "blocked" ? "what stops you" : "the result"} for them now with \`agents post "<text>"\`, and ask anything they must decide with \`agents ask --user "<question>"\` (the MCP tool ask with to_user), or end with only "·" if they have it already.`);
      }
      reminded[last.id] = remindNow ? new Date(now).toISOString() : "checked";
      fs.mkdirSync(path.dirname(remindedFile(program)), { recursive: true });
      fs.writeFileSync(remindedFile(program), `${JSON.stringify(keptReminded(reminded))}\n`);
    }
  }
  // Subagents gone without a word (a window closed, a tmux restart) end here too, while no page
  // watches: the supervisor gives what waited for them to the next one (recordOfAddress). After
  // the windows above, whose own end (an exit status, its last words) they say themselves.
  try { endGoneRuns(program, undefined, new Date(now)); } catch { /* tmux could not say */ }
  closeEndedWindows(program);
  return running;
}

export { shellQuote };
