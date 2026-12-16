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
// `agents project icon --program <dir> [--color <c>] [--letter <l> | --nerd <name>]` gives a
// project the symbol the user chose from another computer: a field not given is the default.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getProgramsDir } from "../paths.js";
import { CONVERSATION_FILE, isThreadDir, liveEntries, readRecord, recordDir, recordState, wellFormedJSON } from "./record.js";
import { recordThreads } from "./record-watch.js";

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
}

function stamp(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return "-";
  }
}

/** What a project's state is read from: its record files' sizes and times. Read again only when
 *  this changes, so a watch that looks every second reads no record that did not change. */
function signature(program: string): string {
  const parts = [stamp(path.join(program, "program.json")), stamp(path.join(recordDir(program), CONVERSATION_FILE))];
  let tasks: string[] = [];
  try { tasks = fs.readdirSync(path.join(program, "tasks")).sort(); } catch { /* no threads yet */ }
  for (const task of tasks) {
    const dir = recordDir(program, task);
    if (!isThreadDir(dir)) continue;
    parts.push(task, stamp(path.join(dir, CONVERSATION_FILE)), stamp(path.join(dir, "report.json")), stamp(path.join(dir, "task.json")));
  }
  return parts.join("|");
}

type ProjectState = { state: ListedProject["state"]; needsYou: number; titles?: string };

/** Where the project stands from its records: the coordinator's and every thread's. */
export function projectState(program: string): ProjectState {
  let needsYou = 0;
  let working = false;
  const coordinator = recordState(liveEntries(readRecord(recordDir(program))));
  if (coordinator === "needs-you" || coordinator === "failed") needsYou++;
  if (coordinator === "working") working = true;
  const threads = recordThreads(program);
  for (const thread of threads) {
    if (thread.state === "needs-you" || thread.state === "failed" || thread.state === "blocked") needsYou++;
    if (thread.state === "working") working = true;
  }
  // Short, and the same while no thread is renamed: what changes is all the app needs to know.
  const titles = threads.length > 0
    ? crypto.createHash("sha1").update(threads.map((thread) => `${thread.task}\t${thread.title ?? ""}`).join("\n")).digest("hex").slice(0, 12)
    : undefined;
  return { state: needsYou > 0 ? "needs-you" : working ? "working" : "idle", needsYou, ...(titles ? { titles } : {}) };
}

const read = new Map<string, { signature: string; state: ProjectState }>();

/** Every project of this computer, in the order made. One without a folder is no project (a
 *  coordinator from before projects), as the app reads them. */
export function listProjects(dir = getProgramsDir()): ListedProject[] {
  let entries: string[] = [];
  try { entries = fs.readdirSync(dir); } catch { return []; }
  const projects: ListedProject[] = [];
  for (const entry of entries) {
    const program = path.join(dir, entry);
    let record: Record<string, unknown>;
    try { record = JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8")); } catch { continue; }
    const folder = typeof record.folder === "string" ? record.folder : "";
    if (!folder) continue;
    const given = typeof record.name === "string" ? record.name.trim() : "";
    const sig = signature(program);
    let known = read.get(program);
    if (!known || known.signature !== sig) {
      let state: ProjectState = { state: "idle", needsYou: 0 };
      try { state = projectState(program); } catch { /* a record that could not be read: idle */ }
      known = { signature: sig, state };
      read.set(program, known);
    }
    const icon = record.icon && typeof record.icon === "object" ? record.icon as Record<string, unknown> : undefined;
    const letter = typeof icon?.letter === "string" && icon.letter ? icon.letter : undefined;
    const nerd = typeof icon?.nerd === "string" && icon.nerd ? icon.nerd : undefined;
    projects.push({
      program,
      name: given || entry,
      folder,
      ...(typeof record.created === "string" && record.created ? { created: record.created } : {}),
      ...(record.archived === true ? { archived: true } : {}),
      ...(typeof record.color === "string" && record.color ? { color: record.color } : {}),
      ...(nerd ? { icon: { nerd } } : letter ? { icon: { letter } } : {}),
      ...known.state,
    });
  }
  return projects.sort((a, b) => (a.created ?? "").localeCompare(b.created ?? "") || a.program.localeCompare(b.program));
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
  for (;;) {
    const line = wellFormedJSON({ type: "projects", projects: listProjects(options.dir) });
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
