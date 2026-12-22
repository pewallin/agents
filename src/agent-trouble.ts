// What an agent got into when its turn did not end well, one model for every agent: out of usage,
// held back by its provider, not logged in, and so on, and when its limit opens again
// (Peter, 2026-12-21: "we need much better detection of when an agent gets into trouble or runs
// out of tokens"). Before, each place knew its own agent's words.
//
// How a turn ended is read from the agent's own session file first: it is written by the agent
// itself, in its terminal and in Chat alike, with a code rather than words. An ACP error, a reply
// that is an error, or the line on the screen are read where the file says nothing.
//   Codex        its rollout ends every turn: `task_complete`, with `error.codex_error_info` when it
//                failed, or `turn_aborted`. `token_count` says when each usage window resets.
//                It runs no hook for a failed turn.
//   Claude Code  its transcript: an assistant line with `isApiErrorMessage`, `error` (a code) and the
//                words, "You've hit your session limit · resets 3pm (Europe/Stockholm)". Its retries
//                before that are `system` lines, so the message is the last word. An interrupted turn
//                ends on "[Request interrupted by user]".
//   Copilot      its events.jsonl: `session.error` with `errorType`. It may go on after one.
//   Pi           its session: an assistant message with `stopReason: "error"`. It may go on after one.
//   Kiro         Kiro 3's transcript says when a turn ended and whether it was cancelled, but not
//                what failed: that is its ACP error, or its words.
import { statSync } from "node:fs";
import { agentKind, jsonLinesSince, sessionFile } from "./turn-usage.js";
import { monthNumber, zonedTimestamp } from "./usage.js";

/**
 * usage: its plan's limit is used up; it opens again by itself. throttled: its provider holds it
 * back for a while. provider: its provider is down or cannot be reached. login: it is not logged
 * in. billing: money (credits, a spend limit). context: its session is too large. model: the model
 * it was given is not there. refused: its provider takes no such request. other: anything else.
 */
export type TroubleKind = "usage" | "throttled" | "provider" | "login" | "billing" | "context" | "model" | "refused" | "other";

export interface Trouble {
  kind: TroubleKind;
  /** When its limit opens again (ISO), where the agent said it. */
  resetsAt?: string;
}

/** How the agent's own file says its latest turn ended. */
export interface SessionTurnEnd {
  at: number;
  outcome: "ok" | "failed" | "stopped";
  /** Its error in the agent's own words. */
  text?: string;
  trouble?: Trouble;
  /** The agent writes this only once the turn is over; without it, it may still go on by itself. */
  final: boolean;
}

const fields = (value: unknown): Record<string, any> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : undefined);
const timeOf = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : NaN);
const plain = (text: string): string => text.replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();

// ---------------------------------------------------------------- what kind

/** The kind an error's words say, for agents that give no code (Kiro, a line on the screen). */
export function troubleKindOf(text: string): TroubleKind {
  const words = plain(text);
  if (/\b(authentication required|not (logged|signed) in|log(in|ged in)? (has )?expired|please (run )?\/?login|run \/login|sign in again|re-?authenticate|invalid (x-)?api.?key|unauthorized|401)\b/i.test(words)) return "login";
  // A bought extra that is spent beside a plan's window that opens again ("monthly spend limit · your
  // 5-hour limit resets 5:20pm"): it is the window that is waited for (Peter's Claude, 2026-12-22).
  if (/\b(\d+-hour|session|daily|weekly) limit (resets|opens|renews)\b/i.test(words)) return "usage";
  if (/\bcredit balance\b|\bspend(ing)? (limit|cap)\b|\bpayment\b|\bbilling\b|\b402\b(?!.*quota)/i.test(words) && !/usage limit/i.test(words)) return "billing";
  if (/\b(usage|session|weekly|monthly|daily|5-hour|opus|sonnet) limit\b|\bquota\b|\bout of (usage|tokens|credits|requests)\b|\b(hit|reached|exceeded) your (\w+ ){0,3}limit\b/i.test(words)) return "usage";
  if (/\bcontext (window|length|limit)\b|\bprompt is too long\b|\btoo many (input )?tokens\b/i.test(words)) return "context";
  if (/\brate.?limit|\btoo many requests\b|\bthrottl|\b429\b/i.test(words)) return "throttled";
  if (/\bmodel\b.{0,80}\b(not found|does not exist|not available|not supported|unknown)\b/i.test(words)) return "model";
  if (/\boverloaded\b|\bhigh demand\b|\b(internal server error|bad gateway|service unavailable|gateway timeout)\b|\b(status|http|error:?|code) ?5\d\d\b|\bstream disconnected\b|\b(connection|network) (error|reset|refused|failed|lost)\b|\btimed out\b|\bECONN|\bENOTFOUND\b|\bfetch failed\b|\bcould not (connect|reach)\b|\bunable to connect\b/i.test(words)) return "provider";
  return "other";
}

