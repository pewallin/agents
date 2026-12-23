// Where a thread stands: the one place that decides it. The folder's listing (`agents threads`), a
// project's stream and its Threads page, the project list and a coordinator's digest all show what
// threadStateOf says, so a thread is never done in one of them and idle in another.
//
// It is read from the thread's own files alone: its record (conversation.jsonl, runs.jsonl), its
// worker's latest report (report.json) and whether it is resolved (task.json). Never from a pane:
// its subagents come and go out of sight.
import fs from "node:fs";
import path from "node:path";
import { runnerState } from "./runner-threads.js";
import { readRuns, recordState, type RecordEntry, type RecordState, type RunLine } from "./record.js";

/** An entry of a report's history: what the worker reported, or (with `by`) what the supervisor,
 *  its coordinator or the user did to it since. */
export interface ReportEntry { at?: string; state?: string; line?: string; by?: string }

export interface ThreadReport { state?: string; line?: string; updatedAt?: string; history?: ReportEntry[] }

/** `done`: its worker reported the task done and nobody asked for more since, not resolved yet.
 *  `blocked`: its worker cannot go on. The rest are its record's own states. */
export type ThreadState = RecordState | "done" | "blocked";

function readObject<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** Whether the thread runs on another computer (runner-threads.ts) that is not connected now. */
function awayOf(dir: string): boolean {
  return fs.existsSync(path.join(dir, "runner.json")) && runnerState(path.dirname(path.dirname(dir)), path.basename(dir))?.connected === false;
}

/** The state of the thread whose folder is `dir`, from its live entries and its runs. */
export function threadStateOf(dir: string, entries: RecordEntry[], runs: RunLine[] = readRuns(dir), now = Date.now()): ThreadState {
  if (readObject<{ resolved?: unknown }>(path.join(dir, "task.json"))?.resolved) return "resolved";
  const state = recordState(entries, runs, now, awayOf(dir));
  if (state !== "idle") return state;
  const report = readObject<ThreadReport>(path.join(dir, "report.json"));
  const reported = reportStateOf(report?.state, report);
  // A done stands until the thread is reopened, which its report says. The turn it was reported in
  // ends after it, and one that reminds its agent to post follows: neither makes it less done.
  if (reported === "done") return "done";
  if (reported === "blocked" || reported === "ask-user") {
    // Whatever began a turn since is what it waited for.
    const started = entries.filter((entry) => entry.kind === "turn" && entry.phase === "start").at(-1)?.at ?? "";
    if (typeof report?.updatedAt !== "string" || report.updatedAt >= started) return reported === "blocked" ? "blocked" : "needs-you";
  }
  return state;
}

/** What the worker itself last reported: its report's history without the notes the supervisor
 *  and its coordinator add (`by`), such as "Working again." after a done. A task stays completed
 *  when its worker reported done and then only ran on. */
export function lastWorkerReport(report: ThreadReport | undefined): ReportEntry | undefined {
  return (report?.history || []).filter((entry) => !entry.by).at(-1);
}

function sinceDone(report: ThreadReport | undefined): { done: ReportEntry; after: ReportEntry[] } | undefined {
  const history = report?.history || [];
  const index = history.map((entry) => !entry.by && entry.state === "done").lastIndexOf(true);
  return index < 0 ? undefined : { done: history[index], after: history.slice(index + 1) };
}

/** The reopen after the worker's own latest done, if that done no longer stands: work after done is
 *  a visible reopen (`state: "reopened"` in the report's history, by the coordinator's message, the
 *  user's own, or `agents reopen`). A round that its worker ended without a report leaves the done
 *  standing (`state: "stands"`, by the supervisor): the thread is done again, and a later reopen
 *  opens another round. */
export function reopenedAfterDone(report: ThreadReport | undefined): ReportEntry | undefined {
  const last = sinceDone(report)?.after.filter((entry) => entry.state === "reopened" || entry.state === "stands").at(-1);
  return last?.state === "reopened" ? last : undefined;
}

/** When the thread was last done, in milliseconds: its worker's own done, or a round after it that
 *  left the done standing. Input before then is spent: it reopens nothing again. */
export function doneAt(report: ThreadReport | undefined): number {
  const since = sinceDone(report);
  if (!since) return 0;
  const stands = since.after.filter((entry) => entry.state === "stands").at(-1);
  return Math.max(Date.parse(since.done.at || "") || 0, Date.parse(stands?.at || "") || 0);
}

/** How many rounds the worker finished: the first done, and each done after a reopen. A done it
 *  says again with nothing in between (what it adds to the same result) is the same round. */
export function threadRounds(report: ThreadReport | undefined): number {
  let rounds = 0;
  let open = true;
  for (const entry of report?.history || []) {
    if (entry.state === "reopened") open = true;
    else if (!entry.by && entry.state === "done" && open) {
      rounds += 1;
      open = false;
    }
  }
  return rounds;
}

/** A thread the worker finished and nobody reopened. */
export function isFinished(report: ThreadReport | undefined): boolean {
  return lastWorkerReport(report)?.state === "done" && !reopenedAfterDone(report);
}

/** The state a thread's report stands at, as everything that shows or acts on it reads it: a done
 *  that was reopened since is work under way again, though its worker has not reported since
 *  (agents status said done while agents resolve refused it as not done, Peter's work Mac,
 *  2026-12-02/03). */
export function reportStateOf(reported: string | undefined, report: ThreadReport | undefined): string | undefined {
  return reported === "done" && reopenedAfterDone(report) ? "progress" : reported;
}

/** Why a thread is not done, in a line for its coordinator: its worker never reported done, or the
 *  done was reopened and its worker has not reported done since. */
export function notDoneReason(report: ThreadReport | undefined): string {
  const reopened = reopenedAfterDone(report);
  if (reopened) {
    const by = reopened.by ? ` by ${reopened.by}` : "";
    const what = reopened.line ? ` ("${String(reopened.line).replace(/\s+/g, " ").trim().slice(0, 160)}")` : "";
    return `It was reopened after its done${by} at ${reopened.at}${what}, and its worker has not reported done since.`;
  }
  const own = lastWorkerReport(report);
  return own ? `Its worker last reported ${own.state}, not done.` : "Its worker has not reported it done.";
}
