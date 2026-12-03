// `agents watch --program <dir>` (threads rework, step 2): the one channel the app subscribes to per
// open project, locally or over SSH. One JSON line each:
//   {type: "state", record, state, line?, title?, resolved?}   a record's state and row line
//   {type: "entry", record, entry}                             a new entry of a record
//   {type: "steps", record, steps?}                            a record's live step list, whole
//   {type: "runs", record, runs}                               its subagents, newest first, whole
//   {type: "meta", record, title?, brief?}                     a thread's title and brief, at start
// `record` is "coordinator" or a thread's task. It starts with every record's state (and, with
// --entries, every entry so far), then streams what changes. --once stops after the start.
import fs from "node:fs";
import path from "node:path";
import { CONVERSATION_FILE, RUNS_FILE, STEPS_FILE, readRecord, readRuns, readSteps, recordDir, recordState, rowLine, type RecordEntry } from "./record.js";

export interface WatchLine {
  type: "state" | "entry" | "steps" | "runs" | "meta";
  record: string;
  [key: string]: unknown;
}

interface Watched { dir: string; size: number; stepsAt: number; runsSize: number; lastID?: string; state?: string; line?: string }

function records(program: string): Array<{ name: string; dir: string }> {
  const found = [{ name: "coordinator", dir: recordDir(program) }];
  try {
    for (const task of fs.readdirSync(path.join(program, "tasks")).sort()) {
      if (fs.statSync(path.join(program, "tasks", task)).isDirectory()) found.push({ name: task, dir: recordDir(program, task) });
    }
  } catch { /* no threads yet */ }
  return found;
}

function size(file: string): number {
  try { return fs.statSync(file).size; } catch { return 0; }
}

function mtime(file: string): number {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

function briefOf(dir: string): string | undefined {
  try { return fs.readFileSync(path.join(dir, "brief.md"), "utf8").split(/^## Brief[ \t]*$/m)[1]; } catch { return undefined; }
}

function titleOf(dir: string): string | undefined {
  try {
    const title = (JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8")) as { title?: unknown }).title;
    return typeof title === "string" && title.trim() ? title.trim() : undefined;
  } catch { return undefined; }
}

/** What changed in the program since `seen`: lines to emit. `seen` is updated in place. */
export function watchStep(program: string, seen: Map<string, Watched>, options: { entries?: boolean } = {}): WatchLine[] {
  const out: WatchLine[] = [];
  for (const { name, dir } of records(program)) {
    const first = !seen.has(name);
    const watched = seen.get(name) ?? { dir, size: -1, stepsAt: -1, runsSize: -1 };
    seen.set(name, watched);
    if (first && name !== "coordinator") {
      const brief = briefOf(dir)?.split(/^## How to work here[ \t]*$/m)[0].trim();
      const title = titleOf(dir);
      out.push({ type: "meta", record: name, ...(title ? { title } : {}), ...(brief ? { brief } : {}) });
    }
    const now = size(path.join(dir, CONVERSATION_FILE));
    if (now !== watched.size) {
      const entries = readRecord(dir);
      const fresh: RecordEntry[] = first
        ? (options.entries ? entries : [])
        : watched.lastID ? readRecord(dir, { after: watched.lastID }) : entries;
      for (const entry of fresh) out.push({ type: "entry", record: name, entry });
      watched.lastID = entries.at(-1)?.id ?? watched.lastID;
      watched.size = now;
      const state = recordState(entries);
      const line = name === "coordinator" ? undefined : rowLine(entries, briefOf(dir));
      if (first || state !== watched.state || line !== watched.line) {
        out.push({ type: "state", record: name, state, ...(line ? { line } : {}), ...(name !== "coordinator" && titleOf(dir) ? { title: titleOf(dir) } : {}) });
        watched.state = state;
        watched.line = line;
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
  return out;
}

export async function runWatch(program: string, options: { entries?: boolean; once?: boolean; intervalMs?: number; write?: (line: string) => void } = {}): Promise<void> {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const seen = new Map<string, Watched>();
  const emit = () => { for (const line of watchStep(program, seen, options)) write(JSON.stringify(line)); };
  emit();
  if (options.once) return;
  // The app holds the stream's stdin open while it reads it: when the app goes, stdin ends and so
  // does the stream (a stream must never outlive its reader). A terminal's stdin is left alone.
  if (!process.stdin.isTTY) {
    process.stdin.on("end", () => process.exit(0));
    process.stdin.on("error", () => process.exit(0));
    process.stdin.resume();
  }
  process.stdout.on("error", () => process.exit(0));
  const interval = options.intervalMs ?? 300;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, interval));
    emit();
  }
}

/** A project's threads from their records alone (`agents threads --program`): state, row line,
 *  title and when it last changed, newest activity first within each state. No pane fields. */
export function recordThreads(program: string): Array<{ task: string; title?: string; state: string; line?: string; at?: string }> {
  return records(program).filter((record) => record.name !== "coordinator").map(({ name, dir }) => {
    const entries = readRecord(dir);
    const line = rowLine(entries, briefOf(dir));
    const title = titleOf(dir);
    const at = entries.at(-1)?.at;
    return { task: name, ...(title ? { title } : {}), state: recordState(entries), ...(line ? { line } : {}), ...(at ? { at } : {}) };
  });
}
