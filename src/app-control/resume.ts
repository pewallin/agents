// A thread or a coordinator whose agent stopped on something that passes goes on by itself once it
// has (Peter, 2026-12-21: "a function that starts again by itself, as Claude does, when the limit
// has run out"). Claude Code does this in its own terminal; here it is any agent, in its terminal
// or in Chat, also after its subagent rested or the machine restarted.
//
// The wait is read from the record alone: its last turn failed, and `trouble` (agent-trouble.ts)
// says on what. Nothing else keeps it, so nothing can lose it, and whatever comes after the failure
// ends it: the user's own words, a new turn, Resolve.
//   usage                 when the agent said its limit opens again, a little after; an hour, two,
//                         three when it did not say. A limit that opens later than RESUME_WITHIN_MS
//                         (a month's quota) is left to the user: the work is old by then.
//   throttled, provider   after 2, 10 and 30 minutes, or when the agent said.
//   anything else         never: waiting does not mend a login, a bill or a model that is not there.
// At most RESUME_TRIES in a row that end in failure; then it is the user's or the coordinator's.
//
// Many stop on one limit at once, and it is one account's: they go on one at a time per agent,
// RESUME_APART_MS apart over all projects, the coordinator first, so the first that is refused again
// says so (a week's limit behind the 5 hours') before the others spend a turn on it.
import fs from "node:fs";
import path from "node:path";
import { normalizeAgentName } from "../agent-registry.js";
import type { TroubleKind } from "../agent-trouble.js";
import { getProductHome } from "../paths.js";
import { runnerOf } from "./runner-threads.js";
import { appendEntry, FOLDER_TRUSTED_MS, folderChangedAt, isThreadDir, openCard, readRecord, readRuns, recordDir, withRecordLock, type RecordEntry, type RunLine } from "./record.js";

/** One name per agent: what its account's limit and its place in the row go by. */
const agentKind = (agent: string): string => normalizeAgentName(agent) ?? agent;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A limit opens on the minute it was said to; its provider's clock may be a little behind. */
export const RESUME_MARGIN_MS = MINUTE;
/** Claude Code in its own terminal goes on by itself then: ours comes only if it did not. */
export const CLAUDE_TERMINAL_MARGIN_MS = 3 * MINUTE;
export const RESUME_WITHIN_MS = 8 * 24 * HOUR;
export const RESUME_TRIES = 3;
export const RESUME_APART_MS = MINUTE;
/** A thread that stopped longer ago than this does not start because its agent was changed. */
export const SWITCH_WITHIN_MS = 24 * HOUR;
/** A supervisor stays for a wait that ends within this; a later one is the app's to start it for. */
export const STAY_MS = 6 * HOUR;

const UNSAID_MS: Partial<Record<TroubleKind, number[]>> = {
  usage: [HOUR, 2 * HOUR, 3 * HOUR],
  throttled: [2 * MINUTE, 10 * MINUTE, 30 * MINUTE],
  provider: [2 * MINUTE, 10 * MINUTE, 30 * MINUTE],
};
/** Trouble that is the agent's own account's or provider's: another agent does not have it. */
const AGENTS_OWN = new Set<TroubleKind>(["usage", "throttled", "provider", "login", "billing"]);

type TurnEntry = Extract<RecordEntry, { kind: "turn" }>;

export interface Failed { end: TurnEntry; at: number; kind: TroubleKind; resetsAt?: number; agent: string; tries: number }

/** The failure a record stands on, while nothing has come after it that takes over: no turn, no word
 *  or answer of the user's, not resolved. What agents and the CLI wrote since does not end it. */
