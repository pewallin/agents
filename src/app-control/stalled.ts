// A worker that works but shows no sign of life: its turn runs, and for minutes nothing in it
// moves (a request that never answers, an agent process that died with its turn open, a command
// that hangs). Its state stays "working", lines queued for it wait for a prompt that never comes,
// and without this nobody would know.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SCREEN_WORKING } from "./delivery.js";
import { agentSessionFile, readAgentStateForPane } from "./agent-state.js";
import { shellQuote } from "./launch.js";
import { sharedCLIPath } from "./briefs.js";
import { oneLine } from "./processes.js";
import { readJSON } from "./program.js";
import { parseSessionLog, sessionLogPath } from "../session-log.js";
import type { TrackedWorker } from "./types.js";

// How long a working worker may be without a sign of life before its coordinator hears of it
// (AGENTS_APP_STALLED_MS in tests).
export function stalledMs() {
  const ms = Number(process.env.AGENTS_APP_STALLED_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : 10 * 60 * 1000;
}

// From when `agents status` says how long a working worker has been quiet.
export const QUIET_WORKER_MS = 2 * 60 * 1000;

// What of a screen tells that an agent does something: not its working line, whose clock and
// spinner go on while nothing else does.
export function signOfLife(text: string | undefined) {
  return String(text || "").split("\n").filter(line => !SCREEN_WORKING.test(line)).join("\n").replace(/\d+/g, "0");
}

// The file of a worker's session that grows as it works: its session log (written by its pane's
// host), and its harness's own transcript.
function writtenAt(file: string | undefined) {
  try {
    return file ? fs.statSync(file).mtimeMs : 0;
  } catch {
    return 0;
  }
}

function logOf(agent: string | undefined, session: string | undefined) {
  try {
    return agent && session ? sessionLogPath(agent, session) : undefined;
  } catch {
    return undefined;
  }
}

// How often the session's files are looked at: a tick is 2 s, a stall minutes.
export const LOOK_EVERY_MS = 10 * 1000;

/** What the supervisor keeps of a worker's signs of life between its ticks. */
export interface TrackedActivity {
  activityAt?: number;
  /** The sha1 of the screen it last looked at. */
  seen?: string;
  lookedAt?: number;
  transcript?: { session?: string; file?: string };
}

interface ActivityLook {
  now: number;
  paneID: string;
  text?: string;
  agent?: string;
  session?: string;
  deliveredAt?: number;
  sessionFile?: (paneID: string) => { file?: string } | undefined;
}

/**
 * When a worker last showed a sign of life: its screen changed, its session was written to, its
 * hooks reported, or a line went in. `tracked` keeps it (activityAt) between ticks; a worker that
 * has just begun to work counts from then.
 */
export function noteActivity(tracked: TrackedActivity, { now, paneID, text, agent, session, deliveredAt = 0, sessionFile = agentSessionFile }: ActivityLook) {
  const seen = crypto.createHash("sha1").update(signOfLife(text)).digest("hex");
  let at = tracked.activityAt || now;
  // A supervisor that started anew has not seen the screen change.
  if (tracked.seen !== undefined && seen !== tracked.seen) at = now;
  tracked.seen = seen;
  if (now - (tracked.lookedAt || 0) >= LOOK_EVERY_MS) {
    tracked.lookedAt = now;
    if (!tracked.transcript || tracked.transcript.session !== session) tracked.transcript = { session, file: sessionFile(paneID)?.file };
    const hookAt = (Number(readAgentStateForPane(paneID)?.ts) || 0) * 1000;
    at = Math.max(at, hookAt, writtenAt(logOf(agent, session)), writtenAt(tracked.transcript.file));
  }
  tracked.activityAt = Math.max(at, deliveredAt);
  return tracked.activityAt;
}

// What of a tracked worker outlives its supervisor (a JSON.stringify replacer): not what the next
// tick sees anyway, and the time of its last sign of life only to the half minute, so a worker at
// work does not have the file written every tick.
const FLEETING = new Set(["seen", "lookedAt", "transcript"]);
export function savedWorkerField(key: string, value: unknown) {
  if (FLEETING.has(key)) return undefined;
  return key === "activityAt" ? Math.floor((value as number) / 30000) * 30000 : value;
}

// How many minutes a working worker has been without a sign of life, as the supervisor saw it;
// nothing while it is under two.
export function quietMinutes(program: string, uuid: string, now = Date.now()) {
  const tracked = uuid && readJSON<{ workers?: Record<string, TrackedWorker> }>(path.join(program, ".run", "workers.json"), {}).workers?.[uuid];
  if (!tracked || tracked.status !== "working" || !tracked.activityAt) return undefined;
  const quiet = now - tracked.activityAt;
  return quiet >= QUIET_WORKER_MS ? Math.floor(quiet / 60000) : undefined;
}

// What a worker last did, as its session log has it: its last step, or the last words it wrote.
export function lastStep(agent: string | undefined, session: string | undefined) {
  const file = logOf(agent, session);
  if (!file) return undefined;
  try {
    const line = parseSessionLog(fs.readFileSync(file, "utf8")).filter(entry => ["tool", "agent"].includes(entry.kind)).pop();
    if (!line) return undefined;
    return line.kind === "tool" ? oneLine(line.title || line.toolKind || "a step", 160) : oneLine(line.text || "", 160);
  } catch {
    return undefined;
  }
}

export function stalledLine(task: string, minutes: number, step: string | undefined) {
  const cli = shellQuote(sharedCLIPath());
  const last = step ? ` The last thing it did: "${step}".` : "";
  return `Worker ${task} has shown no sign of life for ${minutes} minutes, though its turn still runs.${last} A line you queue for it waits until that turn ends, which may be never. Ask it once with ${cli} send --to ${task} --mode steer "<what you want to know>" and set ${cli} remind for 3 minutes; if it is still silent then, ${cli} respawn ${task} --replace --why "<why>" starts it again on its brief and report (what it had not committed stays in its folder). If its brief says a step takes this long, leave it. Tell the user in one sentence either way, and leave its work to it: do not do it yourself.`;
}
