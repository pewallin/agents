// An agent its provider rate-limits waits, sometimes for minutes, and shows nothing while it does:
// its page would say only "Working" and its coordinator would take it for hung. Kiro says so only
// in its own log (~/.kiro/logs/<start>-<pid>/kiro.log): an HTTP error on its model call, then the
// retry delay it applies, then the next model call once the delay is over.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { processTable } from "./processes.js";

/** How much of a log's end is read: the retry and the call after it are recent lines. */
const TAIL_BYTES = 256 * 1024;

export function kiroLogDir() {
  return path.join(os.homedir(), ".kiro", "logs");
}

/** A wait its provider imposes on an agent: when it tries again (ms), and the HTTP status that made it. */
export interface AgentRetry { until: number; status?: number; agent?: string }

/** The processes that run under a pane: its own and every descendant. */
export function paneProcesses(panePid: number | string, table = processTable()) {
  const pids = new Set();
  const stack = [Number(panePid)];
  while (stack.length) {
    const pid = stack.pop();
    if (!pid || pids.has(pid)) continue;
    pids.add(pid);
    for (const child of table.children.get(pid) || []) stack.push(child);
  }
  return pids;
}

function tail(file: string) {
  let handle;
  try {
    handle = fs.openSync(file, "r");
    const size = fs.fstatSync(handle).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(handle, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } catch {
    return "";
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

/**
 * Whether a Kiro log's end says its agent waits out a retry delay now: the last applied delay with
 * no model call after it. Answers when it tries again (ms) and the HTTP status that made it wait.
 */
export function kiroRetryFromLog(text: string, now = Date.now()) {
  let retry;
  let status;
  for (const line of String(text).split("\n")) {
    if (!line.includes('"message":"q')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const message = String(entry.message || "");
    const at = Date.parse(entry.timestamp || "");
    if (!Number.isFinite(at)) continue;
    if (message.startsWith("q.create_response.http_error")) {
      status = Number(/"statusCode":(\d+)/.exec(message)?.[1]) || undefined;
    } else if (message.startsWith("q-client-retry.retry-after-hint.applied")) {
      const delay = Number(/"clampedDelay":(\d+)/.exec(message)?.[1]);
      if (Number.isFinite(delay) && delay > 0) retry = { until: at + delay, status };
    } else if (message.startsWith("q.create_response.request") && retry && at >= retry.until - 1000) {
      retry = undefined;
    }
  }
  return retry && retry.until > now ? retry : undefined;
}

/** The retry a pane's Kiro waits out now, if it does: its log is the one named after one of the
 *  pane's processes. */
export function paneRetry(panePid: number | string, { now = Date.now(), table = undefined, logs = kiroLogDir() } = {}) {
  if (!panePid) return undefined;
  let names;
  try { names = fs.readdirSync(logs); } catch { return undefined; }
  const pids = paneProcesses(panePid, table || processTable());
  const mine = names.filter((name) => pids.has(Number(name.split("-").pop()))).sort();
  for (const name of mine.reverse()) {
    const retry = kiroRetryFromLog(tail(path.join(logs, name, "kiro.log")), now);
    if (retry) return { ...retry, agent: "kiro" };
  }
  return undefined;
}

/** What the page and the coordinator are told: "Kiro is rate limited (HTTP 429) and tries again at 09:12". */
export function retryText(retry: AgentRetry, name = "Kiro") {
  const clock = new Date(retry.until).toTimeString().slice(0, 5);
  return `${name} is rate limited${retry.status ? ` (HTTP ${retry.status})` : ""} and tries again at ${clock}`;
}
