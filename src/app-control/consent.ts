// An agent's command that asks the user first (agent-control spec, M5): the app answers
// `result.pending` with an id and shows the user a card. The command waits for the answer up to
// `--wait` seconds (50 by default) and then says it is still pending; `agents app pending <id>`
// reads it later. What agents ran is the app's activity log (M6), `agents app activity`.

import fs from "node:fs";
import path from "node:path";
import { getProductHome } from "../paths.js";
import { requestAppControl, requestID } from "./app-socket.js";
import { fail } from "./output.js";
import { sleep } from "./placement.js";
import type { CommandError, CommandParams, CommandResponse } from "./types.js";

export const DEFAULT_WAIT_SECONDS = 50;

/** An ask as the app has it: what it is about while it waits, its outcome once it does not. */
interface AskStatus {
  id: string;
  /** waiting, allowed, denied or lapsed. */
  state?: string;
  line?: string;
  detail?: string;
  result?: unknown;
  error?: CommandError;
}

/** One line of the app's activity log: a command an agent ran through it. */
export interface ActivityEntry { id: string; at: string; agent?: string; command?: string; target?: string; outcome?: string }

// How long to wait for the user's answer: `--wait <seconds>` (0 answers pending at once). The
// option is the CLI's own, so it is taken out of what goes to the app.
export function takeWaitSeconds(params: CommandParams) {
  if (params.wait === undefined) return DEFAULT_WAIT_SECONDS;
  const seconds = Number(params.wait);
  delete params.wait;
  if (!Number.isFinite(seconds) || seconds < 0) fail(64, "usage", "--wait takes the seconds to wait for the user's answer (0 or more; 50 by default).");
  return seconds;
}

// The ask an app's answer holds back, or undefined when the command ran (or failed) at once.
export function pendingAsk(response: CommandResponse | undefined): AskStatus | undefined {
  const pending = response?.ok !== false ? response?.result?.pending : undefined;
  return pending && typeof pending.id === "string" ? pending : undefined;
}

// What became of an ask, as the command's own answer: its result once the user allowed it and it
// ran, the app's error once denied or lapsed, undefined while it waits.
export function settledResponse(id: string | undefined, status: AskStatus | undefined) {
  if (!status || status.state === "waiting") return undefined;
  if (status.state === "allowed") {
    return status.error
      ? { id, ok: false, error: status.error, asked: { id: status.id, answer: "allowed" } }
      : { id, ok: true, result: status.result ?? {}, asked: { id: status.id, answer: "allowed" } };
  }
  const error = status.error ?? { code: status.state, message: status.state === "denied" ? "The user denied it." : "Nobody answered it." };
  return { id, ok: false, error, asked: { id: status.id, answer: status.state } };
}

// Still waiting when the wait ran out: the command has not run.
export function stillPending(id: string | undefined, ask: AskStatus) {
  return {
    id,
    ok: true,
    result: { pending: { id: ask.id, line: ask.line, ...(ask.detail ? { detail: ask.detail } : {}) } },
    note: `It waits for the user's answer on a card in your pane, and has not run. Read the answer later with \`agents app pending ${ask.id}\` (asks lapse after an hour); do not send the command again.`,
  };
}

export function readAsk(currentSocketPath: string, token: string, askID: string) {
  return requestAppControl(currentSocketPath, token, "consent.get", { request: askID }, "cli");
}

// Waits for the user's answer to an ask, reading it every half second until `seconds` ran out.
export async function awaitAnswer(currentSocketPath: string, token: string, response: CommandResponse, seconds: number, { read = readAsk, nap = sleep, now = Date.now, every = 500 } = {}): Promise<CommandResponse> {
  const ask = pendingAsk(response);
  if (!ask) return response;
  const deadline = now() + seconds * 1000;
  let last = ask;
  for (;;) {
    if (now() >= deadline) return stillPending(response.id, last);
    await nap(Math.min(every, Math.max(0, deadline - now())));
    const status = await read(currentSocketPath, token, ask.id);
    if (status.ok === false) return status;
    const settled = settledResponse(response.id, status.result);
    if (settled) return settled;
    last = status.result ?? last;
  }
}

// `agents app pending <id> [--wait <seconds>]`: how an ask stands now, or after waiting for it.
export async function runPending(currentSocketPath: string, token: string, askID: string, seconds: number) {
  const status = await readAsk(currentSocketPath, token, askID);
  if (status.ok === false) return status;
  const settled = settledResponse(status.id, status.result);
  if (settled || seconds <= 0) return settled ?? stillPending(status.id, status.result);
  return awaitAnswer(currentSocketPath, token, { id: status.id, ok: true, result: { pending: status.result } }, seconds);
}

export function activityLogPath(env = process.env) {
  return path.join(getProductHome(env), "logs", "activity.jsonl");
}

// The log as the app writes it, one entry a line; a later line of the same id (an ask's answer)
// takes the earlier one's place, and what is older than 30 days is left out.
export function readActivityLog(file = activityLogPath(), now = Date.now()): ActivityEntry[] {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  const byID = new Map<string, ActivityEntry>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry.id !== "string") continue;
    if (now - Date.parse(entry.at) > 30 * 24 * 3600 * 1000) continue;
    byID.delete(entry.id);
    byID.set(entry.id, entry);
  }
  return [...byID.values()];
}

// One row of `agents app activity` without --json: "12:04  Codex · beryl  Close vim  (denied)".
export function activityLine(entry: ActivityEntry) {
  const at = new Date(entry.at);
  const time = Number.isNaN(at.getTime()) ? "" : `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  const what = [entry.command, entry.target ? `→ ${entry.target}` : ""].filter(Boolean).join(" ");
  const mark = entry.outcome && entry.outcome !== "ran" && entry.outcome !== "allowed" ? `  (${entry.outcome})` : entry.outcome === "allowed" ? "  (you allowed)" : "";
  return `${time}  ${entry.agent || "An agent"}  ${what}${mark}`;
}

// `agents app activity [--json] [--limit <n>]`: what agents ran through the app, newest last;
// from the app, or from its log when the app is not running.
export async function runActivity(currentSocketPath: string, token: () => string, { limit, json }: { limit?: number; json?: boolean }) {
  let entries: ActivityEntry[];
  const fromLog = !fs.existsSync(currentSocketPath);
  if (fromLog) {
    entries = readActivityLog();
    if (limit) entries = entries.slice(-limit);
  } else {
    const response = await requestAppControl(currentSocketPath, token(), "activity.list", limit ? { limit } : {}, "cli");
    if (response.ok === false) return response;
    entries = response.result?.entries ?? [];
  }
  const id = requestID("cli");
  if (json) return { id, ok: true, result: { entries, ...(fromLog ? { from: activityLogPath() } : {}) } };
  return { id, ok: true, result: { lines: entries.map(activityLine), ...(fromLog ? { from: activityLogPath() } : {}) } };
}
