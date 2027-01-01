// `agents watch --program <dir>` (threads rework, step 2): the one channel the app subscribes to per
// open project, locally or over SSH. One JSON line each:
//   {type: "state", record, state, line?, title?, resolvedAt?} a record's state and row line, and when
//                                                              a resolved thread was resolved
//   {type: "entry", record, entry}                             a new entry of a record
//   {type: "steps", record, steps?}                            a record's live step list, whole
//   {type: "runs", record, runs}                               its subagents, newest first, whole
//   {type: "meta", record, title?, brief?, createdAt?}         a thread's title, brief and start, at start;
//                                                              its title again when it is renamed (agents title)
//   {type: "report", record, report: {state, line, at}}         what its worker last reported, when it changes
//   {type: "settings", record, settings}                       the agent, model and effort it runs,
//                                                              whole, whenever they change
//   {type: "removed", record}                                  a thread deleted (its folder is gone)
//   {type: "window", record, more}                             with --tail, before a record's first
//                                                              entries: whether older ones are left out
//   {type: "earlier", record, before, entries, more}           older entries the app asked for
// `record` is "coordinator" or a thread's task. It starts with every record's state (and, with
// --entries, every entry so far; with --tail N only about its newest N), then streams what
// changes. A resolved thread is told in short (meta, runs, state: what its row shows) until a client
// asks for its page: a project gathers hundreds, and nobody reads them. --once stops after the start,
// with every record whole. With --tail the app asks for older entries on the
// stream's stdin, one JSON line each: {"earlier": {"record", "before": <entry id>, "limit"?}}.
import fs from "node:fs";
import path from "node:path";
import { findSessionLog, parseSessionLog, readSessionLogMeta, sessionLogMetaPath, sessionLogPath, sessionLogsRoot, sessionLogUpdates, turnTimes, type SessionLogLine } from "../session-log.js";
import { ACP_VIEW_AGENTS, normalizeAgentName } from "../agent-registry.js";
import { EFFORT_LEVELS, agentChoices, approvalLevels, approvalsOf, sessionApprovals, noApprovalsReason, agentOf, agentTakes, effectiveSettings, noEffortReason, noCompactionReason, noteSettings, otherProjects, restCompaction, SCREENERS, threadOwnChoice, workersOwnChoice, workersSettings, type AgentChoices } from "./agent-settings.js";
import { CONVERSATION_FILE, RUNS_FILE, STEPS_FILE, FOLDER_TRUSTED_MS, folderChangedAt, isThreadDir, liveEntries, readRecord, readRecordEnd, readRuns, readSteps, recordDir, recordEarlier, recordPageStart, plainLine, recordState, rowLine, wellFormedJSON, type RecordEntry } from "./record.js";
import { ensureStartMessage } from "./start-message.js";
import { SEEN_FILE, readSeen } from "./seen.js";
import { threadStateOf } from "./thread-state.js";
import { hasRunners, runnerState } from "./runner-threads.js";
import { workUnderWay } from "../record-work.js";
import type { AgentSetting, AllowedRow, RecordSettings } from "../record-settings.js";
import { allowedRows, listsChangedAt } from "../approvals/always.js";
import { takesPassword } from "../approvals/rule.js";

export interface WatchLine {
  type: "state" | "entry" | "steps" | "runs" | "meta" | "settings" | "report" | "host" | "now" | "usage" | "seen" | "runner" | "removed" | "window" | "earlier";
  record: string;
  [key: string]: unknown;
}

export interface Watched { dir: string; size: number; activeRun?: { size: number; run?: { agent: string; session?: string } }; stepsAt: number; runsSize: number; lastID?: string; state?: string; line?: string; settings?: string; settingsKey?: string; reportAt?: number; nowAt?: number; usageAt?: number; seenAt?: number; runner?: string; taskAt?: number; title?: string; stateSize?: number; stateFiles?: string; stateUntil?: number; short?: string; /** Of one told in short: its folder's time when it was last read, and when that was. */ folderAt?: number; readAt?: number }

/** The names the row shows for the agents the CLI knows. */
const AGENT_NAMES: Record<string, string> = { codex: "Codex", claude: "Claude", opencode: "OpenCode", pi: "Pi", copilot: "Copilot", kiro: "Kiro" };

export function agentName(command: string): string {
  const agent = agentOf(command);
  return AGENT_NAMES[agent] ?? (agent ? agent.charAt(0).toUpperCase() + agent.slice(1) : command);
}

/** Each agent's models and efforts, read at most once a minute. */
const choicesRead = new Map<string, { at: number; choices: AgentChoices }>();