/** The kind an HTTP status says, where it says one. */
function kindOfStatus(status: unknown): TroubleKind | undefined {
  const code = Number(status);
  if (code === 401 || code === 403) return "login";
  if (code === 402) return "billing";
  if (code === 429) return "throttled";
  if (code >= 500) return "provider";
  return undefined;
}

const CODEX_KINDS: Record<string, TroubleKind> = {
  usage_limit_exceeded: "usage",
  session_budget_exceeded: "billing",
  rate_limit_exceeded: "throttled",
  server_overloaded: "provider",
  internal_server_error: "provider",
  unauthorized: "login",
  context_window_exceeded: "context",
  model_not_found: "model",
  bad_request: "refused",
};

/** Codex's `codex_error_info`: a name, or one with its HTTP status. */
function codexKind(info: unknown, text: string): TroubleKind {
  const detail = fields(info);
  const name = typeof info === "string" ? info : detail ? Object.keys(detail)[0] ?? "" : "";
  if (CODEX_KINDS[name]) return CODEX_KINDS[name];
  if (/spend_limit/.test(name)) return "billing";
  const said = kindOfStatus(fields(detail?.[name])?.http_status_code);
  if (said) return said;
  // The connection to its provider, with no status: it never answered.
  if (/^(http_connection|response_stream|response_too_many)/.test(name)) return "provider";
  return troubleKindOf(text);
}

const CLAUDE_KINDS: Record<string, TroubleKind> = {
  authentication_failed: "login",
  oauth_org_not_allowed: "login",
  cloud_credential_error: "login",
  billing_error: "billing",
  account_on_hold: "billing",
  model_not_found: "model",
  server_error: "provider",
  overloaded: "provider",
};

/** Claude's error code. Its plan's limit and a held-back request are both `rate_limit`: the words tell. */
function claudeKind(code: unknown, text: string): TroubleKind {
  const said = troubleKindOf(text);
  if (code === "rate_limit") return said === "billing" ? said : said === "usage" || resetTime(text, Date.now()) ? "usage" : "throttled";
  if (said === "usage" && CLAUDE_KINDS[String(code)] === "billing") return said;
  if (code === "invalid_request") return said === "context" || said === "billing" ? said : "refused";
  return CLAUDE_KINDS[String(code)] ?? said;
}

const COPILOT_KINDS: Record<string, TroubleKind> = {
  quota: "usage", rate_limit: "throttled", authentication: "login", authorization: "login", policy: "refused", context_limit: "context",
};

// ---------------------------------------------------------------- when it opens again

const UNIT_MS: Array<[RegExp, number]> = [[/^d/i, 86_400_000], [/^h/i, 3_600_000], [/^m/i, 60_000], [/^s/i, 1_000]];

/** When an error's words say its limit opens again (ISO): "try again at 10:55 PM", "Dec 24th, 2026
 *  10:55 PM", "resets 3pm (Europe/Stockholm)", "resets in 2h 5m"; a monthly quota with no time
 *  opens on the first of the next month. `now`: when it was said. */
export function resetTime(text: string, now: number): string | undefined {
  const words = plain(text);
  const about = /\b(?:resets?|try again|retry|available again|renews?|refresh(?:es)?|until)\b(.*)$/i.exec(words)?.[1];
  if (about !== undefined) {
    const iso = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/.exec(about)?.[0];
    if (iso && Number.isFinite(Date.parse(iso))) return new Date(iso).toISOString();
    const span = /^\s*(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:d|h|m|s)[a-z]*[\s,]*(?:and\s+)?)+)/i.exec(about)?.[1];
    if (span) {
      let ms = 0;
      for (const [, count, unit] of span.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) ms += Number(count) * (UNIT_MS.find(([name]) => name.test(unit))?.[1] ?? 0);
      if (ms > 0) return new Date(now + ms).toISOString();
    }
    const at = clockTime(about, now);
    if (at) return at;
  }
  if (/\bmonthly\b/i.test(words) && troubleKindOf(words) === "usage") {
    const date = new Date(now);
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString();
  }
  return undefined;
}