export function standingFailure(entries: RecordEntry[], runs: readonly RunLine[]): Failed | undefined {
  let index = -1;
  entries.forEach((entry, at) => { if (entry.kind === "turn") index = at; });
  const end = entries[index];
  if (end?.kind !== "turn" || end.phase !== "end" || end.outcome !== "failed" || !end.trouble) return undefined;
  const after = entries.slice(index + 1);
  if (after.some((entry) => (entry.kind === "message" && entry.from === "user") || entry.kind === "answer" || entry.kind === "resolved" || entry.kind === "deleted"
    // It went on already: what waits for its turn now is in its queue.
    || (entry.kind === "notice" && entry.resumed))) return undefined;
  const resolve = entries.filter((entry) => entry.kind === "resolved" || entry.kind === "reopened").at(-1);
  // What it asked the user is answered by the user, and that starts it.
  if (resolve?.kind === "resolved" || openCard(entries)) return undefined;
  // Only a subagent the CLI started in the agents' home, which it can start again, and none that was
  // closed or replaced.
  const run = runs.find((candidate) => candidate.id === end.run);
  if (!run?.window || !run.agent || run.closed) return undefined;
  const resetsAt = Date.parse(end.trouble.resetsAt ?? "");
  return { end, at: Date.parse(end.at), kind: end.trouble.kind, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}), agent: agentKind(run.agent), tries: triesSince(entries) };
}

/** How often it went on by itself since a turn last went well or the user last wrote. */
function triesSince(entries: RecordEntry[]): number {
  let tries = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.kind === "notice" && entry.resumed) tries++;
    if (entry.kind === "message" && entry.from === "user") break;
    if (entry.kind === "turn" && entry.phase === "end" && (entry.outcome === "ok" || entry.outcome === "quiet")) break;
  }
  return tries;
}

/** When a standing failure goes on by itself (ms); undefined when it does not. `agent`: the one the
 *  settings name now, another than the one that failed when the user has changed it since. */
export function resumesAt(failed: Failed, options: { agent?: string; now?: number } = {}): number | undefined {
  const now = options.now ?? Date.now();
  if (options.agent && agentKind(options.agent) !== failed.agent) {
    // The user changed the agent: the new one has none of the old one's trouble, and goes on now.
    return AGENTS_OWN.has(failed.kind) && now - failed.at < SWITCH_WITHIN_MS && failed.tries < RESUME_TRIES ? failed.at : undefined;
  }
  const unsaid = UNSAID_MS[failed.kind];
  if (!unsaid || failed.tries >= RESUME_TRIES) return undefined;
  if (failed.resetsAt !== undefined) {
    const margin = failed.agent === "claude" && failed.end.terminal ? CLAUDE_TERMINAL_MARGIN_MS : RESUME_MARGIN_MS;
    return failed.resetsAt - failed.at <= RESUME_WITHIN_MS ? failed.resetsAt + margin : undefined;
  }
  return failed.at + unsaid[Math.min(failed.tries, unsaid.length - 1)];
}

/** Whether what comes from agents waits with a record, until it goes on by itself: while its agent's
 *  limit is used up each would only be refused, one more failed turn on its page, and what waited
 *  for many would start them all at once. The user's own words always go in. */
export function holdsForLimit(program: string, task: string | undefined, agent: string | undefined, now = Date.now()): boolean {
  const failed = look(recordDir(program, task)).failed;
  if (!failed || (failed.kind !== "usage" && failed.kind !== "throttled")) return false;
  return resumesAt(failed, { agent, now }) !== undefined;
}

// ---------------------------------------------------------------- one at a time per agent

interface Slot { /** When one last went on. */ at?: number; /** No one goes on before this: the latest refusal said so. */ until?: number; /** When that refusal came. */ saidAt?: number }

function slotsDir(): string {
  return path.join(getProductHome(), "runtime", "resume");
}

