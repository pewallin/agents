// Programs (a coordinator's folder), tasks and the panes that coordinate.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { runtimeDirectory } from "./app-socket.js";
import { sharedCLIPath } from "./briefs.js";
import { withLock } from "./file-lock.js";
import { fail } from "./output.js";
import { failIfTMuxUnreachable, localPaneRef, paneIDFromRef, resolveLocalSourcePane, runTMux, runTMuxRequired, setPaneOption, tmuxPaneOption } from "./panes.js";
import { paneRunsAgent } from "./processes.js";
import { TMUX_EVENT_LOG, getProgramsDir } from "../paths.js";
import type { CommandParams, PaneRecord, ProgramMeta, ProjectFolder, TaskPaths } from "./types.js";

// Without tmux (a restart, a server that does not answer) the list is empty, or with `strict`
// undefined: to the supervisor an unanswered list is not a list of no panes.
export function coordinationPaneRecords(): PaneRecord[];
export function coordinationPaneRecords(options: { strict: true }): PaneRecord[] | undefined;
export function coordinationPaneRecords(options: { strict?: boolean } = {}): PaneRecord[] | undefined {
  const output = runTMux([
    "list-panes",
    "-a",
    "-F",
    [
      "#{pane_id}",
      "#{session_name}",
      "#{session_id}",
      "#{window_id}",
      "#{@agents_uuid}",
      "#{@agents_parent}",
      "#{@agents_task}",
      "#{@agents_role}",
      "#{@agents_program}",
      "#{@agents_report_state}",
      "#{@agents_report_at}",
      "#{@agents_tab_of}",
      "#{pane_current_command}",
      "#{pane_in_mode}",
      "#{pane_dead}",
      "#{window_name}",
      "#{pane_pid}",
      "#{@agents_title}",
    ].join("\t"),
  ]);
  if (output === undefined) return options.strict ? undefined : [];
  if (!output) return [];
  const byPane = new Map<string, PaneRecord>();
  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    const [paneID, sessionName, sessionID, windowID, uuid, parent, task, role, program, reportState, reportAt, tabOf, currentCommand, inMode, dead, windowName, panePid, title] = line.split("\t");
    const record: PaneRecord = {
      paneID, sessionName, sessionID, windowID, uuid, parent, task: paneTask(task, role), role, program, reportState,
      reportAt: Number(reportAt) || 0, tabOf, currentCommand, inMode: inMode === "1", dead: dead === "1", windowName,
      panePid: Number(panePid) || 0, title: title || undefined,
    };
    // A window linked into the app's internal sessions is listed once per session.
    const existing = byPane.get(paneID);
    if (!existing || existing.sessionName.startsWith("_agents_next_")) byPane.set(paneID, record);
  }
  return [...byPane.values()];
}

/** A pane's task from `#{@agents_task}`, which falls back to its window's option: a coordinator
 *  in the agents' home has none of its own, and its window is tagged "coordinator" (home.ts). Read
 *  as its task, every post of the coordinator went back to it as "Thread coordinator posted" and
 *  began a turn of its own (Peter's work Mac, 2026-12-19), and its project's lead was never found. */
export function paneTask(task: string, role: string) {
  return role === "coordinator" && task === "coordinator" ? "" : task;
}

// The tmux window of the workspace that shows a pane. A tab (`@agents_tab_of`) lives alone in a
// window of its slot's session and is shown in the window of the pane whose slot it is in, through
// tabs of tabs. A tab whose slot is gone is shown in its own window.
export function workspaceWindowID(record: PaneRecord, records: PaneRecord[]) {
  const byUUID = new Map(records.filter(candidate => candidate.uuid).map(candidate => [candidate.uuid, candidate]));
  const seen = new Set<string>();
  let current = record;
  while (current.tabOf) {
    const slot = byUUID.get(current.tabOf);
    if (!slot || seen.has(current.tabOf)) return record.windowID;
    seen.add(current.tabOf);
    current = slot;
  }
  return current.windowID;
}

