// @ts-nocheck
// Whether a thread that is not finished has lost its session: what works on it has ended, or gives
// no sign that it lives (Peter, 2026-12-01: "om en underliggande session är död måste det ju synas").
// Decided here only: the app's rows, chips, pages and lists show what the listing says.
//
// A session at rest is not dead: its agent was stopped on purpose, its log has it, and the next
// message starts it. Neither is a done thread, one its coordinator closed, or one that waits on the
// user.

import path from "node:path";
import { paneRunsAgent } from "./processes.js";
import { readJSON } from "./program.js";
import { hostsSession } from "./spawn-support.js";
import { stalledMs } from "./stalled.js";
import { SUPERVISOR_STUCK_MS, supervisorBeatFile } from "./supervisor-control.js";
import { acpHostEndedPath, acpHostMetadataPath, acpHostRuntimeTempDir } from "../acp-host-paths.js";

// A pane that was just started may still run the shell its agent is typed into.
export const STARTING_MS = 60 * 1000;

// What the host of a pane says of an agent that ended by itself: { at }, until it runs again.
export function hostEnded(paneID) {
  return readJSON(acpHostEndedPath(acpHostMetadataPath(acpHostRuntimeTempDir(), paneID)), undefined);
}

// What the supervisor keeps of a worker's pane between its ticks; nothing while none runs, since
// what it last kept may be long over.
export function trackedWorker(program, uuid, now = Date.now()) {
  if (!uuid || now - (readJSON(supervisorBeatFile(program), {}).beatAt || 0) > SUPERVISOR_STUCK_MS) return undefined;
  return readJSON(path.join(program, ".run", "workers.json"), {}).workers?.[uuid];
}

// "no sign of life for 25 minutes", "for 2 hours".
export function silenceText(ms) {
  const minutes = Math.max(1, Math.floor(ms / 60000));
  if (minutes < 120) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  return `${Math.floor(minutes / 60)} hours`;
}

/**
 * Why an unfinished thread's session is dead, as { kind, text, since }, or undefined while it is not:
 *   gone       it has no pane, and nobody closed it on purpose
 *   ended      its agent ended by itself; its pane is there
 *   silent     its turn runs, and nothing in it has moved for ten minutes
 *   not-begun  it was started and never began, or did not begin on a message
 * `state` is threadState's. `record` is its pane, `tracked` what the supervisor keeps of it.
 */
export function deadState({ state, record, report, resolved, respawning = false, tracked, now = Date.now(), ended = hostEnded, hosted = hostsSession, runsAgent = paneRunsAgent }) {
  if (resolved || respawning || state === "done" || state === "resolved" || state === "needs-you") return undefined;
  const iso = ms => Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
  if (!record) {
    const last = (report?.history || [])[(report?.history || []).length - 1];
    // `agents close` says so in the report: the thread was put away, to go on with later.
    if (report?.state === "closed" && last?.by === "coordinator") return undefined;
    return { kind: "gone", text: "Its agent is gone.", since: last?.at || report?.updatedAt };
  }
  if (record.dead) return { kind: "ended", text: "Its agent has ended." };
  const host = ended(record.paneID);
  if (host && tracked?.status !== "working") return { kind: "ended", text: "Its agent ended in the middle of its work.", since: host.at };
  if (!(record.reportAt && now - record.reportAt * 1000 < STARTING_MS) && !hosted(record.paneID) && !runsAgent(record).ok) {
    return { kind: "ended", text: "Its agent has ended." };
  }
  if (tracked?.status === "working" && tracked.activityAt && now - tracked.activityAt >= stalledMs()) {
    return { kind: "silent", text: `No sign of life for ${silenceText(now - tracked.activityAt)}.`, since: iso(tracked.activityAt) };
  }
  if (tracked?.status !== "working" && tracked?.notBegunAt) return { kind: "not-begun", text: "It has not begun its work.", since: iso(tracked.notBegunAt) };
  if (tracked?.status !== "working" && tracked?.notTakenAt) return { kind: "not-begun", text: "It has not begun on a message.", since: iso(tracked.notTakenAt) };
  return undefined;
}