function choicesOf(agent: string, now = Date.now()): AgentChoices {
  const key = `${sessionLogsRoot()}\u0000${agent}`;
  const cached = choicesRead.get(key);
  if (cached && now - cached.at < 60_000) return cached.choices;
  const choices = agentChoices(agent);
  choicesRead.set(key, { at: now, choices });
  return choices;
}

/** The approval level a session of the record's has now, as its meta says (the host writes it
 *  as it changes), and when the meta was written. */
function sessionLevel(agent: string, sessionId: string | undefined): { current?: string; at: number } | undefined {
  if (!sessionId) return undefined;
  const log = sessionLogPath(agent, sessionId);
  const current = sessionApprovals(agent, readSessionLogMeta(log)?.opened)?.current;
  return current === undefined ? undefined : { current, at: mtime(sessionLogMetaPath(log)) };
}

function described(choice: { agent: string; model?: string; effort?: string; approvals?: string }, running?: { current?: string; at: number }, chosenAt = 0): AgentSetting {
  // No agent chosen: its page offers the choice, and nothing an agent would take.
  if (!choice.agent) return { agent: "", name: "", takes: { model: false, effort: false } };
  const name = agentName(choice.agent);
  const takes = agentTakes(choice.agent);
  const effortWhy = noEffortReason(choice.agent, choice.model, name);
  // Its levels as its own sessions name them (its chat view's), else as its command takes them.
  const levels = approvalLevels(choice.agent, choicesOf(agentOf(choice.agent)).approvals);
  const approvalsWhy = noApprovalsReason(choice.agent, name);
  // The level it runs with, always said: the one its running session has, unless chosen since
  // (its host sets that on the session from its next turn); else the one chosen, else the one its
  // command gives, else the one its sessions open with.
  const value = (running?.current !== undefined && running.at >= chosenAt ? running.current : undefined)
    ?? choice.approvals ?? approvalsOf(choice.agent) ?? running?.current ?? levels[0]?.value;
  return {
    agent: choice.agent, name, ...(choice.model ? { model: choice.model } : {}), ...(choice.effort ? { effort: choice.effort } : {}),
    takes: { model: takes.model, effort: takes.effort && !effortWhy }, ...(effortWhy ? { effortWhy } : {}),
    ...(levels.length > 0 ? { approvals: { value, levels } } : { approvalsWhy }),
  };
}

/** What each project's agents may always do here, read again only when a list or the password's rule changed. */
const allowedRead = new Map<string, { key: string; rows: AllowedRow[] }>();
const allowedKey = (program: string) => `${takesPassword(program)} ${listsChangedAt()}`;

function allowedOf(program: string): AllowedRow[] {
  const key = allowedKey(program);
  const known = allowedRead.get(program);
  if (known?.key === key) return known.rows;
  const rows = allowedRows(program, takesPassword(program));
  allowedRead.set(program, { key, rows });
  return rows;
}

/** What a record's page shows in the row under its field (Project Agent Settings): the agent,
 *  model and effort it runs and where they come from, the workers' (on the coordinator's page),
 *  the agent that runs now when it is another, and the models and efforts each agent offers. */
export function recordSettings(program: string, record: string, dir: string): RecordSettings {
  const task = record === "coordinator" ? undefined : record;
  const effective = effectiveSettings(program, task);
  const workers = workersSettings(program);
  const choices: Record<string, AgentChoices> = {};
  // The screener's agents too (Claude, Kiro), for its Model row.
  for (const agent of new Set([...ACP_VIEW_AGENTS.map((entry) => entry.agent), agentOf(effective.agent), agentOf(workers.agent), ...SCREENERS])) {
    if (!agent) continue;
    const offered = choicesOf(agent);
    // Until a session of it said which efforts it has, the levels its command takes.
    const effort = offered.effort ?? EFFORT_LEVELS[agent]?.map((value) => ({ value, name: value === "xhigh" ? "Extra High" : value.charAt(0).toUpperCase() + value.slice(1) }));
    if (offered.model || effort) choices[agent] = { ...offered, ...(effort ? { effort } : {}) };
  }
  const run = readRuns(dir).find((entry) => !entry.endedAt);
  // Another agent than the chosen one runs only while it ends the turn it is in (followSettings).
  const running = run?.switchAfterTurn ? { name: agentName(run.agent), switching: true } : undefined;
  // Compact when resting: the record's own or the workers' default, and why its agent cannot
  // (the one running now, as its session said; else the one it would start).
  const rest = restCompaction(program, task);
  const cannot = run ? noCompactionReason(run.agent, agentName(run.agent), run.compacts) : noCompactionReason(effective.agent, agentName(effective.agent));
  const level = run && normalizeAgentName(run.agent) === agentOf(effective.agent) ? sessionLevel(agentOf(effective.agent), run.session) : undefined;
  const chosenAt = Math.max(mtime(path.join(program, "program.json")), task ? mtime(path.join(dir, "task.json")) : 0);
  return {
    ...described(effective, level, chosenAt),
    from: effective.from,
    restCompact: { ...rest, ...(cannot ? { why: cannot } : {}) },
    ...(task ? { follows: !threadOwnChoice(program, task) } : { notes: noteSettings(program), otherProjects: otherProjects(program) }),
    workers: { ...described(workers), follows: !workersOwnChoice(program) },
    ...(running ? { running } : {}),
    allowed: allowedOf(program),
    choices,
  };
}