export function ownCoordinationRecord(params: CommandParams, commandName: string) {
  const pane = resolveLocalSourcePane(params, commandName);
  const record = coordinationPaneRecords().find(candidate => candidate.paneID === paneIDFromRef(pane));
  if (!record) failIfTMuxUnreachable(commandName);
  if (!record) fail(2, "paneUnavailable", `Could not find pane '${pane}' in local tmux.`);
  return record;
}

// The app reads pane options when tmux reports a change in its event log; tmux has no event
// for an option, so say it here.
export function notifyApp(sessionName?: string) {
  const dir = path.join(runtimeDirectory(), "tmux-events");
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, TMUX_EVENT_LOG), `${Math.floor(Date.now() / 1000)}\tagents-coordination\t${sessionName || ""}\t\t\n`);
  } catch {
    // Without the app nothing reads it.
  }
}

export function ensurePaneUUID(record: PaneRecord) {
  if (record.uuid) return record.uuid;
  const uuid = crypto.randomUUID().toLowerCase();
  setPaneOption(localPaneRef(record.paneID), "@agents_uuid", uuid);
  record.uuid = uuid;
  return uuid;
}

// Letters that do not come apart into a base letter and a mark, as ASCII ("Bygg tjänsteskelett
// för PH-03" -> "bygg-tjansteskelett-for-ph-03", "Ærø" -> "aero").
const ASCII_LETTERS: Record<string, string> = { æ: "ae", ø: "o", œ: "oe", ß: "ss", ð: "d", đ: "d", þ: "th", ł: "l", ı: "i", ŋ: "ng" };

export function slug(text: unknown, limit = 40) {
  return String(text || "")
    .toLowerCase()
    .replace(/[æøœßðđþłıŋ]/g, letter => ASCII_LETTERS[letter])
    .normalize("NFKD")
    .replace(/[^\x00-\x7f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, limit)
    .replace(/-+$/g, "");
}

// Programs made before 2026-10-29 were per workspace: `<session>-<window name>`. Still the
// fallback for a pane whose folder is unknown.
export function defaultProgramDirectory(sessionName: string, windowName: string) {
  const name = [slug(sessionName), slug(windowName)].filter(Boolean).join("-");
  return path.join(programsRoot(), name || "default");
}

export function programsRoot() {
  return getProgramsDir();
}

// A program made for a folder says so in program.json: { folder, repo, name }.
export function programMeta(program: string): ProgramMeta | undefined {
  return readJSON<ProgramMeta | undefined>(path.join(program, "program.json"), undefined);
}

/** Changes program.json in place: every field another writer added stays. */
export function changeProgramMeta(program: string, change: (meta: ProgramMeta) => ProgramMeta) {
  return changeJSON<ProgramMeta>(path.join(program, "program.json"), (meta) => change(meta ?? {}));
}

// What users call a program: the name its coordinator gave it (program.json `name`), else its
// directory's ("code", "code-2" until named). The directory stays its identity in code.
export function programName(program: string) {
  const name = programMeta(program)?.name;
  return typeof name === "string" && name.trim() ? name.trim() : path.basename(program);
}

// Names a program, keeping what else program.json says.
export function setProgramName(program: string, name: string) {
  changeProgramMeta(program, (meta) => ({ ...meta, name }));
}

// The language the user writes in (program.json `language`): the coordinator sets it the first time
// the user writes (`agents language <name>`), and every envelope's reminder, brief and
// spawn of the project names it.
export function programLanguage(program: string | undefined) {
  const language = program ? programMeta(program)?.language : undefined;
  return typeof language === "string" && language.trim() ? language.trim() : undefined;
}

export function setProgramLanguage(program: string, language: string) {
  if (programMeta(program)?.language === language) return;
  changeProgramMeta(program, (meta) => ({ ...meta, language }));
}

export function runGit(cwd: string, args: string[]) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 5000 });
  return result.status === 0 ? result.stdout.trim() : "";
}