function withSlots<T>(work: (slots: Record<string, Slot>) => T): T {
  const dir = slotsDir();
  return withRecordLock(dir, () => {
    const file = path.join(dir, "slots.json");
    let slots: Record<string, Slot> = {};
    try { slots = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Slot>; } catch { /* none yet */ }
    const before = JSON.stringify(slots);
    const answer = work(slots);
    const after = JSON.stringify(slots);
    if (after !== before) {
      fs.writeFileSync(`${file}.tmp`, `${after}\n`, { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    }
    return answer;
  });
}

// ---------------------------------------------------------------- the supervisor's tick

/** The waits of a project, for whoever looks whether its supervisor should run: ms, soonest first. */
function waitsFile(program: string): string {
  return path.join(program, ".run", "resume.json");
}

/** Starts a project's supervisor when a wait of its is near and none runs: after the machine or the
 *  tmux server started again, or for a wait it did not stay for. The app's streams look (project
 *  watch, project list --watch). A supervisor that lives beat within the minute. */
export function reviveForResume(program: string, ensure: (program: string) => void, now = Date.now()): boolean {
  const next = nextResume(program);
  if (next === undefined || next - now > STAY_MS) return false;
  try {
    const beat = JSON.parse(fs.readFileSync(path.join(program, ".run", "supervisor.json"), "utf8")) as { beatAt?: number };
    if (now - (beat.beatAt ?? 0) < MINUTE) return false;
  } catch { /* none has run */ }
  ensure(program);
  return true;
}

/** When a project's soonest wait ends, by what its supervisor last wrote. */
export function nextResume(program: string): number | undefined {
  try {
    const at = (JSON.parse(fs.readFileSync(waitsFile(program), "utf8")) as { next?: unknown }).next;
    return typeof at === "number" ? at : undefined;
  } catch { return undefined; }
}

const read = new Map<string, { key: string; failed?: Failed; notices: Array<Extract<RecordEntry, { kind: "notice" }>> }>();

function look(dir: string) {
  const key = ["conversation.jsonl", "runs.jsonl"].map((name) => { try { const stat = fs.statSync(path.join(dir, name)); return `${stat.size}:${stat.mtimeMs}`; } catch { return "-"; } }).join("|");
  const known = read.get(dir);
  if (known?.key === key) return known;
  const entries = readRecord(dir);
  const over = new Set(entries.flatMap((entry) => (entry.kind === "notice" && entry.ended ? [entry.notice] : [])));
  const notices = entries.filter((entry): entry is Extract<RecordEntry, { kind: "notice" }> => entry.kind === "notice" && entry.reason === "resume" && !entry.ended && !over.has(entry.notice));
  const found = { key, failed: standingFailure(entries, readRuns(dir)), notices };
  read.set(dir, found);
  return found;
}

/** Per thread folder: whether it is one of this computer's threads, kept while nothing was written there. */
const quiet = new Map<string, { folderAt: number; readAt: number; ours: boolean }>();

/** A thread here with what `look` found; undefined for a folder that is none, or runs elsewhere. */
function lookAt(program: string, task: string, at = Date.now()) {
  const dir = recordDir(program, task);
  const folderAt = folderChangedAt(dir);
  const known = quiet.get(dir);
  const found = read.get(dir);
  if (known && known.folderAt === folderAt && at - known.readAt < FOLDER_TRUSTED_MS && (!known.ours || found)) return known.ours ? { task, dir, ...found! } : undefined;
  const ours = isThreadDir(dir) && !runnerOf(program, task);
  const looked = ours ? look(dir) : undefined;
  quiet.set(dir, { folderAt, readAt: at, ours });
  return looked && { task, dir, ...looked };
}

/** The time a wait ends, with its day when that is another one. */
export const resumeWhen = (ms: number, now = Date.now()): string => {
  const date = new Date(ms);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.getDate()} ${date.toLocaleDateString("en-US", { month: "short" })} ${time}`;
};

/** What the page says under the failure, and the coordinator is told. */
export function resumeText(at: number, now = Date.now()): string {
  return `Goes on by itself at ${resumeWhen(at, now)}`;
}

/** What the agent is told when it goes on. Never the message it failed on again: its session has it. */
export function resumeLine(kind: TroubleKind): string {
  const why = kind === "usage" ? "your usage limit was reached, and it is open again now" : kind === "throttled" ? "your provider held you back" : kind === "provider" ? "your provider did not answer" : "the agent before you could not go on";
  return `Your last turn was cut off: ${why}. Go on with what you were doing in it from where it stopped, without doing again what is done; if it was a message you had not answered, answer it now.`;
}

/**
 * Every tick of a project's supervisor: says on each page that waits when it goes on, takes that
 * back when it no longer stands, and lets the next one go on when its time has come and no other of
 * its agent just did. `resume(task, line)` starts it (or prompts the subagent that still runs) and
 * answers whether it could. A thread on another computer is that computer's to resume. Answers whether a wait is near enough for the supervisor to stay.
 */
export function resumeTick(program: string, { agentOf, resume, now = Date.now(), log = () => undefined }: {
  agentOf: (task?: string) => string | undefined;
  resume: (task: string | undefined, line: string) => boolean;
  now?: number;
  log?: (text: string) => void;
}): { waits: number; stay: boolean } {
  let tasks: string[] = [];
  try { tasks = fs.readdirSync(path.join(program, "tasks")); } catch { /* no threads */ }
  const found = [{ task: undefined as string | undefined, dir: recordDir(program), ...look(recordDir(program)) }, ...tasks.flatMap((task) => lookAt(program, task) ?? [])];
  const waits = found.flatMap((record) => {
    if (!record.failed) return [];
    const agent = agentKind(agentOf(record.task) || record.failed.agent);
    const at = resumesAt(record.failed, { agent, now });
    return at === undefined ? [] : [{ ...record, failed: record.failed, agent, at }];
  }).sort((a, b) => a.failed.at - b.failed.at);

  if (waits.length) {
    withSlots((slots) => {
      // The latest refusal of an agent tells of its account's limit: no other goes on before it opens.
      for (const wait of waits) {
        const slot = (slots[wait.agent] ??= {});
        if (wait.failed.kind === "usage" && wait.agent === wait.failed.agent && wait.failed.resetsAt !== undefined && wait.failed.at > (slot.saidAt ?? 0)) {
          slot.saidAt = wait.failed.at;
          slot.until = wait.failed.resetsAt;
        }
      }
      for (const wait of waits) {
        const slot = slots[wait.agent];
        if (slot.until !== undefined && wait.failed.at < (slot.saidAt ?? 0)) wait.at = Math.max(wait.at, slot.until + RESUME_MARGIN_MS);
      }
      // Each has its place in its agent's row, and its page says that time.
      waits.sort((a, b) => a.at - b.at || Number(Boolean(a.task)) - Number(Boolean(b.task)) || a.failed.at - b.failed.at);
      const last = new Map<string, number>();
      for (const wait of waits) {
        wait.at = Math.max(wait.at, (last.get(wait.agent) ?? slots[wait.agent].at ?? 0) + RESUME_APART_MS);
        last.set(wait.agent, wait.at);
      }
    });
  }

  const gone = new Set<string>();
  for (const wait of waits) {
    if (wait.at > now) continue;
    const mine = withSlots((slots) => {
      const slot = (slots[wait.agent] ??= {});
      if (now - (slot.at ?? 0) < RESUME_APART_MS) return false;
      slot.at = now;
      return true;
    });
    if (!mine) continue;
    gone.add(wait.dir);
    // Noted before it starts: a start that fails counts as a try, so it never goes round and round.
    const notice = wait.notices.at(-1)?.notice ?? `resume-${wait.failed.end.id}`;
    appendEntry(wait.dir, { kind: "notice", notice, reason: "resume", text: "", ended: true, resumed: true });
    const started = resume(wait.task, resumeLine(wait.agent === wait.failed.agent ? wait.failed.kind : "other"));
    log(`${wait.task ?? "the coordinator"} ${started ? "goes" : "could not go"} on by itself after ${wait.failed.kind} trouble`);
  }

  // What each page says: one line while it waits, gone when it does not.
  for (const record of found) {
    if (gone.has(record.dir)) continue;
    const at = waits.find((wait) => wait.dir === record.dir)?.at;
    const said = record.notices.at(-1);
    const until = at === undefined ? undefined : Math.max(at, now);
    if (said && until !== undefined && (at! <= now || Math.abs(Date.parse(said.until ?? "") - until) < MINUTE)) continue;
    for (const notice of record.notices) appendEntry(record.dir, { kind: "notice", notice: notice.notice, reason: "resume", text: "", ended: true });
    if (until !== undefined) appendEntry(record.dir, { kind: "notice", notice: `resume-${now.toString(36)}`, reason: "resume", text: resumeText(until, now), until: new Date(until).toISOString() });
  }

  const left = waits.filter((wait) => !gone.has(wait.dir));
  const next = left.length ? Math.min(...left.map((wait) => wait.at)) : undefined;
  if (next !== nextResume(program)) {
    fs.mkdirSync(path.dirname(waitsFile(program)), { recursive: true });
    if (next === undefined) fs.rmSync(waitsFile(program), { force: true });
    else fs.writeFileSync(waitsFile(program), `${JSON.stringify({ next })}\n`);
  }
  return { waits: left.length, stay: next !== undefined && next - now <= STAY_MS };
}
