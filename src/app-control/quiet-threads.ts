// Quiet threads (P8): an open thread with no activity for two days gets its coordinator woken
// once: it resolves the thread when nothing is left for it or the user (`agents resolve <task>`),
// asks the user about one it thinks is no longer wanted, and leaves it open when it waits on
// anything.

import { enqueueMessage } from "./messages.js";
import { shellQuote } from "./launch.js";
import { oneLine } from "./processes.js";
import { coordinatorLeads } from "./program.js";
import { sharedCLIPath } from "./briefs.js";
import { lastPostEnd, liveEntries, readRecord, recordDir } from "./record.js";
import { isFinished, notDoneReason } from "./thread-state.js";
import { readSessionLines, sessionsFile, threadRows, threadTitleOf } from "./threads.js";
import { runnerOf } from "./runner-threads.js";
import type { PaneRecord, TaskRow, ThreadReport } from "./types.js";

export const QUIET_THREAD_DAYS = 2;

// How long a thread is quiet before its coordinator is asked whether it is over (AGENTS_APP_QUIET_THREAD_MS
// in tests).
export function quietThreadMs() {
  const ms = Number(process.env.AGENTS_APP_QUIET_THREAD_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : QUIET_THREAD_DAYS * 24 * 60 * 60 * 1000;
}

/** When lines last reached an agent (ms). */
type DeliveredAt = (program: string, uuid: string) => number;

interface QuietLook {
  now?: number;
  notified?: Record<string, unknown>;
  statusOf?: (paneID: string) => string | undefined;
  deliveredAt?: DeliveredAt;
  isWorker?: (record: PaneRecord) => boolean;
  leads?: (record: PaneRecord) => boolean;
}

// When anything last happened in a thread: it started, its worker reported or was reported on,
// a line reached it, it started a session, it was reopened. `deliveredAt` is when lines last
// reached its worker (supervisor.ts), `live` its pane's record, if it has one.
export function threadActivityAt(program: string, row: TaskRow, { live, deliveredAt = () => 0 }: { live?: PaneRecord; deliveredAt?: DeliveredAt } = {}) {
  const times = [
    row.meta.createdAt,
    row.meta.reopenedAt as string | undefined,
    row.report?.updatedAt,
    ...(row.report?.history || []).slice(-1).map(entry => entry.at),
    ...readSessionLines(sessionsFile(program, row.task)).slice(-1).map(entry => entry.at),
    // One that runs on another computer has its sessions there: what was last said counts.
    ...(runnerOf(program, row.task) ? readRecord(recordDir(program, row.task)).slice(-1).map(entry => entry.at) : []),
  ].map(at => Date.parse(at || "") || 0);
  if (live) {
    times.push((live.reportAt || 0) * 1000, deliveredAt(program, live.uuid));
  }
  return Math.max(0, ...times);
}

// The line that wakes the coordinator about one quiet thread.
// A thread its worker reported done resolves as done; one it did not (or that was reopened since)
// takes --done with what it delivered (a plain resolve is refused, Peter's work Mac, 2026-12-07).
// Having the worker report it first cost a turn of a rested agent, so such threads stayed open
// (2026-12-22).
export function quietThreadLine(program: string, task: string, title: string, days: number, line: string | undefined, report: ThreadReport | undefined = undefined, postEnd: string | undefined = undefined) {
  const cli = shellQuote(sharedCLIPath());
  const last = `${line ? ` Its last report: "${oneLine(line, 200)}".` : ""}${postEnd ? ` Its last post ends: "${postEnd}"` : ""}`;
  const resolve = isFinished(report)
    ? `${cli} resolve ${task}.`
    : `${cli} resolve ${task} --done "<what it delivered>" (${notDoneReason(report).replace(/\.$/, "")}).`;
  return `Thread ${task} ("${title}") has had no activity for ${days} days.${last} If its goal is met and it waits on nothing now, resolve it: ${resolve} If it waited on a review, a merge, CI or a deploy, look once whether that is over. If you think the user no longer wants it, ask them in a post. Leave it open while it waits on them or holds unpushed work, and end your turn with only "·".`;
}

/**
 * Wakes the program's coordinator once for each open thread that has been quiet for two days and
 * has no proposal to close it yet. `notified` (the supervisor's notified.json) keeps which quiet
 * spell it was told of: a thread that comes alive and goes quiet again is told of again. Returns
 * the tasks it told of; nothing when no coordinator leads the program (it is told once one does).
 */
export function wakeForQuietThreads(program: string, records: PaneRecord[], { now = Date.now(), notified = {}, statusOf = () => undefined, deliveredAt = () => 0, isWorker = () => false, leads = coordinatorLeads }: QuietLook = {}) {
  const coordinator = records.find(record => record.program === program && record.uuid && leads(record));
  if (!coordinator) return [];
  const told = [];
  for (const row of threadRows(program)) {
    if (row.meta.resolved) continue;
    const live = records.find(record => record.program === program && record.task === row.task && isWorker(record));
    // A worker at work is no quiet thread, whatever its files say.
    if (live && statusOf(live.paneID) === "working") continue;
    const at = threadActivityAt(program, row, { live, deliveredAt });
    if (!at || now - at < quietThreadMs()) continue;
    const key = `${row.task}#quiet`;
    if (notified[key] === at) continue;
    const days = Math.max(QUIET_THREAD_DAYS, Math.floor((now - at) / (24 * 60 * 60 * 1000)));
    enqueueMessage(program, coordinator.uuid, quietThreadLine(program, row.task, threadTitleOf(program, row), days, row.report?.line, row.report, lastPostEnd(liveEntries(readRecord(recordDir(program, row.task))))), `Thread ${row.task} has been quiet for ${days} days`, undefined, { event: { kind: "wake", thread: row.task } });
    notified[key] = at;
    told.push(row.task);
  }
  return told;
}