function clockTime(text: string, now: number): string | undefined {
  const zone = /\(([A-Za-z_]+(?:\/[A-Za-z0-9_+\-/]+)?)\)/.exec(text)?.[1] ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  const match = /^\W*(?:at |on )?(?:([A-Za-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,?(?: (\d{4}),?)?(?: at)? ?)?(?:(\d{1,2})(?::(\d{2}))? ?(am|pm)?)?(?=$|\W)/i.exec(text);
  if (!match) return undefined;
  const [, monthName, dayText, yearText, hourText, minuteText, half] = match;
  const month = monthName ? monthNumber(monthName) : undefined;
  if (monthName && !month) return undefined;
  if (!month && (hourText === undefined || (minuteText === undefined && !half))) return undefined;
  let hour = Number(hourText ?? 0);
  const minute = Number(minuteText ?? 0);
  if (hour > 23 || minute > 59 || (half && (hour < 1 || hour > 12))) return undefined;
  if (half) hour = hour % 12 + (half.toLowerCase() === "pm" ? 12 : 0);
  // The day it is where the time is given, from the zone's own calendar.
  let today: number[];
  try {
    today = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now)).split("-").map(Number);
  } catch { return undefined; }
  if (month) {
    const years = yearText ? [Number(yearText)] : [today[0], today[0] + 1];
    return years.map((year) => zonedTimestamp(year, month, Number(dayText), hour, minute, zone)).find((value) => value !== undefined && (yearText || Date.parse(value) >= now - 120_000));
  }
  for (const add of [0, 1]) {
    const day = new Date(Date.UTC(today[0], today[1] - 1, today[2] + add));
    const value = zonedTimestamp(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, zone);
    // Said to the minute: one that has just passed is this one, not tomorrow's.
    if (value && Date.parse(value) >= now - 120_000) return value;
  }
  return undefined;
}

/** What an error's words say of the trouble, with the kind its code gave when it had one. */
export function troubleOf(text: string, now = Date.now(), kind: TroubleKind = troubleKindOf(text)): Trouble {
  const resetsAt = kind === "usage" || kind === "throttled" ? resetTime(text, now) : undefined;
  return { kind, ...(resetsAt ? { resetsAt } : {}) };
}

// ---------------------------------------------------------------- how a turn ended, by its file

/** Codex's usage windows that are used up: it opens again when the last of them does. */
function codexReset(limits: Record<string, any> | undefined): string | undefined {
  const used = [limits?.primary, limits?.secondary].map(fields).filter((window) => window && Number(window.used_percent) >= 99.5 && Number(window.resets_at) > 0);
  return used.length ? new Date(Math.max(...used.map((window) => Number(window!.resets_at))) * 1000).toISOString() : undefined;
}

export function codexTurnEnd(entries: unknown[], since: number): SessionTurnEnd | undefined {
  let limits: Record<string, any> | undefined;
  let end: SessionTurnEnd | undefined;
  for (const entry of entries) {
    const line = fields(entry);
    const payload = fields(line?.payload);
    if (line?.type !== "event_msg" || !payload) continue;
    if (payload.type === "token_count" && fields(payload.rate_limits)) limits = payload.rate_limits;
    const at = timeOf(line.timestamp);
    if (!(at >= since)) continue;
    if (payload.type === "task_started" || payload.type === "turn_started") end = undefined;
    else if (payload.type === "turn_aborted") end = { at, outcome: "stopped", final: true };
    else if (payload.type === "task_complete" || payload.type === "turn_complete") {
      const error = fields(payload.error);
      if (!error) { end = { at, outcome: "ok", final: true }; continue; }
      const text = plain(String(error.message ?? "")) || "its turn failed";
      const kind = codexKind(error.codex_error_info, text);
      const resetsAt = kind === "usage" ? codexReset(limits) : undefined;
      end = { at, outcome: "failed", text, trouble: resetsAt ? { kind, resetsAt } : troubleOf(text, at, kind), final: true };
    }
  }
  return end;
}

const messageText = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((part) => (fields(part)?.type === "text" ? String(part.text ?? "") : "")).join("") : "";

