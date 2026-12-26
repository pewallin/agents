// `agents project list` (remote projects, 2026-12-13): the projects of this computer as the app's
// picker lists them, so an app on another computer sees them over SSH, also those whose pages are
// not open there. One JSON object:
//   {projects: [{program, name, folder, created?, archived?, color?, icon?, state, needsYou}]}
// `state` is where the project stands as a whole, from its records alone: "needs-you" while its
// coordinator or one of its threads waits on the user (a card, a failure, a blocked report),
// "working" while one of them works, else "idle". `needsYou` counts those that wait.
// With --watch it prints {type: "projects", projects} at the start and again whenever that list
// changes, and ends when its stdin does (the app holds it open), like `agents project watch`.
// `titles` (a project with threads) changes when one of its threads is renamed (agents title),
// so the app reads its threads again and names them anew where it lists them.
// `agents` are the project's subagents, newest first, at most AGENTS_LISTED: the real agent
// sessions behind its coordinator and its threads, which run in its hidden agents' home, so the
// app's Conversations lists them under "Started by agents" (Peter, 2026-12-16). Each is
//   {run, task?, title?, agent, session?, ordinal, startedAt, endedAt?}
// with no task for the coordinator's, the thread's title, and `ordinal` its place among its
// record's subagents (1 for the first); one without `endedAt` still runs.
// `agents project icon --program <dir> [--color <c>] [--letter <l> | --nerd <name>]` gives a
// project the symbol the user chose from another computer: a field not given is the default.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getProgramsDir } from "../paths.js";
import { CONVERSATION_FILE, FOLDER_TRUSTED_MS, folderChangedAt, isThreadDir, liveEntries, readRecord, readRuns, recordDir, recordState, RUNS_FILE, wellFormedJSON } from "./record.js";
import { recordThreads, recordThreadStates } from "./record-watch.js";
import { workUnderWay } from "../record-work.js";

export interface ListedProject {
  program: string;
  name: string;
  folder: string;
  created?: string;
  archived?: boolean;
  color?: string;
  icon?: { letter?: string; nerd?: string };
  state: "needs-you" | "working" | "idle";
  needsYou: number;
  titles?: string;
  agents?: ListedAgent[];
}

/** One of a project's subagents: an agent session its coordinator or one of its threads ran. */
export interface ListedAgent {
  run: string;
  task?: string;
  title?: string;
  agent: string;
  session?: string;
  ordinal: number;
  startedAt: string;
  endedAt?: string;
}

/** How many of a project's subagents the list carries: the newest. */
export const AGENTS_LISTED = 20;

function stamp(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return "-";
  }
}

/** Each thread's part of its project's signature, kept while nothing was written in its folder. */
const threadParts = new Map<string, { folderAt: number; readAt: number; parts: string[] }>();

function threadSignature(dir: string, task: string, now = Date.now()): string[] {
  const folderAt = folderChangedAt(dir);
  const known = threadParts.get(dir);
  if (known && known.folderAt === folderAt && now - known.readAt < FOLDER_TRUSTED_MS) return known.parts;
  const parts = isThreadDir(dir) ? [task, stamp(path.join(dir, CONVERSATION_FILE)), stamp(path.join(dir, "report.json")), stamp(path.join(dir, "task.json")), stamp(path.join(dir, RUNS_FILE))] : [];
  threadParts.set(dir, { folderAt, readAt: now, parts });
  return parts;
}

/** What a project's state is read from: its record files' sizes and times. Read again only when
 *  this changes, so a watch that looks every second reads no record that did not change. */
function signature(program: string): string {
  const parts = [stamp(path.join(program, "program.json")), stamp(path.join(recordDir(program), CONVERSATION_FILE)), stamp(path.join(recordDir(program), RUNS_FILE))];
  let tasks: string[] = [];
  try { tasks = fs.readdirSync(path.join(program, "tasks")).sort(); } catch { /* no threads yet */ }
  for (const task of tasks) {
    parts.push(...threadSignature(recordDir(program, task), task));
  }
  return parts.join("|");
}

type ProjectState = { state: ListedProject["state"]; needsYou: number; titles?: string; agents?: ListedAgent[] };

/** projectState, and when it changes with time alone (recordWork's until), if it does. */
function projectStateUntil(program: string, now = Date.now()): { state: ProjectState; until?: number } {
  let needsYou = 0;
  let working = false;
  const entries = liveEntries(readRecord(recordDir(program)));
  const runs = readRuns(recordDir(program));
  const coordinator = recordState(entries, runs, now);
  if (coordinator === "needs-you" || coordinator === "failed") needsYou++;
  if (coordinator === "working") working = true;
  const threadStates = recordThreadStates(program, now);
  const untils = [workUnderWay(entries, runs, now).until, ...threadStates.map((thread) => thread.until)].filter((at): at is number => at !== undefined);
  const threads = threadStates.map(({ until: _until, ...thread }) => thread);
  for (const thread of threads) {
    // A blocked thread is its coordinator's to unblock (it is woken by the report), not the user's:
    // it may wait on another thread or on the coordinator. The coordinator asks the user when only
    // they can help, and that question is what counts here.
    if (thread.state === "needs-you" || thread.state === "failed") needsYou++;
    if (thread.state === "working") working = true;
  }
  // Short, and the same while no thread is renamed: what changes is all the app needs to know.
  const titles = threads.length > 0
    ? crypto.createHash("sha1").update(threads.map((thread) => `${thread.task}\t${thread.title ?? ""}`).join("\n")).digest("hex").slice(0, 12)
    : undefined;
  const agents = projectAgents(program, threads);
  return {
    state: { state: needsYou > 0 ? "needs-you" : working ? "working" : "idle", needsYou, ...(titles ? { titles } : {}), ...(agents.length > 0 ? { agents } : {}) },
    ...(untils.length ? { until: Math.min(...untils) } : {}),
  };
}

