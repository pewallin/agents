// The commands an agent left running when it ended its turn (a build, a test run), and whether it may
// rest while they run. A rest ends the agent's process, and its commands with it: a thread that
// waited for one was put to rest, and nobody was told (bd-dovn, 2026-12-27).
//
// What each agent lets us see:
//   - Claude in Chat says it itself: every live background task, and the turns their end starts
//     (`_claude/sdkMessage`, ClaudeBackground below). Its host writes them to the record's folder.
//   - Any other agent, and Claude in its terminal: the shells its process holds that run a command
//     (commandsUnder), as `ps` lists them. A command that left its agent (`nohup … &`) is in no such
//     list; it is not the agent's any more, and goes on when the agent rests. Neither is seen on
//     Windows, nor work an agent does inside its own process (a subagent in its terminal).
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BACKGROUND_SUMMARY } from "./turn-usage.js";
import { agentExecutable, isShell, processTable, type ProcessTable } from "./app-control/processes.js";

export interface BackgroundTask {
  id: string;
  /** What it is, in the agent's words, or the command itself. */
  what: string;
  /** Since when it runs (ms). */
  since: number;
  /** Its process, where the process table showed it. */
  pid?: number;
  /** A wake-up the agent set for itself, not a command: when it comes next (ms). Its timer lives in
   *  the agent's process, so a rest would take it away. */
  wakesAt?: number;
}

/**
 * How long an idle agent waits for its own commands before it rests anyway. Longer than any build or
 * test run here; a command that never ends (a dev server, a hung test) must not hold its agent for
 * ever. It counts from the agent's last turn, so one that looks after its command keeps it.
 * AGENTS_BACKGROUND_WAIT_MS shortens it for a test by hand.
 */
export function backgroundWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.AGENTS_BACKGROUND_WAIT_MS);
  return Number.isFinite(value) && value >= 1_000 ? value : 3 * 60 * 60_000;
}

/** The limit in words: "3 hours". */
export function waitWords(ms = backgroundWaitMs()): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes % 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  return `${minutes / 60} hour${minutes === 60 ? "" : "s"}`;
}

/** What runs, in a few words: `"npm test"`, `"npm test" and 2 more`. */
export function taskWords(tasks: BackgroundTask[]): string {
  const first = Array.from((tasks[0]?.what ?? "").replace(/\s+/g, " ").trim()).slice(0, 120).join("") || "a command";
  return `"${first}"${tasks.length > 1 ? ` and ${tasks.length - 1} more` : ""}`;
}

/** "background command "npm test" was stopped", "wake-up "look at CI" was lost", for a record. */
export function stoppedWords(tasks: BackgroundTask[]): string {
  const [wakes, commands] = [tasks.filter((task) => task.wakesAt), tasks.filter((task) => !task.wakesAt)];
  return [
    commands.length ? `${commands.length > 1 ? "background commands" : "background command"} ${taskWords(commands)} ${commands.length > 1 ? "were" : "was"} stopped` : "",
    wakes.length ? `${wakes.length > 1 ? "wake-ups" : "wake-up"} ${taskWords(wakes)} ${wakes.length > 1 ? "were" : "was"} lost` : "",
  ].filter(Boolean).join(", and ");
}

/** What the agent itself is told once its commands were stopped. */
export function stoppedLine(tasks: BackgroundTask[], waited = waitWords()): string {
  const command = tasks.some((task) => !task.wakesAt) ? " It did not finish, and no notice of its end comes. Look at what it wrote before you trust or start it again: it may have hung. Something meant to run on (a server) goes in `agents serve`, and a longer wait in `agents watch --cmd`." : "";
  const wake = tasks.some((task) => task.wakesAt) ? " A wake-up you set with your own tools (ScheduleWakeup, CronCreate) ends with your process: set it again with `agents remind`, which comes also while you rest." : "";
  return `Your ${stoppedWords(tasks)}: you had been idle for ${waited} and were put to rest, which ends what you left running.${command}${wake} If your work is done and you do not need it, end this turn with only "·".`;
}