export function claudeTurnEnd(entries: unknown[], since: number): SessionTurnEnd | undefined {
  let end: SessionTurnEnd | undefined;
  for (const entry of entries) {
    const line = fields(entry);
    if ((line?.type !== "user" && line?.type !== "assistant") || line.isSidechain) continue;
    const at = timeOf(line.timestamp);
    if (!(at >= since)) continue;
    const text = messageText(fields(line.message)?.content);
    if (line.type === "assistant" && line.isApiErrorMessage) {
      const said = plain(text) || "its model call failed";
      // An answer cut at its longest is one it goes on from by itself.
      end = { at, outcome: "failed", text: said, trouble: troubleOf(said, at, claudeKind(line.error, said)), final: line.error !== "max_output_tokens" };
    } else end = line.type === "user" && text.startsWith("[Request interrupted by user") ? { at, outcome: "stopped", final: true } : undefined;
  }
  return end;
}

export function copilotTurnEnd(entries: unknown[], since: number): SessionTurnEnd | undefined {
  let end: SessionTurnEnd | undefined;
  for (const entry of entries) {
    const line = fields(entry);
    const at = timeOf(line?.timestamp);
    if (!(at >= since)) continue;
    const data = fields(line?.data);
    if (line?.type === "session.error" && data) {
      const text = plain(String(data.message ?? "")).replace(/^Error:\s*/, "").replace(/\s*\(Request ID: [^)]*\)$/i, "") || "its model call failed";
      const kind = COPILOT_KINDS[String(data.errorType)] ?? kindOfStatus(data.statusCode) ?? troubleKindOf(text);
      end = { at, outcome: "failed", text, trouble: troubleOf(text, at, kind), final: false };
    } else if (line?.type === "user.message" || line?.type === "assistant.message") end = undefined;
  }
  return end;
}

export function piTurnEnd(entries: unknown[], since: number): SessionTurnEnd | undefined {
  let end: SessionTurnEnd | undefined;
  for (const entry of entries) {
    const line = fields(entry);
    const message = fields(line?.message);
    const at = timeOf(line?.timestamp);
    if (!message || !(at >= since)) continue;
    end = undefined;
    if (message.role !== "assistant") continue;
    if (message.stopReason === "aborted") end = { at, outcome: "stopped", final: false };
    if (message.stopReason === "error") {
      const text = plain(String(message.errorMessage ?? "")) || "its model call failed";
      end = { at, outcome: "failed", text, trouble: troubleOf(text, at), final: false };
    }
  }
  return end;
}

export function kiroTurnEnd(entries: unknown[], since: number): SessionTurnEnd | undefined {
  let end: SessionTurnEnd | undefined;
  for (const entry of entries) {
    const line = fields(entry);
    const payload = fields(line?.payload);
    const at = timeOf(line?.timestamp);
    if (!(at >= since)) continue;
    if (payload?.type === "turn_start") end = undefined;
    // Any other reason is not known to be a good end: its error or its hooks say.
    if (payload?.type === "turn_end") end = payload.stopReason === "cancelled" ? { at, outcome: "stopped", final: true } : payload.stopReason === "end_turn" ? { at, outcome: "ok", final: true } : undefined;
  }
  return end;
}

const READERS: Record<string, (entries: unknown[], since: number) => SessionTurnEnd | undefined> = {
  codex: codexTurnEnd, claude: claudeTurnEnd, copilot: copilotTurnEnd, pi: piTurnEnd, kiro: kiroTurnEnd,
};

const looked = new Map<string, { size: number; mtimeMs: number; since: number; end?: SessionTurnEnd }>();

/**
 * How the agent's own session file says the turn begun at or after `since` (ms) ended; undefined
 * while it says nothing of an end, or for an agent that keeps none. Asked every tick of a turn in
 * a terminal, so a file that has not changed is not read again.
 */
export function sessionTurnEnd(agent: string, session: string | undefined, since: number, file = session ? sessionFile(agent, session) : undefined): SessionTurnEnd | undefined {
  const reader = READERS[agentKind(agent)];
  if (!reader || !file) return undefined;
  let stat: { size: number; mtimeMs: number };
  try { stat = statSync(file); } catch { return undefined; }
  const known = looked.get(file);
  if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs && known.since === since) return known.end;
  // Codex says its limits in an event before the turn's end: a little earlier is read too.
  const end = reader(jsonLinesSince(file, since - 60_000), since);
  looked.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, since, ...(end ? { end } : {}) });
  return end;
}