/** The project's subagents from its records' runs, newest first, at most AGENTS_LISTED. */
export function projectAgents(program: string, threads: Array<{ task: string; title?: string }> = recordThreads(program)): ListedAgent[] {
  const all: ListedAgent[] = [];
  const add = (dir: string, task?: string, title?: string) => {
    let runs;
    try { runs = readRuns(dir); } catch { return; }
    // readRuns is newest first: the first is the last to start.
    runs.forEach((run, index) => {
      if (!run.startedAt || !run.agent) return;
      all.push({
        run: run.id,
        ...(task ? { task } : {}),
        ...(title ? { title } : {}),
        agent: run.agent,
        ...(run.session ? { session: run.session } : {}),
        ordinal: runs.length - index,
        startedAt: run.startedAt,
        ...(run.endedAt ? { endedAt: run.endedAt } : {}),
      });
    });
  };
  add(recordDir(program));
  for (const thread of threads) add(recordDir(program, thread.task), thread.task, thread.title);
  return all.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).slice(0, AGENTS_LISTED);
}

const read = new Map<string, { signature: string; state: ProjectState; until?: number }>();

/** Every project of this computer, in the order made. One without a folder is no project (a
 *  coordinator from before projects), as the app reads them. */
export function listProjects(dir = getProgramsDir()): ListedProject[] {
  let entries: string[] = [];
  try { entries = fs.readdirSync(dir); } catch { return []; }
  return entries.flatMap((entry) => listedProject(path.join(dir, entry)) ?? [])
    .sort((a, b) => (a.created ?? "").localeCompare(b.created ?? "") || a.program.localeCompare(b.program));
}

/** One project as the list has it; undefined for a folder that is none. */
export function listedProject(program: string): ListedProject | undefined {
  let record: Record<string, unknown>;
  try { record = JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8")); } catch { return undefined; }
  const folder = typeof record.folder === "string" ? record.folder : "";
  if (!folder) return undefined;
  const given = typeof record.name === "string" ? record.name.trim() : "";
  const sig = signature(program);
  let known = read.get(program);
  const now = Date.now();
  if (!known || known.signature !== sig || (known.until !== undefined && now >= known.until)) {
    let state: ProjectState = { state: "idle", needsYou: 0 };
    let until: number | undefined;
    try { ({ state, until } = projectStateUntil(program, now)); } catch { /* a record that could not be read: idle */ }
    known = { signature: sig, state, ...(until !== undefined ? { until } : {}) };
    read.set(program, known);
  }
  const icon = record.icon && typeof record.icon === "object" ? record.icon as Record<string, unknown> : undefined;
  const letter = typeof icon?.letter === "string" && icon.letter ? icon.letter : undefined;
  const nerd = typeof icon?.nerd === "string" && icon.nerd ? icon.nerd : undefined;
  return {
    program,
    name: given || path.basename(program),
    folder,
    ...(typeof record.created === "string" && record.created ? { created: record.created } : {}),
    ...(record.archived === true ? { archived: true } : {}),
    ...(typeof record.color === "string" && record.color ? { color: record.color } : {}),
    ...(nerd ? { icon: { nerd } } : letter ? { icon: { letter } } : {}),
    ...known.state,
  };
}

export async function runProjectList(options: { watch?: boolean; intervalMs?: number; dir?: string; write?: (line: string) => void } = {}): Promise<void> {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  if (!options.watch) {
    write(wellFormedJSON({ projects: listProjects(options.dir) }));
    return;
  }
  if (!process.stdin.isTTY) {
    process.stdin.on("end", () => process.exit(0));
    process.stdin.on("error", () => process.exit(0));
    process.stdin.resume();
  }
  process.stdout.on("error", () => process.exit(0));
  let last = "";
  // A project whose agents wait for their limit to open again goes on also when no page of its is
  // open, and after the machine started again.
  const { reviveForResume } = await import("./resume.js");
  const { ensureSupervisor } = await import("./supervisor-control.js");
  let lookedAt = 0;
  for (;;) {
    const projects = listProjects(options.dir);
    if (Date.now() - lookedAt >= 10_000) {
      lookedAt = Date.now();
      for (const { program } of projects) try { reviveForResume(program, ensureSupervisor); } catch { /* the next look */ }
    }
    const line = wellFormedJSON({ type: "projects", projects });
    if (line !== last) {
      write(line);
      last = line;
    }
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 1000));
  }
}

/** `agents project icon`: the project's colour and letter or glyph, as the app's sheet chose. */
export function setProjectIcon(program: string, choice: { color?: string; letter?: string; nerd?: string }, dir = getProgramsDir()): { ok: true } | { ok: false; error: string } {
  const resolved = path.resolve(program);
  if (path.dirname(resolved) !== path.resolve(dir)) return { ok: false, error: `${program} is not a project of this computer.` };
  const file = path.join(resolved, "program.json");
  let record: Record<string, unknown>;
  try { record = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { ok: false, error: `${program} has no project record.` }; }
  if (choice.color) record.color = choice.color;
  else delete record.color;
  if (choice.nerd) record.icon = { nerd: choice.nerd };
  else if (choice.letter) record.icon = { letter: [...choice.letter][0] };
  else delete record.icon;
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(temporary, file);
  return { ok: true };
}