/** The coordinator's record and every thread's. `still`: a thread known to be one, which has not changed. */
function records(program: string, still: (name: string, dir: string) => boolean = () => false): Array<{ name: string; dir: string; still?: boolean }> {
  const found: Array<{ name: string; dir: string; still?: boolean }> = [{ name: "coordinator", dir: recordDir(program) }];
  try {
    for (const task of fs.readdirSync(path.join(program, "tasks")).sort()) {
      const dir = recordDir(program, task);
      if (still(task, dir)) found.push({ name: task, dir, still: true });
      else if (isThreadDir(dir)) found.push({ name: task, dir });
    }
  } catch { /* no threads yet */ }
  return found;
}


function size(file: string): number {
  try { return fs.statSync(file).size; } catch { return 0; }
}

/** The record's running subagent, read again only when its runs change. */
function readRunsCached(dir: string, watched: Watched): { agent: string; session?: string } | undefined {
  const runsSize = size(path.join(dir, RUNS_FILE));
  if (watched.activeRun?.size !== runsSize) {
    const run = readRuns(dir).find((entry) => !entry.endedAt);
    watched.activeRun = { size: runsSize, run: run ? { agent: run.agent, ...(run.session ? { session: run.session } : {}) } : undefined };
  }
  return watched.activeRun.run;
}

