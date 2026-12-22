// Whether a subagent with work under way has died, or gives no sign that it lives (Peter,
// 2026-12-01: "om en underliggande session är död måste det ju synas"), for `agents status`. A
// thread at rest has no subagent, and is not dead: the next message starts it.

import path from "node:path";
import { paneRunsAgent } from "./processes.js";
import { readJSON } from "./program.js";
import { hostsSession } from "./spawn-support.js";
import { stalledMs } from "./stalled.js";
import { SUPERVISOR_STUCK_MS, supervisorBeatFile, type SupervisorBeat } from "./supervisor-control.js";
import { acpHostEndedPath, acpHostMetadataPath, acpHostRuntimeTempDir } from "../acp-host-paths.js";
import type { PaneRecord, TrackedWorker } from "./types.js";

// A pane that was just started may still run the shell its agent is typed into.
export const STARTING_MS = 60 * 1000;

// What the host of a pane says of an agent that ended by itself: { at }, until it runs again.
export function hostEnded(paneID: string) {
  return readJSON<{ at?: string } | undefined>(acpHostEndedPath(acpHostMetadataPath(acpHostRuntimeTempDir(), paneID)), undefined);
}

// What the supervisor keeps of a worker's pane between its ticks; nothing while none runs, since
// what it last kept may be long over.
export function trackedWorker(program: string, uuid: string | undefined, now = Date.now()) {
  if (!uuid || now - (readJSON<SupervisorBeat>(supervisorBeatFile(program), {}).beatAt || 0) > SUPERVISOR_STUCK_MS) return undefined;
  return readJSON<{ workers?: Record<string, TrackedWorker> }>(path.join(program, ".run", "workers.json"), {}).workers?.[uuid];
}

// "no sign of life for 25 minutes", "for 2 hours".
export function silenceText(ms: number) {
  const minutes = Math.max(1, Math.floor(ms / 60000));
  if (minutes < 120) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  return `${Math.floor(minutes / 60)} hours`;
}

interface SubagentLook {
  record: Pick<PaneRecord, "paneID" | "panePid" | "currentCommand"> & Partial<PaneRecord>;
  tracked?: TrackedWorker;
  now?: number;
  ended?: (paneID: string) => { at?: string } | undefined;
  hosted?: (paneID: string) => boolean;
  runsAgent?: typeof paneRunsAgent;
}

/**
 * Why a subagent is dead, as { kind, text, since }, or undefined while it is not:
 *   ended      its agent ended by itself; its pane is there
 *   silent     its turn runs, and nothing in it has moved for ten minutes
 *   not-begun  it did not begin on a message
 * `record` is its pane, `tracked` what the supervisor keeps of it.
 */
export function deadState({ record, tracked, now = Date.now(), ended = hostEnded, hosted = hostsSession, runsAgent = paneRunsAgent }: SubagentLook) {
  const iso = (ms: number) => Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
  if (record.dead) return { kind: "ended", text: "Its agent has ended." };
  const host = ended(record.paneID);
  if (host && tracked?.status !== "working") return { kind: "ended", text: "Its agent ended in the middle of its work.", since: host.at };
  if (!(record.reportAt && now - record.reportAt * 1000 < STARTING_MS) && !hosted(record.paneID) && !runsAgent(record).ok) {
    return { kind: "ended", text: "Its agent has ended." };
  }
  if (tracked?.status === "working" && tracked.activityAt && now - tracked.activityAt >= stalledMs()) {
    return { kind: "silent", text: `No sign of life for ${silenceText(now - tracked.activityAt)}.`, since: iso(tracked.activityAt) };
  }
  if (tracked?.status !== "working" && tracked?.notTakenAt) return { kind: "not-begun", text: "It has not begun on a message.", since: iso(tracked.notTakenAt) };
  return undefined;
}
