// `agents diagnostics` (and the app's Help › Export Diagnostics…): what we need to find out why
// something went wrong on a user's Mac, in one text file they can send. The agent feedback log
// (whole, up to the end of the range), versions, and every log line and state file of the agents'
// projects and panes from a time range, with secrets taken out.
//
// The feedback log can be cleared of what an export included (--clear-feedback); entries older
// than FEEDBACK_KEPT_DAYS are dropped when a new one is written (app-control/feedback.ts).

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { feedbackDirectory, feedbackLogPath } from "./app-control/feedback.js";
import { amount, costText, readProjectUsage, sumUsage, usageReport } from "./project-usage.js";
import { tokenTotal } from "./turn-usage.js";
import { getProductHome, getProgramsDir, getRuntimeDir, getRuntimeTempDir, getCommonHome } from "./paths.js";

export const DEFAULT_RANGE_MS = 60 * 60 * 1000;
// A log section keeps its last lines past this many bytes; a state file is left out past it.
const MAX_SECTION_BYTES = 2 * 1024 * 1024;
const MAX_STATE_FILE_BYTES = 256 * 1024;
// Only the end of a log this large is read: a range in its first part is not found.
const MAX_READ_BYTES = 32 * 1024 * 1024;
const VERSION_TIMEOUT_MS = 5000;
const APP_LOG_TIMEOUT_MS = 30000;

export type Range = { since: number; until: number };

export class DiagnosticsUsageError extends Error {}

// ─── Time range ──────────────────────────────────────────────────────────────

const UNIT_MS: Record<string, number> = { m: 60e3, min: 60e3, h: 3600e3, d: 86400e3 };

/** A time as the user writes it: `now`, an age (`90m`, `2h`, `1d`), a clock time today
 *  (`10:40`; yesterday's when that is still to come), or a date and time (`2026-12-10 10:40`,
 *  local unless it names a zone). */
export function parseTime(text: string, now = Date.now()): number {
  const value = String(text ?? "").trim();
  if (value === "now") return now;
  const age = value.match(/^(\d+(?:\.\d+)?)\s*(m|min|h|d)$/i);
  if (age) return now - Number(age[1]) * UNIT_MS[age[2].toLowerCase()];
  const clock = value.match(/^(\d{1,2})[:.](\d{2})$/);
  if (clock) {
    const day = new Date(now);
    day.setHours(Number(clock[1]), Number(clock[2]), 0, 0);
    let at = day.getTime();
    if (at > now + 60e3) at -= 86400e3;
    return at;
  }
  const at = Date.parse(value.replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, "$1T$2"));
  if (Number.isNaN(at)) {
    throw new DiagnosticsUsageError(`'${value}' is not a time: give now, an age (30m, 2h, 1d), a clock time (10:40) or a date and time (2026-12-10 10:40).`);
  }
  return at;
}

/** --since and --until; the last hour when neither is given, an hour before --until without --since. */
export function parseRange(since: string | undefined, until: string | undefined, now = Date.now()): Range {
  const end = until ? parseTime(until, now) : now;
  const start = since ? parseTime(since, now) : end - DEFAULT_RANGE_MS;
  if (!(start < end)) throw new DiagnosticsUsageError("--since must come before --until.");
  return { since: start, until: end };
}

// ─── Lines in the range ──────────────────────────────────────────────────────

const TIME_KEYS = ["ts", "at", "time", "timestamp", "startedAt", "createdAt", "updatedAt", "endedAt"];
const TEXT_TIME = /^\[?(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2})?/;

function epoch(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e11 ? value * 1000 : value;
  if (typeof value === "string") {
    const at = Date.parse(value);
    return Number.isNaN(at) ? undefined : at;
  }
  return undefined;
}

/** When a log line happened: a JSON line's ts/at/…, or a leading date and time. */
export function lineTime(line: string): number | undefined {
  if (line.startsWith("{")) {
    try {
      const entry = JSON.parse(line);
      for (const key of TIME_KEYS) {
        const at = epoch(entry?.[key]);
        if (at !== undefined) return at;
      }
    } catch {
      // Not JSON after all; try the text form.
    }
  }
  const match = line.match(TEXT_TIME);
  if (!match) return undefined;
  const at = Date.parse(`${match[1]}T${match[2]}${match[3] ?? ""}`);
  return Number.isNaN(at) ? undefined : at;
}