// A remote URL without its protocol, user and .git, so ssh and https name one repository alike.
export function normalizedRemote(url: string) {
  return url.trim()
    .replace(/^[a-z+]+:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\d)/, "$1/")
    .replace(/\.git\/?$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

/** A folder that is there, and its repository if it is one's. */
export type ProjectPlace = ProjectFolder & { folder: string };

// The folder a coordinator works in: its repository's top level, else the directory its agent
// was started in. `repo` names the repository wherever it is checked out: its origin, else its
// first commit.
export function paneFolder(record: PaneRecord): ProjectPlace | undefined {
  const cwd = tmuxPaneOption(record.paneID, "@agents_command_cwd")
    || runTMux(["display-message", "-p", "-t", record.paneID, "#{pane_current_path}"]);
  if (!cwd || !fs.existsSync(cwd)) return undefined;
  const top = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  let folder = top || cwd;
  try {
    folder = fs.realpathSync(folder);
  } catch {
    // Kept as tmux reports it.
  }
  if (!top) return { folder };
  const repo = repositoryOf(folder);
  return { folder, ...(repo ? { repo } : {}) };
}

/** The repository checked out at `folder`, its top level. */
function repositoryOf(folder: string) {
  const remote = runGit(folder, ["config", "--get", "remote.origin.url"]);
  const first = runGit(folder, ["rev-list", "--max-parents=0", "HEAD"]).split(/\s+/).filter(Boolean).sort()[0];
  return remote ? `remote:${normalizedRemote(remote)}` : first ? `commit:${first}` : undefined;
}

/** The project whose record `folder` is or lies in: none of them is a place to work in. */
export function recordAround(folder: string) {
  for (let at = fs.realpathSync(folder); ; at = path.dirname(at)) {
    const meta = programMeta(at);
    if (meta?.folder && meta.created) return at;
    if (path.dirname(at) === at) return undefined;
  }
}

/** Has the project work in `folder` from its agents' next start. Its repository goes with it. */
export function setProgramFolder(program: string, folder: string) {
  const top = runGit(folder, ["rev-parse", "--show-toplevel"]);
  const repo = top && fs.realpathSync(top) === fs.realpathSync(folder) ? repositoryOf(folder) : undefined;
  changeProgramMeta(program, (meta) => {
    const { repo: _was, ...kept } = meta;
    return { ...kept, folder, ...(repo ? { repo } : {}) };
  });
}

// A coordinator whose program has no folder (made before programs had folders) gives it the folder
// it works in, as a new coordinator's program gets one: the program then lists in that folder's
// Conversations and in no other. `folderOf` is paneFolder, replaced in tests.
export function recordCoordinatorFolders(records: PaneRecord[], folderOf = paneFolder) {
  for (const record of records) {
    if (record.role !== "coordinator") continue;
    const program = record.program;
    if (!program || !fs.existsSync(program)) continue;
    const meta = programMeta(program);
    if (meta?.folder) continue;
    const where = folderOf(record);
    if (!where) continue;
    changeProgramMeta(program, (now) => (now.folder ? now : { ...now, ...where }));
  }
}

// A coordinator leads while its agent runs. One whose agent has exited leaves its pane with a
// shell and the pane's options: it leads nothing any more.
export function coordinatorLeads(candidate: PaneRecord) {
  return candidate.role === "coordinator" && !candidate.dead && paneRunsAgent(candidate).ok;
}

// A new program for a folder, named after it. Never one the folder already has: a folder may have
// several projects, and which of them a coordinator leads is only ever said (its pane's option,
// --program), so a new coordinator does not take an old project over (Projects in the column, B1).
export function newProgram(where: ProjectPlace & { name?: string }) {
  const base = slug(path.basename(where.folder)) || "default";
  for (let suffix = 1; ; suffix += 1) {
    const program = path.join(programsRoot(), suffix === 1 ? base : `${base}-${suffix}`);
    if (!fs.existsSync(program)) return { program, meta: { ...where, created: new Date().toISOString() } };
  }
}

// The program a coordinator already has. Its window's option names the program of the workspace
// it became a coordinator in, but a pane moved out of that window (made a tab, which lives in a
// window of its own, or moved to another workspace) sees another window's option, or
// none. So the program is kept on the pane too, and one moved before that is found through its
// workers, which carry it on their own panes.
export function recordedCoordinatorProgram(record: PaneRecord, records?: PaneRecord[]) {
  const own = tmuxPaneOption(record.paneID, "@agents_program");
  if (own) return own;
  if (record.uuid) {
    const workers = (records || coordinationPaneRecords())
      .filter(candidate => candidate.parent === record.uuid && candidate.program)
      .sort((a, b) => b.reportAt - a.reportAt);
    if (workers.length) return workers[0].program;
  }
  return record.program;
}

interface WorkspaceWindow { windowID: string; sessionName: string; windowName: string; program?: string }

// The workspace window a pane is shown in, with its program: a coordinator started in a tab (a
// window of its own) belongs to the workspace whose slot shows it, so a new coordinator
// there, on whatever agent, finds the program and notes of the coordinators before it.
export function workspaceWindow(record: PaneRecord, records?: PaneRecord[]) {
  const own: WorkspaceWindow = { windowID: record.windowID, sessionName: record.sessionName, windowName: record.windowName, program: undefined };
  if (!record.tabOf) return own;
  const all = records || coordinationPaneRecords();
  const windowID = workspaceWindowID(record, all);
  if (windowID === record.windowID) return own;
  const shown = all.find(candidate => candidate.windowID === windowID && !candidate.tabOf) || all.find(candidate => candidate.windowID === windowID);
  if (!shown) return own;
  const program = runTMux(["show-options", "-w", "-q", "-v", "-t", windowID, "@agents_program"]) || undefined;
  return { windowID, sessionName: shown.sessionName, windowName: shown.windowName, program };
}

// The program a coordinator's workers get, without recording it: the one its pane keeps, else
// its workspace's when that is for the same folder (or from before programs had folders), else its
// folder's. `meta` is what program.json should say, when it should say something new.
export function resolveCoordinatorProgram(record: PaneRecord, explicit?: string, records?: PaneRecord[]): { program: string; meta?: ProgramMeta; workspace?: WorkspaceWindow } {
  if (explicit) return { program: path.resolve(explicit) };
  const kept = recordedCoordinatorProgram(record, records);
  if (kept) return { program: kept };
  const all = records || coordinationPaneRecords();
  const workspace = workspaceWindow(record, all);
  const where = paneFolder(record);
  if (workspace.program) {
    const meta = programMeta(workspace.program);
    if (!meta || !where || meta.folder === where.folder) return { program: workspace.program, workspace };
  }
  if (!where) {
    return { program: defaultProgramDirectory(workspace.sessionName, workspace.windowName), workspace };
  }
  return { ...newProgram(where), workspace };
}

// What a program's record should say and does not: its folder and repository, and when it was made
// (the order projects are listed in). What it says is changed only when its repository was moved.
export function completeProgramMeta(program: string, record: PaneRecord, folderOf = paneFolder) {
  const meta = programMeta(program) || {};
  const gone = Boolean(meta.folder) && !fs.existsSync(meta.folder as string);
  const where: ProjectFolder = meta.folder && meta.repo && !gone ? {} : folderOf(record) || {};
  // Its repository was moved: the same one, in a folder that is there.
  const movedHere = gone && Boolean(meta.repo) && where.repo === meta.repo;
  // Another folder's repository is not this one's: a folder it has says where it works.
  const place = !meta.folder || movedHere ? where : where.folder === meta.folder && where.repo ? { repo: where.repo } : {};
  if (!(place.folder || meta.folder) || (meta.created && Object.keys(place).length === 0)) return;
  // git has been asked meanwhile: only what this found is added to what the file says now.
  changeProgramMeta(program, (now) => ({ ...now, ...place, created: now.created || new Date().toISOString() }));
}

// The program a coordinator's workers get, kept on its pane and, for a new one, on its window.
export function coordinatorProgram(record: PaneRecord, explicit?: string, records?: PaneRecord[]) {
  const resolved = resolveCoordinatorProgram(record, explicit, records);
  const program = resolved.program;
  if (resolved.meta) {
    const current = programMeta(program);
    if (!current || current.folder !== resolved.meta.folder || current.repo !== resolved.meta.repo) {
      changeProgramMeta(program, (now) => ({ ...now, ...resolved.meta }));
    }
  }
  if (!explicit && !record.program && resolved.workspace) {
    runTMuxRequired(["set-option", "-w", "-q", "-t", resolved.workspace.windowID, "@agents_program", program], "tmux set-option @agents_program");
  }
  // A program named (New Project's, or --program) may not say yet where it works, or since when.
  if (!resolved.meta) completeProgramMeta(program, record);
  if (tmuxPaneOption(record.paneID, "@agents_program") !== program) {
    setPaneOption(localPaneRef(record.paneID), "@agents_program", program);
  }
  record.program = program;
  return program;
}

export function taskPaths(program: string, task: string): TaskPaths {
  const dir = path.join(program, "tasks", task);
  return {
    dir,
    brief: path.join(dir, "brief.md"),
    report: path.join(dir, "report.md"),
    summary: path.join(dir, "summary.md"),
    reportJSON: path.join(dir, "report.json"),
    meta: path.join(dir, "task.json"),
    cli: sharedCLIPath(),
  };
}

export function uniqueTaskName(seed: string, records: PaneRecord[], program: string, explicit: string | undefined) {
  if (explicit) {
    if (!/^[a-z0-9][a-z0-9._-]{0,47}$/i.test(explicit)) {
      fail(64, "usage", "--task must be 1-48 letters, digits, '.', '_' or '-'.");
    }
    if (records.some(record => record.task === explicit && record.program === program)) {
      fail(2, "taskExists", `Task '${explicit}' already has a worker. Use another name, or 'agents respawn ${explicit} --replace'.`);
    }
    if (fs.existsSync(taskPaths(program, explicit).dir)) {
      fail(2, "taskExists", `Task '${explicit}' already exists in ${program}. Use another name, or 'agents respawn ${explicit}'.`);
    }
    return explicit;
  }
  // A thread's task name is a short ASCII slug of its title, in whatever language the title is
  // (C7): it never shows, the title does.
  const base = slug(String(seed).split(/\s+/).slice(0, 5).join(" "), 32) || "task";
  for (let suffix = 1; ; suffix += 1) {
    const name = suffix === 1 ? base : `${base}-${suffix}`;
    const taken = records.some(record => record.task === name && record.program === program)
      || fs.existsSync(taskPaths(program, name).dir);
    if (!taken) return name;
  }
}

export function readJSON<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Changes a JSON file that several commands and the supervisor write, one at a time: two that read it
 *  at once lost what the first of them wrote. `change` gets what the file says now (undefined: there
 *  is none), and answers what it is to say, or undefined to leave it. */
export function changeJSON<T extends object>(file: string, change: (now: T | undefined) => T | undefined): T | undefined {
  return withLock(`${file}.lock`, () => {
    const now = readJSON<T | undefined>(file, undefined);
    const was = JSON.stringify(now);
    const next = change(now);
    if (next && JSON.stringify(next) !== was) writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
}

export function writeFileAtomic(file: string, contents: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, contents);
  fs.renameSync(temporary, file);
}
