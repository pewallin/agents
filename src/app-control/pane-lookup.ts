// Which thread a pane (%N) is (Peter, 2026-12-07: "refererar jag till t.ex. %27 så väljer den
// (chansar på?) fel tråd"). The user names a pane by the id the app or tmux shows them; the
// coordinator looks it up here and acts on the thread it names, or says that it names none,
// never guessing from the number.
import fs from "node:fs";
import path from "node:path";
import { readRuns, recordDir } from "./record.js";
import { runTMux } from "./panes.js";
import { taskPaths } from "./program.js";

/** What tmux says of a pane, as `tmux display-message` gives it. */
export type PaneFacts = {
  pane: string;
  run?: string;
  program?: string;
  task?: string;
  uuid?: string;
  view?: string;
  command?: string;
  cwd?: string;
};

export type PaneThread = {
  pane: string;
  /** The thread's task, absent for the coordinator, a list of threads or no thread at all. */
  task?: string;
  title?: string;
  /** The project the pane belongs to, when it is another one than the caller's. */
  program?: string;
  /** In words: what the pane shows of it. */
  shows: string;
  coordinator?: boolean;
  /** No thread: what to do instead of guessing. */
  next?: string;
};

const FIELDS = ["pane_id", "@agents_run", "@agents_program", "@agents_task", "@agents_uuid", "@agents_view", "pane_current_command", "pane_current_path"];

/** The pane as tmux has it now; undefined when there is no such pane. */
export function paneFacts(pane: string): PaneFacts | undefined {
  const id = normalPaneID(pane);
  if (!id) return undefined;
  // Only that exact pane: tmux takes a target that names no pane for the current one.
  const listed = runTMux(["list-panes", "-a", "-F", FIELDS.map((name) => `#{${name}}`).join("\t")]);
  const line = listed?.split("\n").find((entry) => entry.split("\t")[0] === id);
  if (!line) return undefined;
  const [paneID, run, program, task, uuid, view, command, cwd] = line.split("\t");
  return { pane: paneID, run: run || undefined, program: program || undefined, task: task || undefined, uuid: uuid || undefined, view: view || undefined, command: command || undefined, cwd: cwd || undefined };
}

export function normalPaneID(pane: string): string | undefined {
  const match = /^%?(\d+)$/.exec(String(pane).trim());
  return match ? `%${match[1]}` : undefined;
}

/** Every record of the program: the coordinator's (task undefined) and each thread's. */
function records(program: string): Array<{ task?: string; dir: string }> {
  const found: Array<{ task?: string; dir: string }> = [{ dir: recordDir(program) }];
  try {
    for (const task of fs.readdirSync(path.join(program, "tasks")).sort()) found.push({ task, dir: recordDir(program, task) });
  } catch { /* no threads */ }
  return found;
}

function runOwner(program: string, match: (run: { id: string; uuid?: string; session?: string }) => boolean): { task?: string } | undefined {
  for (const record of records(program)) {
    if (readRuns(record.dir).some((run) => match(run as { id: string; uuid?: string; session?: string }))) return { task: record.task };
  }
  return undefined;
}

function titleOf(program: string, task: string): string | undefined {
  try {
    const title = JSON.parse(fs.readFileSync(taskPaths(program, task).meta, "utf8")).title;
    return typeof title === "string" && title.trim() ? title.trim() : undefined;
  } catch { return undefined; }
}

/** The address a web pane shows, from its @agents_view (base64 JSON of the pane's surface). */
export function viewURL(view: string | undefined): string | undefined {
  if (!view) return undefined;
  try {
    const surface = JSON.parse(Buffer.from(view, "base64").toString("utf8"))?.surface;
    const url = surface?.web?._0?.url?._0;
    return typeof url === "string" ? url : undefined;
  } catch { return undefined; }
}

/** What the pane is of the program's threads, from what tmux says of it. */
export function paneThread(program: string, facts: PaneFacts | undefined, asked: string): PaneThread {
  const pane = facts?.pane ?? normalPaneID(asked) ?? asked;
  if (!facts) {
    return { pane, shows: "no pane: tmux has no pane by that id now", next: `Tell the user that ${pane} is not open now and ask which thread they mean; never pick one by its number.` };
  }
  const found = (owner: { task?: string } | undefined, inProgram: string, shows: string): PaneThread | undefined => {
    if (!owner) return undefined;
    const other = path.resolve(inProgram) !== path.resolve(program) ? { program: inProgram } : {};
    if (!owner.task) return { pane, coordinator: true, shows: shows.replace("the thread's", "the coordinator's"), ...other };
    const title = titleOf(inProgram, owner.task);
    return { pane, task: owner.task, ...(title ? { title } : {}), shows, ...other };
  };
  const home = facts.program || program;
  // A subagent's own window in the agents' home: the run names its record.
  if (facts.run) {
    const hit = found(runOwner(home, (run) => run.id === facts.run), home, "runs the thread's agent");
    if (hit) return hit;
  }
  // A thread's page, a subagent's transcript or a session's ACP view, by the address it shows.
  const url = viewURL(facts.view);
  if (url) {
    let parsed: URL | undefined;
    try { parsed = new URL(url); } catch { parsed = undefined; }
    const query = parsed?.searchParams;
    const pageProgram = query?.get("program") || program;
    const page = parsed?.protocol === "agents-page:" ? query?.get("page") : undefined;
    if (page === "record" || page === "subagents") {
      const task = query!.get("task") || undefined;
      const shows = page === "record" ? "shows the thread's page" : "lists the thread's agents";
      return found(task ? { task } : {}, pageProgram, shows)!;
    }
    if (page === "transcript" && query!.get("run")) {
      const run = query!.get("run");
      const hit = found(runOwner(pageProgram, (entry) => entry.id === run), pageProgram, "shows the transcript of the thread's agent");
      if (hit) return hit;
    }
    if (page === "threads" || parsed?.protocol === "agents-next-threads:") {
      return { pane, shows: "shows the project's list of threads", next: "That pane lists every thread; ask the user which one they mean." };
    }
    const parts = parsed?.pathname.split("/") ?? [];
    const session = parts[1] === "acp-view" && parts[3] === "thread" ? parts[4] : undefined;
    if (session) {
      const hit = found(runOwner(home, (run) => run.session === session), home, "shows the thread's agent");
      if (hit) return hit;
    }
  }
  // A worker started in a pane of its own (before the agents' home): its pane says its task.
  if (facts.task) return found({ task: facts.task }, home, "runs the thread's agent")!;
  if (facts.uuid) {
    const hit = found(runOwner(home, (run) => run.uuid === facts.uuid), home, "runs the thread's agent");
    if (hit) return hit;
  }
  const what = [facts.command, facts.cwd && `in ${facts.cwd}`].filter(Boolean).join(" ") || "something else";
  return { pane, shows: `is no thread's: it shows ${url ?? what}`, next: `Tell the user that ${pane} is no thread's pane (it shows ${url ?? what}) and ask which thread they mean; never pick one by its number.` };
}

export function lookUpPane(program: string, pane: string): PaneThread {
  return paneThread(program, paneFacts(pane), pane);
}