/** The lines from the range; a line without a time goes with the line before it (a stack, the
 *  rest of a message). */
export function linesInRange(text: string, range: Range): string[] {
  const kept: string[] = [];
  let keep = false;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const at = lineTime(line);
    if (at !== undefined) keep = at >= range.since && at <= range.until;
    if (keep) kept.push(line);
  }
  return kept;
}

// ─── Secrets ─────────────────────────────────────────────────────────────────

const SECRET_KEY = /token|secret|passw|cookie|authori[sz]ation|api[_-]?key|credential|private[_-]?key|^act$|^env$|^environment$/i;
const SECRET_TEXT: [RegExp, string][] = [
  [/(\bsent-from=\\?")[^"\\]*/g, "$1[left out]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [redacted]"],
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, "[redacted]"],
  [/([?&](?:token|access_token|key|api_key|auth|sig|signature|code|password)=)[^&\s"'<>]+/gi, "$1[redacted]"],
  [/\b((?:[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|APIKEY|COOKIE|CREDENTIALS?)[A-Z0-9_]*)\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/g, "$1[redacted]"],
  [/((?:--token|--password|--api-key|--secret|--link)[= ])\S+/g, "$1[redacted]"],
  [/(?<![?&\w])("?(?:token|secret|password|cookie|authorization|apiKey|api_key)"?\s*[:=]\s*)(?!"?\[redacted\])("[^"]*"|[^\s,}&]+)/gi, "$1\"[redacted]\""],
];

function redactValue(value: unknown, key = ""): unknown {
  // The user's devices and their names (app-control/sent-from.ts) never leave their computers.
  if (key === "sentFrom") return "[left out]";
  if (key && SECRET_KEY.test(key) && typeof value === "string" && value !== "") return "[redacted]";
  if (key && SECRET_KEY.test(key) && value && typeof value === "object" && /cookie|credential|secret|passw|^env$|^environment$/i.test(key)) return "[redacted]";
  if (Array.isArray(value)) return value.map(item => redactValue(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactValue(item, name)]));
  }
  return typeof value === "string" ? redactText(value) : value;
}

/** Whether a text holds what looks like a key or a password: to be looked at before it is kept. */
export const hasSecret = (text: string) => redactText(text) !== text;

function redactText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_TEXT) out = out.replace(pattern, replacement);
  return out;
}

/** A line or file with tokens, passwords, cookies and environments taken out: by key in JSON,
 *  by their usual shapes in text. */
export function redact(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const value = JSON.parse(trimmed);
      return JSON.stringify(redactValue(value), null, text.includes("\n") ? 2 : undefined);
    } catch {
      // Not JSON; the text rules below.
    }
  }
  return redactText(text);
}

// ─── Gathering ───────────────────────────────────────────────────────────────

type Section = { title: string; body: string; note?: string };

function readTail(file: string): { text: string; cut: boolean } {
  const size = fs.statSync(file).size;
  if (size <= MAX_READ_BYTES) return { text: fs.readFileSync(file, "utf8"), cut: false };
  const handle = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(MAX_READ_BYTES);
    fs.readSync(handle, buffer, 0, MAX_READ_BYTES, size - MAX_READ_BYTES);
    const text = buffer.toString("utf8");
    return { text: text.slice(text.indexOf("\n") + 1), cut: true };
  } finally {
    fs.closeSync(handle);
  }
}

function modified(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function capped(lines: string[]): { body: string; note?: string } {
  let bytes = 0;
  let first = lines.length;
  while (first > 0 && bytes + lines[first - 1].length + 1 <= MAX_SECTION_BYTES) {
    first -= 1;
    bytes += lines[first].length + 1;
  }
  return { body: lines.slice(first).join("\n"), note: first > 0 ? `first ${first} of ${lines.length} lines left out (size cap)` : undefined };
}

/** A log's lines from the range, or nothing when the file has none. */
function logSection(file: string, title: string, range: Range): Section | undefined {
  if (!fs.existsSync(file) || modified(file) < range.since) return undefined;
  const { text, cut } = readTail(file);
  const lines = linesInRange(text, range).map(redact);
  if (lines.length === 0) return undefined;
  const { body, note } = capped(lines);
  return { title, body, note: [cut ? "only the file's last 32 MB were read" : undefined, note].filter(Boolean).join("; ") || undefined };
}

/** A state file changed at or after the range's start, whole. */
function stateSection(file: string, title: string, range: Range): Section | undefined {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile() || modified(file) < range.since) return undefined;
  const size = fs.statSync(file).size;
  if (size > MAX_STATE_FILE_BYTES) return { title, body: "", note: `left out: ${size} bytes` };
  return { title, body: redact(fs.readFileSync(file, "utf8")).trimEnd(), note: `changed ${new Date(modified(file)).toISOString()}` };
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** Shortens the user's home to ~ in titles. */
function shown(file: string, home: string): string {
  return file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
}

function projectName(dir: string): string {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "program.json"), "utf8"));
    if (typeof meta?.name === "string" && meta.name.trim()) return meta.name.trim();
  } catch {
    // The folder's name below.
  }
  return path.basename(dir);
}