function mtime(file: string): number {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

/** A thread's brief as its page shows it: what its brief says under "## Brief", without the role
 *  line a coordinator may begin it with ("ROLE: worker …"), which is for the agent. */
export function briefOf(dir: string): string | undefined {
  let text: string | undefined;
  try { text = fs.readFileSync(path.join(dir, "brief.md"), "utf8").split(/^## Brief[ \t]*$/m)[1]; } catch { return undefined; }
  return text?.replace(/^\s*ROLE:[^\n]*\n+/i, "").split(/^## How to work here[ \t]*$/m)[0];
}

/** A thread's state: resolved while its task.json says so (markResolved writes it with the
 *  entry; markUnresolved takes it away), done when its worker's report says so and nothing ran
 *  since, else what its record says. */
/** A thread's row line: where its record says it stands, else the line its worker last reported
 *  (a thread from before the threads rework has only that), in plain words. */
function lineOf(dir: string, entries: RecordEntry[]): string | undefined {
  const line = rowLine(entries);
  if (line) return line;
  try {
    const report = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8")) as { line?: unknown };
    return typeof report.line === "string" ? plainLine(report.line) || undefined : undefined;
  } catch {
    return undefined;
  }
}

/** When a thread started (its task.json `createdAt`), which orders Working in Threads. */
function createdOf(dir: string): string | undefined {
  try {
    const at = (JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8")) as { createdAt?: unknown }).createdAt;
    return typeof at === "string" && at ? at : undefined;
  } catch { return undefined; }
}

function titleOf(dir: string): string | undefined {
  try {
    const title = (JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8")) as { title?: unknown }).title;
    return typeof title === "string" && title.trim() ? title.trim() : undefined;
  } catch { return undefined; }
}

/** When a thread was resolved (its task.json `resolved`), while it is. */
function resolvedOf(dir: string): string | undefined {
  try {
    const at = (JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8")) as { resolved?: unknown }).resolved;
    return at ? String(at) : undefined;
  } catch { return undefined; }
}

/** What a resolved thread's short telling is made of: read again only when one of these changes. */
function shortKey(dir: string): string {
  return [mtime(path.join(dir, "task.json")), size(path.join(dir, CONVERSATION_FILE)), size(path.join(dir, RUNS_FILE))].join(" ");
}

/** A resolved thread in short: what its row on Threads and the apps' menus show. */
function shortLines(name: string, dir: string, resolvedAt: string): WatchLine[] {
  const title = titleOf(dir);
  const createdAt = createdOf(dir);
  const line = lineOf(dir, liveEntries(readRecordEnd(dir)));
  const runs = readRuns(dir);
  return [
    { type: "meta", record: name, ...(title ? { title } : {}), ...(createdAt ? { createdAt } : {}) },
    ...(runs.length ? [{ type: "runs" as const, record: name, runs }] : []),
    { type: "state", record: name, state: "resolved", ...(line ? { line } : {}), ...(title ? { title } : {}), resolvedAt },
  ];
}

/** What a watch tells. `asked`: the records a client asked for a page of; with it, a resolved thread
 *  not among them is told in short. */
export interface WatchOptions { entries?: boolean; tail?: number; asked?: ReadonlySet<string> }

/** What changed in the program since `seen`: lines to emit. `seen` is updated in place. */
export function watchStep(program: string, seen: Map<string, Watched>, options: WatchOptions = {}): WatchLine[] {
  const out: WatchLine[] = [];
  // A new project's page opens on its coordinator's start message.
  if (!seen.has("coordinator")) ensureStartMessage(program);
  const look = Date.now();
  // A resolved thread told in short, not asked for since, in whose folder nothing was written.
  const all = records(program, (name, dir) => {
    const known = seen.get(name);
    return known?.short !== undefined && options.asked !== undefined && !options.asked.has(name)
      && look - (known.readAt ?? 0) < FOLDER_TRUSTED_MS && known.folderAt === folderChangedAt(dir);
  });
  const elsewhere = hasRunners(program);
  const allowed = allowedKey(program);
  for (const { name, dir, still } of all) {
    if (still) continue;
    if (options.asked && name !== "coordinator") {
      const known = seen.get(name);
      if (!options.asked.has(name) && (!known || known.short !== undefined || known.taskAt !== mtime(path.join(dir, "task.json")))) {
        // Its time before its files are read: what is written meanwhile is read at the next look.
        const folderAt = folderChangedAt(dir);
        const short = shortKey(dir);
        if (known?.short === short) {
          known.folderAt = folderAt;
          known.readAt = look;
          continue;
        }
        const resolvedAt = resolvedOf(dir);
        if (resolvedAt) {
          seen.set(name, { dir, size: -1, stepsAt: -1, runsSize: -1, short, folderAt, readAt: look });
          out.push(...shortLines(name, dir, resolvedAt));
          continue;
        }
      }
      // Asked for, or open again: told whole, from the start.
      if (known?.short !== undefined) seen.delete(name);
    }
    const first = !seen.has(name);
    const watched = seen.get(name) ?? { dir, size: -1, stepsAt: -1, runsSize: -1 };
    seen.set(name, watched);
    if (first && name !== "coordinator") {
      const brief = briefOf(dir)?.split(/^## How to work here[ \t]*$/m)[0].trim();
      const title = titleOf(dir);
      const createdAt = createdOf(dir);
      out.push({ type: "meta", record: name, ...(title ? { title } : {}), ...(brief ? { brief } : {}), ...(createdAt ? { createdAt } : {}) });
      watched.title = title;
      watched.taskAt = mtime(path.join(dir, "task.json"));
    } else if (name !== "coordinator") {
      // Renamed (`agents title`): its new title, so the Threads page and every page that names it
      // change with it, not only a page opened since.
      const taskAt = mtime(path.join(dir, "task.json"));
      if (taskAt !== watched.taskAt) {
        watched.taskAt = taskAt;
        const title = titleOf(dir);
        if (title && title !== watched.title) {
          out.push({ type: "meta", record: name, title });
          watched.title = title;
        }
      }
    }
    // How far the user has read it (seen.ts), for the page's New line; null: never opened. Before its
    // entries: a page opens where the user stopped reading.
    const seenAt = mtime(path.join(dir, SEEN_FILE));
    if (seenAt !== watched.seenAt) {
      watched.seenAt = seenAt;
      out.push({ type: "seen", record: name, seen: readSeen(dir) ?? null });
    }
    const now = size(path.join(dir, CONVERSATION_FILE));
    let read: RecordEntry[] | undefined;
    if (now !== watched.size) {
      const entries = readRecord(dir);
      read = entries;
      let fresh: RecordEntry[] = first
        ? (options.entries ? entries : [])
        : watched.lastID ? readRecord(dir, { after: watched.lastID }) : entries;
      // Only the newest page of a long record at first; the app asks for older ones (earlier).
      if (first && options.entries && options.tail) {
        const start = recordPageStart(entries, entries.length, options.tail);
        fresh = entries.slice(start);
        out.push({ type: "window", record: name, more: start > 0 });
      }
      for (const entry of fresh) out.push({ type: "entry", record: name, entry });
      watched.lastID = entries.at(-1)?.id ?? watched.lastID;
      watched.size = now;
    }
    // Its state, read again when its record or its runs changed (a subagent that ended ends its
    // turn), its report or task did (a done that stands again), or when time alone changes it (a
    // message nothing began on stops counting as work), or when the other computer it runs on
    // comes or goes.
    const on = elsewhere && name !== "coordinator" ? runnerState(program, name) : undefined;
    const stateFiles = [size(path.join(dir, RUNS_FILE)), mtime(path.join(dir, "report.json")), mtime(path.join(dir, "task.json")), ...(on && !on.connected ? ["away"] : [])].join(" ");
    const clock = Date.now();
    if (first || watched.state === undefined || now !== watched.stateSize || stateFiles !== watched.stateFiles || (watched.stateUntil !== undefined && clock >= watched.stateUntil)) {
      watched.stateSize = now;
      watched.stateFiles = stateFiles;
      // What Delete From Here cut no longer counts for its state or row line (the page gets every
      // entry and leaves the cut out itself, so an Undo brings it back in place).
      const live = liveEntries(read ?? readRecord(dir));
      const runs = readRuns(dir);
      watched.stateUntil = workUnderWay(live, runs, clock, on?.connected === false).until;
      const state = name === "coordinator" ? recordState(live, runs, clock) : threadStateOf(dir, live, runs, clock);
      const line = name === "coordinator" ? undefined : lineOf(dir, live);
      if (first || state !== watched.state || line !== watched.line) {
        out.push({ type: "state", record: name, state, ...(line ? { line } : {}), ...(name !== "coordinator" && titleOf(dir) ? { title: titleOf(dir) } : {}), ...(state === "resolved" && resolvedOf(dir) ? { resolvedAt: resolvedOf(dir) } : {}) });
        watched.state = state;
        watched.line = line;
      }
    }
    // What its subagent does right now (now.json, its host's), for the page's work line.
    const nowAt = mtime(path.join(dir, "now.json"));
    if (nowAt !== watched.nowAt) {
      watched.nowAt = nowAt;
      try {
        const now = JSON.parse(fs.readFileSync(path.join(dir, "now.json"), "utf8")) as { run?: unknown; step?: unknown; at?: unknown };
        if (typeof now.step === "string") out.push({ type: "now", record: name, now: { step: now.step, ...(typeof now.run === "string" ? { run: now.run } : {}), ...(typeof now.at === "string" ? { at: now.at } : {}) } });
      } catch { /* none yet */ }
    }
    // How full its subagent's context is (usage.json, its host's), for the page's warning.
    const usageAt = mtime(path.join(dir, "usage.json"));
    if (usageAt !== watched.usageAt) {
      watched.usageAt = usageAt;
      try {
        const usage = JSON.parse(fs.readFileSync(path.join(dir, "usage.json"), "utf8")) as { run?: unknown; tokens?: unknown; size?: unknown; cost?: { amount?: unknown; currency?: unknown }; at?: unknown };
        const cost = typeof usage.cost?.amount === "number" && typeof usage.cost.currency === "string" ? { amount: usage.cost.amount, currency: usage.cost.currency } : undefined;
        if (typeof usage.tokens === "number") out.push({ type: "usage", record: name, usage: { tokens: usage.tokens, ...(typeof usage.size === "number" ? { size: usage.size } : {}), ...(cost ? { cost } : {}), ...(typeof usage.run === "string" ? { run: usage.run } : {}), ...(typeof usage.at === "string" ? { at: usage.at } : {}) } });
      } catch {
        // Gone (a compaction took it away): the page shows no size until the agent gives one.
        if (usageAt === 0 && !first) out.push({ type: "usage", record: name, usage: null });
      }
    }
    // The other computer it runs on, and whether that is connected (runner-threads.ts).
    if (on) {
      const runner = JSON.stringify({ name: on.name, connected: on.connected, ...(on.since ? { since: on.since } : {}), ...(on.folder ? { folder: on.folder } : {}), ...(on.onlyNo ? { onlyNo: true } : {}) });
      if (runner !== watched.runner) {
        out.push({ type: "runner", record: name, runner: JSON.parse(runner) });
        watched.runner = runner;
      }
    }
    // What its worker last reported (report.json), for the top of its page: also a thread from
    // before the threads rework says where it stands.
    if (name !== "coordinator") {
      const reportAt = mtime(path.join(dir, "report.json"));
      if (reportAt !== watched.reportAt) {
        watched.reportAt = reportAt;
        try {
          const report = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8")) as { state?: unknown; line?: unknown; updatedAt?: unknown };
          if (typeof report.line === "string" && report.line.trim()) {
            out.push({ type: "report", record: name, report: { state: typeof report.state === "string" ? report.state : "progress", line: report.line.trim(), ...(typeof report.updatedAt === "string" ? { at: report.updatedAt } : {}) } });
          }
        } catch { /* no report yet */ }
      }
    }
    // Read again only when what they come from changed, or a minute went (an agent's offer).
    // And when the running session's level changes (its meta, written as it does).
    const running = readRunsCached(dir, watched);
    const settingsKey = [mtime(path.join(program, "program.json")), mtime(path.join(dir, "task.json")), size(path.join(dir, RUNS_FILE)), running?.session ? mtime(sessionLogMetaPath(sessionLogPath(normalizeAgentName(running.agent) ?? running.agent, running.session))) : 0, allowed, Math.floor(Date.now() / 60_000)].join(":");
    if (settingsKey !== watched.settingsKey) {
      watched.settingsKey = settingsKey;
      let settings: string | undefined;
      try { settings = JSON.stringify(recordSettings(program, name, dir)); } catch { settings = undefined; }
      if (settings && settings !== watched.settings) {
        out.push({ type: "settings", record: name, settings: JSON.parse(settings) });
        watched.settings = settings;
      }
    }
    const runsSize = size(path.join(dir, RUNS_FILE));
    if (runsSize !== watched.runsSize) {
      if (!(first && runsSize === 0)) out.push({ type: "runs", record: name, runs: readRuns(dir) });
      watched.runsSize = runsSize;
    }
    const stepsAt = mtime(path.join(dir, STEPS_FILE));
    if (stepsAt !== watched.stepsAt) {
      if (!(first && stepsAt === 0)) {
        const steps = readSteps(dir);
        out.push({ type: "steps", record: name, ...(steps ? { steps } : {}) });
      }
      watched.stepsAt = stepsAt;
    }
  }
  // A thread deleted (Delete Thread…, `agents remove`): its folder is gone, so no page lists it.
  // Only a folder that is really gone counts, never one a failed read of tasks/ missed.
  const listed = new Set(all.map(({ name }) => name));
  for (const [name, watched] of seen) {
    if (listed.has(name) || name === "coordinator" || fs.existsSync(watched.dir)) continue;
    seen.delete(name);
    out.push({ type: "removed", record: name });
  }
  return out;
}

/** What the app asks of a stream on its stdin: older entries of a record, as one line. */
export function watchRequest(program: string, line: string, tail = 120): WatchLine | undefined {
  let request: { earlier?: { record?: unknown; before?: unknown; limit?: unknown } };
  try { request = JSON.parse(line); } catch { return undefined; }
  const earlier = request?.earlier;
  if (!earlier || typeof earlier.record !== "string" || typeof earlier.before !== "string") return undefined;
  const record = earlier.record;
  if (record !== "coordinator" && (record.includes("/") || record.includes("\\") || record.startsWith("."))) return undefined;
  const limit = typeof earlier.limit === "number" && earlier.limit > 0 ? Math.min(Math.floor(earlier.limit), 1000) : tail;
  const page = recordEarlier(readRecord(recordDir(program, record === "coordinator" ? undefined : record)), earlier.before, limit);
  return { type: "earlier", record, before: earlier.before, entries: page.entries, more: page.more };
}

/** What a host does when a client asks for a record's page: from then on it is told whole, and one
 *  told in short is read at once, before the page is answered. */
export function wantRecord(seen: Map<string, Watched>, asked: Set<string>, emit: () => void): (record: string) => void {
  return (record) => {
    if (asked.has(record)) return;
    asked.add(record);
    if (seen.get(record)?.short !== undefined) emit();
  };
}

export async function runWatch(program: string, options: { entries?: boolean; tail?: number; once?: boolean; intervalMs?: number; write?: (line: string) => void; serve?: boolean } = {}): Promise<void> {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  // The stream is the record contract's stdio transport (record-host/contract.ts): its lines put
  // together into pages here too, for a client that asks for a page instead of building its own.
  const { RecordStore } = await import("../record-host/store.js");
  const { RecordSession } = await import("../record-host/session.js");
  const { hello, parseRequest, failed } = await import("../record-host/contract.js");
  const store = new RecordStore(program);
  let host: { publish: (line: Record<string, unknown>) => void } | undefined;
  const send = (line: Record<string, unknown>) => {
    store.take(line);
    host?.publish(line);
    write(wellFormedJSON(line));
  };
  const seen = new Map<string, Watched>();
  const asked = new Set<string>();
  const step: WatchOptions = options.once ? options : { ...options, asked };
  // Well formed, so the app reads every line, also of a record written before its writers were.
  const emit = () => { for (const line of watchStep(program, seen, step)) send(line); };
  const want = wantRecord(seen, asked, emit);
  const session = new RecordSession(program, store, { publish: (line) => write(wellFormedJSON(line)), want });
  write(JSON.stringify(hello(program, session.project())));
  // The pages' own host, on loopback: the bundle, their records, their actions, and the chips'
  // file links and peeks in the project's folder.
  if (options.serve && !options.once) {
    try {
      const folder = JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8")).folder as string | undefined;
      const { startRecordHost } = await import("../record-host/loopback.js");
      const started = await startRecordHost(program, { cwd: folder || process.env.HOME || "/", store, want, publish: (line) => write(wellFormedJSON(line)) });
      host = started;
      send({ type: "host", record: "", url: started.url, token: started.token, cwd: started.cwd });
    } catch { /* the pages draw their links as plain text */ }
  }
  emit();
  if (options.once) return;
  const input = process.stdin;
  // The app holds the stream's stdin open while it reads it: when the app goes, stdin ends and so
  // does the stream (a stream must never outlive its reader). A terminal's stdin is left alone.
  if (!input.isTTY) {
    input.on("end", () => process.exit(0));
    input.on("error", () => process.exit(0));
    // What the app asks for on it: the contract's requests, one JSON line each, and older entries
    // of a record as the app has always asked for them ({"earlier": …}, Windows still does).
    let rest = "";
    input.on("data", (chunk) => {
      const lines = (rest + chunk.toString("utf8")).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let value: unknown;
        try { value = JSON.parse(line); } catch { continue; }
        const request = parseRequest(value);
        if (request) {
          void session.handle(request).then((reply) => write(wellFormedJSON(reply)), (error) => write(wellFormedJSON(failed(request, "failed", String(error)))));
          continue;
        }
        try {
          const answer = watchRequest(program, line, options.tail);
          if (answer) send(answer);
        } catch { /* a record that could not be read: the page keeps what it has */ }
      }
    });
    input.resume();
  }
  process.stdout.on("error", () => process.exit(0));
  const interval = options.intervalMs ?? 300;
  let looks = 0;
  for (;;) {
    if (looks++ % Math.max(1, Math.round(10_000 / interval)) === 0) await keepAgents(program);
    await new Promise((resolve) => setTimeout(resolve, interval));
    emit();
  }
}

/** Subagents gone without a word (a tmux restart) end, and ones that run have their supervisor,
 *  started again when it went (a crash, a kill, an older CLI's that a newer one replaces), so their
 *  turns end on the page and what they asked to be told comes. Whoever follows a project does it at its start and every ten seconds. */
export async function keepAgents(program: string, supervise?: (program: string) => void): Promise<void> {
  const { endGoneRuns, homeHasRuns } = await import("./home.js");
  const { reviveForResume } = await import("./resume.js");
  const start = supervise ?? (await import("./supervisor-control.js")).ensureSupervisor;
  try { endGoneRuns(program); } catch { /* tmux could not say */ }
  const { readWatches } = await import("./watch.js");
  // A reminder or a watch waits for a supervisor too, also after the machine started again.
  try { if (!reviveForResume(program, start) && (homeHasRuns(program) || readWatches(program).length > 0)) start(program); } catch { /* the next look */ }
}

/** keepAgents for a host that may run beside an app of another version (the phone's, a hub): a
 *  supervisor that runs is left alone, or the two would take turns replacing it. */
export async function keepAgentsBesideApp(program: string): Promise<void> {
  await keepAgents(program, (await import("./supervisor-control.js")).superviseBesideApp);
}

/** A project's threads from their records alone (`agents threads --program`): state, row line,
 *  title, when it last changed and when it started, by task. No pane fields. */
export function recordThreads(program: string, now = Date.now()): Array<{ task: string; title?: string; state: string; line?: string; at?: string; createdAt?: string }> {
  return recordThreadStates(program, now).map(({ until: _until, ...thread }) => thread);
}

interface ThreadStanding { task: string; title?: string; state: string; line?: string; at?: string; createdAt?: string; until?: number }
/** Where resolved threads stand, by folder, so that a post in one thread reads no other's record again. */
const resolvedStates = new Map<string, { folderAt: number; readAt: number; state: ThreadStanding }>();
const RESOLVED_STATE_MS = 60_000;

/** recordThreads, each with `until`: when its state changes with time alone (recordWork). */
export function recordThreadStates(program: string, now = Date.now()): ThreadStanding[] {
  return records(program).filter((record) => record.name !== "coordinator").map(({ name, dir }) => {
    // A resolved thread stands as it did while nothing was written in its folder.
    const folderAt = folderChangedAt(dir);
    const known = resolvedStates.get(dir);
    if (known && known.folderAt === folderAt && now - known.readAt < RESOLVED_STATE_MS) return known.state;
    resolvedStates.delete(dir);
    const entries = liveEntries(readRecord(dir));
    const runs = readRuns(dir);
    const line = lineOf(dir, entries);
    const title = titleOf(dir);
    const at = entries.at(-1)?.at;
    const createdAt = createdOf(dir);
    const until = workUnderWay(entries, runs, now).until;
    const state = { task: name, ...(title ? { title } : {}), state: threadStateOf(dir, entries, runs, now), ...(line ? { line } : {}), ...(at ? { at } : {}), ...(createdAt ? { createdAt } : {}), ...(until !== undefined ? { until } : {}) };
    if (state.state === "resolved" && until === undefined) resolvedStates.set(dir, { folderAt, readAt: now, state });
    return state;
  });
}

/** A subagent's transcript as it grows (`agents watch --session <id>`, threads rework, step 4): what
 *  its ACP host logged (session-log.ts) as the ACP view's own updates, so its page draws it as the
 *  view does, read-only. One JSON line each:
 *    {type: "start", session, harness?, cwd?, missing?}       once; missing while no log is there yet
 *    {type: "updates", updates, times, turns, ended}          what is new; times and ended whole
 *  `times` are each prompt's turn start and end; `ended` says the last turn ended. */
export interface SessionWatched { path?: string; offset: number; rest: string; times: SessionLogLine[]; started: boolean }

export function watchSessionStep(sessionId: string, seen: SessionWatched, root?: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (!seen.path) {
    const found = findSessionLog(sessionId, root);
    if (!found) {
      if (!seen.started) out.push({ type: "start", session: sessionId, missing: true });
      seen.started = true;
      return out;
    }
    seen.path = found.path;
  }
  let text = "";
  try {
    const fd = fs.openSync(seen.path, "r");
    try {
      const length = fs.fstatSync(fd).size - seen.offset;
      if (length > 0) {
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, seen.offset);
        seen.offset += length;
        text = buffer.toString("utf8");
      }
    } finally { fs.closeSync(fd); }
  } catch { return out; }
  if (!text) return out;
  const whole = seen.rest + text;
  const cut = whole.lastIndexOf("\n");
  seen.rest = cut < 0 ? whole : whole.slice(cut + 1);
  const lines = cut < 0 ? [] : parseSessionLog(whole.slice(0, cut));
  if (lines.length === 0) return out;
  const start = lines.find((line) => line.kind === "start");
  if (start || !seen.started) {
    out.push({ type: "start", session: sessionId, ...(typeof start?.harness === "string" ? { harness: start.harness } : {}), ...(typeof start?.cwd === "string" ? { cwd: start.cwd } : {}) });
    seen.started = true;
  }
  seen.times.push(...lines.filter((line) => line.kind === "user" || line.kind === "turnEnd"));
  const times = turnTimes(seen.times);
  out.push({ type: "updates", updates: sessionLogUpdates(lines, seen.path), times, ended: times.at(-1)?.endedAt !== undefined });
  return out;
}

export async function runWatchSession(sessionId: string, options: { once?: boolean; intervalMs?: number; write?: (line: string) => void; root?: string } = {}): Promise<void> {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const seen: SessionWatched = { offset: 0, rest: "", times: [], started: false };
  const emit = () => { for (const line of watchSessionStep(sessionId, seen, options.root)) write(wellFormedJSON(line)); };
  emit();
  if (options.once) return;
  if (!process.stdin.isTTY) {
    process.stdin.on("end", () => process.exit(0));
    process.stdin.on("error", () => process.exit(0));
    process.stdin.resume();
  }
  process.stdout.on("error", () => process.exit(0));
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 300));
    emit();
  }
}