/** What a thread's coordinator is told then. */
export function stoppedForCoordinator(task: string, tasks: BackgroundTask[], waited = waitWords()): string {
  return `Thread ${task} was put to rest after ${waited} idle, with something still under way: its ${stoppedWords(tasks)}. The thread has been woken and told so. Nothing to do unless you wait for that result.`;
}

const FILE = "background.json";

/** The record's list as its host wrote it for `run`, and when it last changed: undefined where no
 *  host says (an agent that does not tell). */
export function readBackground(dir: string, run: string): { tasks: BackgroundTask[]; at: number } | undefined {
  try {
    const kept = JSON.parse(readFileSync(join(dir, FILE), "utf8")) as { run?: unknown; at?: string; tasks?: unknown };
    return kept.run === run && Array.isArray(kept.tasks) ? { tasks: kept.tasks as BackgroundTask[], at: Date.parse(kept.at ?? "") || 0 } : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the list; undefined when the agent is gone, and its commands with it. */
export function writeBackground(dir: string, run: string, tasks: BackgroundTask[] | undefined): void {
  const path = join(dir, FILE);
  if (!tasks) { if (readBackground(dir, run)) rmSync(path, { force: true }); return; }
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ run, at: new Date().toISOString(), tasks })}\n`);
  renameSync(temporary, path);
}

/** What runs a command without being named as an agent: the adapters that drive one over ACP. */
const DRIVES = /(?:^|\/)(?:pi-acp|codex-acp|claude-agent-acp)(?:\s|\/|$)/;
/** A server an agent starts with itself (an MCP server behind `sh -c`) is no command of a turn. */
const STARTS_WITH_AGENT_S = 3;

/** `ps`'s etime ([[dd-]hh:]mm:ss) in seconds. */
export function elapsedSeconds(text: string): number | undefined {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (!match) return undefined;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

function elapsedOf(pids: number[]): Map<number, number> {
  const found = new Map<number, number>();
  if (!pids.length) return found;
  const listed = spawnSync("ps", ["-o", "pid=,etime=", "-p", pids.join(",")], { encoding: "utf8" }).stdout || "";
  for (const line of listed.split("\n")) {
    const [pid, etime] = line.trim().split(/\s+/);
    const seconds = etime ? elapsedSeconds(etime) : undefined;
    if (seconds !== undefined) found.set(Number(pid), seconds);
  }
  return found;
}

/** The command of a shell that runs one (`/bin/zsh -lc 'npm test'`), undefined for any other process. */
function commandOf(entry: { comm: string; args: string }): string | undefined {
  if (!isShell(entry as Parameters<typeof isShell>[0])) return undefined;
  const command = /^\S+(?:\s+-[a-zA-Z]+)*?\s+-[a-zA-Z]*c[a-zA-Z]*\s+([\s\S]+)$/.exec(entry.args)?.[1].trim();
  // Claude Code sets its shell up before the command it was given: `source … && eval '<command>' < /dev/null && …`.
  const given = command && /&& eval '((?:[^']|'\\''|'"'"')*)'/.exec(command)?.[1];
  return given ? given.replace(/'\\''|'"'"'/g, "'") : command;
}

/**
 * The commands that run right under an agent somewhere below `root`: every agent runs a tool's command
 * in a shell of its own. The pane's own shell, above the agent, is none of them, nor what an agent
 * started within its first seconds (STARTS_WITH_AGENT_S).
 */
export function commandsUnder(root: number, { table = processTable(), elapsed = elapsedOf, now = Date.now() }: { table?: ProcessTable; elapsed?: (pids: number[]) => Map<number, number>; now?: number } = {}): BackgroundTask[] {
  const found: Array<{ pid: number; agent: number; what: string }> = [];
  const queue = [root];
  const seen = new Set(queue);
  for (const pid of queue) {
    const entry = table.byPid.get(pid);
    const agent = entry && (agentExecutable(entry) !== undefined || (!isShell(entry) && DRIVES.test(entry.args)));
    for (const child of table.children.get(pid) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      const what = agent ? commandOf(table.byPid.get(child)!) : undefined;
      if (what) found.push({ pid: child, agent: pid, what });
      else queue.push(child);
    }
  }
  if (!found.length) return [];
  const runs = elapsed([...new Set(found.flatMap((one) => [one.pid, one.agent]))]);
  return found.flatMap(({ pid, agent, what }) => {
    const ran = runs.get(pid);
    if (ran === undefined || (runs.get(agent) ?? Infinity) - ran < STARTS_WITH_AGENT_S) return [];
    return [{ id: String(pid), what, since: now - ran * 1000, pid }];
  });
}

/** Ends commands the process table showed, with what they started: one in a group of its own outlives its agent. */
export function endCommands(tasks: BackgroundTask[], table = processTable()): void {
  for (const { pid } of tasks) {
    const entry = pid ? table.byPid.get(pid) : undefined;
    if (!entry) continue;
    try { process.kill(entry.pgid === entry.pid ? -entry.pid : entry.pid, "SIGTERM"); } catch { /* it ended */ }
  }
}

/** A wake-up Claude set, moved or took back with its own tools, as the tool answered it. */
interface WakeAnswer { id?: unknown; nextFireAt?: unknown; recurring?: unknown; scheduledFor?: unknown; stopped?: unknown }
/** /loop has one wake-up at a time: a new one takes the last one's place. */
const LOOP_WAKE = "loop";

type Line = { id?: unknown; method?: string; params?: Record<string, unknown> };

/** What Claude Code is asked to pass on beside ACP, which has no word for either. */
const PASSED_ON = [
  { type: "system", subtype: "background_tasks_changed" },
  { type: "system", subtype: "task_notification" },
  { type: "system", subtype: "session_state_changed" },
  { type: "result" },
];
/** The main agent at work: it writes, thinks or takes a step. */
const WORK = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call"]);

/**
 * Claude's background tasks, and the turns it starts by itself when one ends: ACP has neither, so
 * such a turn was in no record and its thread looked idle while it worked. The adapter passes
 * Claude Code's own messages on when a session is opened with `emitRawSDKMessages`; they stop here.
 */
export class ClaudeBackground {
  private readonly prompts = new Set<string>();
  private running = false;
  private own = false;
  private cancelled = false;
  private notified: string | undefined;
  private tasks: BackgroundTask[] = [];
  private readonly wakes = new Map<string, BackgroundTask & { recurring: boolean }>();
  /** What each call of a wake-up tool asked for, until it is answered: the words for it. */
  private readonly asked = new Map<string, string>();

  constructor(private readonly heard: {
    onTasks: (sessionId: string, tasks: BackgroundTask[]) => void;
    /** `why`: what Claude was told ("Background command "npm test" completed (exit code 0)"). */
    onTurnStart: (sessionId: string, why: string) => void;
    onTurnEnd: (sessionId: string, stopReason: string) => void;
  }) {}

  /** A line on its way to the agent, as it is to get it. */
  clientLine(line: string): string {
    const message = parse(line);
    if (!message) return line;
    if (message.method === "session/prompt" && message.id !== undefined) {
      // A prompt joins the turn under way: from here on it is that prompt's.
      this.endOwn(String(message.params?.sessionId), "end_turn");
      this.prompts.add(String(message.id));
    } else if (message.method === "session/cancel" && this.own) {
      this.cancelled = true;
    } else if (message.method === "session/new" || message.method === "session/load" || message.method === "session/resume") {
      const meta = (message.params?._meta ?? {}) as { claudeCode?: Record<string, unknown> };
      return JSON.stringify({ ...message, params: { ...message.params, _meta: { ...meta, claudeCode: { ...meta.claudeCode, emitRawSDKMessages: PASSED_ON } } } });
    }
    return line;
  }

  /** What it waits for: its commands, and the wake-ups it set. One that has come is over, one that
   *  comes again and again is not. */
  private tell(sessionId: string): void {
    this.heard.onTasks(sessionId, [...this.tasks, ...[...this.wakes.values()].map(({ recurring: _, ...wake }) => wake)]);
  }

  private dropCome(sessionId: string, now = Date.now()): void {
    const come = [...this.wakes].filter(([, wake]) => !wake.recurring && wake.wakesAt! <= now);
    for (const [key] of come) this.wakes.delete(key);
    if (come.length) this.tell(sessionId);
  }

  private noteWake(sessionId: string, update: { toolCallId?: unknown; rawInput?: unknown; _meta?: { claudeCode?: { toolName?: unknown; toolResponse?: unknown } } }): void {
    const tool = update._meta?.claudeCode?.toolName;
    if (tool !== "ScheduleWakeup" && tool !== "CronCreate" && tool !== "CronDelete") return;
    const call = String(update.toolCallId);
    const input = (update.rawInput ?? {}) as { prompt?: unknown; reason?: unknown };
    const words = [input.reason, input.prompt].find((text) => typeof text === "string" && text.trim());
    if (words) this.asked.set(call, String(words));
    const answer = update._meta?.claudeCode?.toolResponse as WakeAnswer | undefined;
    if (!answer || typeof answer !== "object") return;
    const what = this.asked.get(call) ?? "";
    this.asked.delete(call);
    const key = tool === "ScheduleWakeup" ? LOOP_WAKE : String(answer.id);
    const at = Number(tool === "ScheduleWakeup" ? answer.scheduledFor : answer.nextFireAt);
    if (tool === "CronDelete" || answer.stopped) this.wakes.delete(key);
    else if (at > 0) this.wakes.set(key, { id: key, what, since: Date.now(), wakesAt: at, recurring: answer.recurring === true });
    else return;
    this.tell(sessionId);
  }

  /** A line from the agent; undefined when it is only for this. */
  agentLine(line: string): string | undefined {
    const message = parse(line);
    if (!message) return line;
    if (message.method === undefined) {
      if (message.id !== undefined) this.prompts.delete(String(message.id));
      return line;
    }
    const sessionId = String(message.params?.sessionId ?? "");
    if (message.method === "session/update") {
      const update = message.params?.update as { sessionUpdate?: string; toolCallId?: unknown; rawInput?: unknown; _meta?: { claudeCode?: { parentToolUseId?: unknown; toolName?: unknown; toolResponse?: unknown } } } | undefined;
      if (update) this.noteWake(sessionId, update);
      if (this.running && !this.own && this.prompts.size === 0 && WORK.has(update?.sessionUpdate ?? "") && !update?._meta?.claudeCode?.parentToolUseId) {
        this.own = true;
        this.cancelled = false;
        this.heard.onTurnStart(sessionId, this.notified ? `${BACKGROUND_SUMMARY} ended: ${this.notified}` : "It went on by itself");
        this.notified = undefined;
      }
      return line;
    }
    if (message.method !== "_claude/sdkMessage") return line;
    const said = (message.params?.message ?? {}) as { type?: string; subtype?: string; state?: string; summary?: unknown; tasks?: Array<{ task_id?: unknown; description?: unknown; start_time?: unknown; ambient?: boolean }> };
    if (said.subtype === "background_tasks_changed" && Array.isArray(said.tasks)) {
      this.tasks = said.tasks.filter((task) => !task.ambient).map((task) => ({
        id: String(task.task_id), what: String(task.description ?? ""), since: Number(task.start_time) || Date.now(),
      }));
      this.tell(sessionId);
    } else if (said.subtype === "task_notification") {
      if (typeof said.summary === "string") this.notified = said.summary;
    } else if (said.subtype === "session_state_changed") {
      this.running = said.state !== "idle";
      this.dropCome(sessionId);
      if (!this.running) this.endOwn(sessionId, this.cancelled ? "cancelled" : "end_turn");
    } else if (said.type === "result") {
      this.endOwn(sessionId, this.cancelled ? "cancelled" : "end_turn");
    }
    return undefined;
  }

  private endOwn(sessionId: string, stopReason: string): void {
    if (!this.own) return;
    this.own = false;
    this.heard.onTurnEnd(sessionId, stopReason);
  }
}

function parse(line: string): Line | undefined {
  try { return JSON.parse(line) as Line; } catch { return undefined; }
}