const PROJECT_LOGS = ["conversation.jsonl", "runs.jsonl", "coordinators.jsonl", "thread.jsonl", ".run/supervisor.log"];
const PROJECT_STATE = ["program.json", "now.json", "usage.json", ".run/supervisor.json", ".run/workers.json", ".run/told-failures.json", ".run/reminded-turns.json", ".run/home-notices.json"];
const PROJECT_STATE_DIRS = [".run/messages", ".run/delivery", ".run/questions", ".run/sent"];
const TASK_LOGS = ["conversation.jsonl", "runs.jsonl", "sessions.jsonl"];
const TASK_STATE = ["task.json", "now.json", "report.json", "usage.json"];

function projectActive(dir: string, range: Range): boolean {
  const files = [...PROJECT_LOGS, ...PROJECT_STATE].map(name => path.join(dir, name));
  for (const task of listDir(path.join(dir, "tasks"))) files.push(...TASK_LOGS.map(name => path.join(dir, "tasks", task, name)));
  return files.some(file => modified(file) >= range.since);
}

function queueSections(dir: string, range: Range, home: string): Section[] {
  const queue = path.join(dir, ".queue");
  if (!fs.existsSync(queue)) return [];
  const listing: string[] = [];
  const sections: Section[] = [];
  for (const box of listDir(queue)) {
    const boxDir = path.join(queue, box);
    const entries = listDir(boxDir);
    listing.push(`${box}/ ${entries.length} entr${entries.length === 1 ? "y" : "ies"}`);
    for (const entry of entries) {
      const file = path.join(boxDir, entry);
      const at = modified(file);
      listing.push(`  ${entry}  ${new Date(at).toISOString()}`);
      const section = stateSection(file, shown(file, home), range);
      if (section) sections.push(section);
    }
  }
  return [{ title: shown(queue, home), body: listing.join("\n"), note: "every queued entry" }, ...sections];
}

export const USAGE_DAYS = 7;

/**
 * What the project spent, numbers only, whatever range the export covers (Peter, 2026-12-21: the
 * burn of a day showed nowhere in an export of its last hour): its last USAGE_DAYS days by day,
 * the coordinator's turns by cause over them, and each turn of the last 24 hours, from its
 * records (project-usage.ts). The records' words keep the export's own range.
 */
export function usageSection(dir: string, range: Range, home: string, read: typeof readProjectUsage = readProjectUsage): Section | undefined {
  const until = range.until;
  const usage = read(dir, { since: until - USAGE_DAYS * 86_400_000, until });
  if (usage.turns.length === 0 && usage.screenings.length === 0) return undefined;
  const report = usageReport(usage);
  const lines: string[] = [];
  lines.push("day        turns  coordinator  threads  screener  not read");
  for (const day of report.days) {
    lines.push(`${day.day} ${String(day.coordinator.turns + day.threads.turns).padStart(5)}  ${costText(day.coordinator) || amount(tokenTotal(day.coordinator.tokens))}  |  ${costText(day.threads) || amount(tokenTotal(day.threads.tokens))}  |  ${day.screener.turns ? costText(day.screener) || String(day.screener.turns) : "-"}  |  ${day.notRead.join("; ") || "-"}`);
  }
  lines.push("", `coordinator turns by cause (${USAGE_DAYS} days):`);
  for (const row of report.coordinatorByCause) {
    lines.push(`${row.name}: ${row.turns} turns${row.quiet ? ` (${row.quiet} quiet)` : ""}, in ${amount(row.tokens.input)}, cached ${amount(row.tokens.cachedRead)}, out ${amount(row.tokens.output)}${costText(row) ? `, ${costText(row)}` : ""}`);
  }
  for (const row of report.records) {
    lines.push(`${row.record}: ${row.turns} turns (${row.agents.join(", ")}), ${amount(tokenTotal(row.tokens))} tokens${costText(row) ? `, ${costText(row)}` : ""}`);
  }
  if (report.screener) lines.push(`note screener: ${report.screener.turns} screenings, woke ${report.screener.woke}, held ${report.screener.held}${costText(report.screener) ? `, ${costText(report.screener)}` : ""}`);
  lines.push("", "turns, last 24 h:");
  for (const turn of usage.turns.filter((item) => Date.parse(item.at) >= until - 86_400_000)) {
    const tokens = turn.usage?.tokens;
    const numbers = turn.usage?.read
      ? [tokens ? `in ${tokens.input}, cached ${tokens.cachedRead}, write ${tokens.cacheWrite}, out ${tokens.output}` : "", costText(sumUsage([turn])) + (turn.usage.costWith ? " with the compaction before it" : "")].filter(Boolean).join(", ")
      : `not read: ${turn.usage?.why ?? "no usage on its end"}`;
    lines.push(`${turn.at} ${turn.record} ${turn.agent}${turn.model ? ` ${turn.model}` : ""} ${turn.cause}${turn.ms !== undefined ? ` ${(turn.ms / 1000).toFixed(1)}s` : ""}${turn.outcome ? ` ${turn.outcome}` : ""}${turn.filled ? " (from files)" : ""} ${numbers}`);
  }
  return { title: `${shown(dir, home)} token use (${USAGE_DAYS} days)`, body: lines.join("\n"), note: "numbers only; dollars the agent's own or list price (est.)" };
}

function projectSections(dir: string, range: Range, home: string): Section[] {
  const sections: Section[] = [];
  const add = (section: Section | undefined) => { if (section) sections.push(section); };
  for (const name of PROJECT_LOGS) add(logSection(path.join(dir, name), shown(path.join(dir, name), home), range));
  for (const name of PROJECT_STATE) add(stateSection(path.join(dir, name), shown(path.join(dir, name), home), range));
  for (const sub of PROJECT_STATE_DIRS) {
    for (const entry of listDir(path.join(dir, sub))) {
      const file = path.join(dir, sub, entry);
      add(stateSection(file, shown(file, home), range));
    }
  }
  sections.push(...queueSections(dir, range, home));
  add(usageSection(dir, range, home));
  for (const task of listDir(path.join(dir, "tasks"))) {
    const taskDir = path.join(dir, "tasks", task);
    const logs = TASK_LOGS.map(name => logSection(path.join(taskDir, name), shown(path.join(taskDir, name), home), range)).filter(Boolean) as Section[];
    if (logs.length === 0 && !TASK_STATE.some(name => modified(path.join(taskDir, name)) >= range.since)) continue;
    sections.push(...logs);
    for (const name of TASK_STATE) add(stateSection(path.join(taskDir, name), shown(path.join(taskDir, name), home), range));
  }
  return sections;
}

function logFilesIn(dir: string, pattern = /\.log(\.\d+)?$/): string[] {
  return listDir(dir).filter(name => pattern.test(name)).map(name => path.join(dir, name));
}

function run(command: string, args: string[], timeout: number, env = process.env): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile(command, args, { timeout, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const text = `${stdout ?? ""}`.trim() || `${stderr ?? ""}`.trim();
      resolve(error && !text ? undefined : text.split("\n")[0]);
    });
  });
}

const AGENT_COMMANDS = ["claude", "codex", "copilot", "kiro-cli", "opencode", "pi", "gemini"];

function appRelease(): string | undefined {
  for (const app of ["/Applications/Agents Next.app", path.join(os.homedir(), "Applications", "Agents Next.app")]) {
    try {
      const plist = fs.readFileSync(path.join(app, "Contents", "Info.plist"), "utf8");
      const match = plist.match(/<key>AgentsReleaseTag<\/key>\s*<string>([^<]+)<\/string>/);
      if (match) return `${match[1]} (${app})`;
    } catch {
      // Not installed there, or a binary plist (plutil below).
    }
  }
  return undefined;
}

async function versionsSection(cliVersion: string, appVersion: string | undefined, probe: boolean): Promise<Section> {
  const lines = [
    `agents CLI: ${cliVersion}`,
    `Agents Next: ${appVersion ?? (!probe ? undefined : appRelease()) ?? (!probe ? undefined : await run("/usr/bin/plutil", ["-extract", "AgentsReleaseTag", "raw", "/Applications/Agents Next.app/Contents/Info.plist"], VERSION_TIMEOUT_MS)) ?? "not found"}`,
    `node: ${process.version}`,
  ];
  const probes = !probe ? [] : await Promise.all([
    run("sw_vers", ["-productVersion"], VERSION_TIMEOUT_MS).then(v => `macOS: ${v ?? "unknown"}`),
    run("tmux", ["-V"], VERSION_TIMEOUT_MS).then(v => `tmux on PATH: ${v ?? "not found"}`),
    ...AGENT_COMMANDS.map(command => run(command, ["--version"], VERSION_TIMEOUT_MS).then(v => `${command}: ${v ?? "not found"}`)),
  ]);
  return { title: "Versions", body: [...lines, ...probes].join("\n") };
}

/** The app's own lines from the unified log over the range (`log show`). */
async function appLogSection(range: Range): Promise<Section | undefined> {
  if (process.platform !== "darwin") return undefined;
  const format = (at: number) => {
    const d = new Date(at);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  const text = await new Promise<string | undefined>(resolve => {
    execFile("/usr/bin/log", ["show", "--style", "compact", "--start", format(range.since), "--end", format(range.until), "--predicate", 'subsystem BEGINSWITH "com.agents"'],
      { timeout: APP_LOG_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 },
      (error, stdout) => resolve(error && !stdout ? undefined : `${stdout ?? ""}`));
  });
  if (text === undefined) return { title: "Unified log (subsystem com.agents*)", body: "", note: "log show failed or took too long" };
  const lines = text.split("\n").filter(line => TEXT_TIME.test(line)).map(redact);
  if (lines.length === 0) return undefined;
  const { body, note } = capped(lines);
  return { title: "Unified log (subsystem com.agents*)", body, note };
}

export type DiagnosticsOptions = {
  range: Range;
  out?: string;
  project?: string;
  clearFeedback?: boolean;
  cliVersion: string;
  appVersion?: string;
  appLog?: boolean;
  // Ask the agents' commands, tmux and macOS for their versions (tests turn it off).
  probeVersions?: boolean;
  env?: NodeJS.ProcessEnv;
  now?: number;
};

export type DiagnosticsResult = {
  path: string;
  bytes: number;
  since: string;
  until: string;
  projects: string[];
  feedbackEntries: number;
  clearedFeedback: number;
  sections: number;
};

function stamp(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** Where the file goes without --out: Downloads, named by the range. */
export function defaultOutputPath(range: Range, home = os.homedir()): string {
  const downloads = path.join(home, "Downloads");
  const folder = fs.existsSync(downloads) ? downloads : home;
  return path.join(folder, `agents-diagnostics-${stamp(range.since)}-${stamp(range.until).slice(9)}.txt`);
}

function feedbackEntries(file: string): { line: string; at: number | undefined }[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => ({ line, at: lineTime(line) }));
}

function failuresLogPath(env: NodeJS.ProcessEnv): string {
  return path.join(feedbackDirectory(env), "failures.jsonl");
}

/** Drops the entries up to `until` (those an export included) from the feedback log and from
 *  the failed calls kept beside it, keeping later ones; answers how many feedback entries went. */
export function clearFeedback(until: number, env: NodeJS.ProcessEnv = process.env): number {
  let feedbackRemoved = 0;
  for (const file of [feedbackLogPath(env), failuresLogPath(env)]) {
    const entries = feedbackEntries(file);
    const kept = entries.filter(entry => entry.at !== undefined && entry.at > until);
    const removed = entries.length - kept.length;
    if (removed > 0) fs.writeFileSync(file, kept.map(entry => `${entry.line}\n`).join(""));
    if (file === feedbackLogPath(env)) feedbackRemoved = removed;
  }
  return feedbackRemoved;
}

export async function exportDiagnostics(options: DiagnosticsOptions): Promise<DiagnosticsResult> {
  const env = options.env ?? process.env;
  const { range } = options;
  const home = env.HOME || os.homedir();
  const sections: Section[] = [];
  const add = (section: Section | undefined) => { if (section) sections.push(section); };

  sections.push(await versionsSection(options.cliVersion, options.appVersion, options.probeVersions !== false));

  // The feedback log whole up to the range's end: what agents reported since it was last cleared.
  const feedbackFile = feedbackLogPath(env);
  const feedback = feedbackEntries(feedbackFile).filter(entry => entry.at === undefined || entry.at <= range.until);
  sections.push({
    title: shown(feedbackFile, home),
    body: feedback.map(entry => redact(entry.line)).join("\n"),
    note: `${feedback.length} entr${feedback.length === 1 ? "y" : "ies"}, all up to the range's end; collecting is ${fs.existsSync(path.join(feedbackDirectory(env), "enabled")) ? "on" : "off"}`,
  });
  // The failed calls kept beside it, whole up to the range's end too: --clear-feedback clears both.
  const failures = feedbackEntries(failuresLogPath(env)).filter(entry => entry.at === undefined || entry.at <= range.until);
  if (failures.length > 0) {
    sections.push({
      title: shown(failuresLogPath(env), home),
      body: failures.map(entry => redact(entry.line)).join("\n"),
      note: `${failures.length} failed call${failures.length === 1 ? "" : "s"}, all up to the range's end`,
    });
  }

  // Projects: those with something in the range, or the one asked for.
  const programs = getProgramsDir(env);
  const wanted = options.project?.trim();
  const projectDirs = listDir(programs)
    .map(name => path.join(programs, name))
    .filter(dir => fs.existsSync(path.join(dir, "program.json")) || fs.existsSync(path.join(dir, "conversation.jsonl")))
    .filter(dir => wanted ? [path.basename(dir), projectName(dir), dir].includes(wanted) : projectActive(dir, range));
  if (wanted && projectDirs.length === 0) throw new DiagnosticsUsageError(`No project '${wanted}' in ${shown(programs, home)}.`);
  for (const dir of projectDirs) sections.push(...projectSections(dir, range, home));

  // The panes' ACP hosts and Codex app-servers, the CLI's and app's logs, the runtime's events.
  const tmp = getRuntimeTempDir(env);
  const product = getProductHome(env);
  const logs = [
    path.join(getRuntimeDir(env), "state-events.jsonl"),
    ...logFilesIn(path.join(tmp, "acp-session")),
    ...logFilesIn(path.join(tmp, "codex-app-server")),
    ...logFilesIn(path.join(product, "logs")),
    ...logFilesIn(path.join(product, "app", "logs")),
    ...logFilesIn(path.join(home, ".copilot", "logs")),
  ];
  for (const file of logs) add(logSection(file, shown(file, home), range));
  for (const file of listDir(path.join(tmp, "acp-session")).filter(name => name.endsWith(".json")).map(name => path.join(tmp, "acp-session", name))) {
    add(stateSection(file, shown(file, home), range));
  }
  if (options.appLog !== false) add(await appLogSection(range));

  const header = [
    "Agents Next diagnostics",
    `Range: ${new Date(range.since).toISOString()} to ${new Date(range.until).toISOString()} (local ${new Date(range.since).toLocaleString()} to ${new Date(range.until).toLocaleString()})`,
    `Written: ${new Date(options.now ?? Date.now()).toISOString()}`,
    `Home: ${shown(getCommonHome(env), home)}`,
    `Projects: ${projectDirs.map(projectName).join(", ") || "none with activity in the range"}`,
    "Tokens, passwords, cookies and environments are replaced by [redacted].",
    "",
  ].join("\n");
  const text = header + sections.map(section => [
    `===== ${section.title}${section.note ? ` (${section.note})` : ""} =====`,
    section.body,
    "",
  ].join("\n")).join("\n");

  const out = options.out ? path.resolve(options.out) : defaultOutputPath(range, home);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, text);
  const cleared = options.clearFeedback ? clearFeedback(range.until, env) : 0;
  return {
    path: out,
    bytes: Buffer.byteLength(text),
    since: new Date(range.since).toISOString(),
    until: new Date(range.until).toISOString(),
    projects: projectDirs.map(projectName),
    feedbackEntries: feedback.length,
    clearedFeedback: cleared,
    sections: sections.length,
  };
}
