// The folders agents had their latest conversations in, for Agents Next's Welcome page
// (`agents history --folders`). It reads only the agents' own files, as `agents history` does, and
// sets nothing up: the app runs the bundled CLI for it before the user agreed to install anything.
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileCapture } from "./shell.js";
import { bundledSqliteJson } from "./bundled-sqlite.js";
import { kiroSessionsRoot } from "./kiro-sessions.js";
import { codexStateDbPath } from "./scanner-history.js";

/** A folder with the agent of its latest conversation and when that was (seconds since 1970). */
export interface HistoryFolder {
  folder: string;
  agent: string;
  updatedAt: number;
}

/** The most folders of one agent that are looked into. */
const CANDIDATES = 60;
/** How much of a transcript's start and end is read: a transcript can be many megabytes. */
const EDGE_BYTES = 64 * 1024;

function names(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

function modified(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** The newest entry of `directory` that ends in `suffix`. */
function newestFile(directory: string, suffix: string): { path: string; at: number } | undefined {
  let newest: { path: string; at: number } | undefined;
  for (const name of names(directory)) {
    if (!name.endsWith(suffix)) continue;
    const path = join(directory, name);
    const at = modified(path);
    if (!newest || at > newest.at) newest = { path, at };
  }
  return newest;
}

/** The start and the end of a file. */
function edges(path: string): string {
  let file: number | undefined;
  try {
    const { size } = statSync(path);
    file = openSync(path, "r");
    const read = (from: number, length: number) => {
      const buffer = Buffer.alloc(length);
      return buffer.subarray(0, readSync(file!, buffer, 0, length, from)).toString("utf8");
    };
    if (size <= 2 * EDGE_BYTES) return read(0, size);
    return `${read(0, EDGE_BYTES)}\n${read(size - EDGE_BYTES, EDGE_BYTES)}`;
  } catch {
    return "";
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

/** The first value of a string field in a file's JSON lines. */
function field(text: string, key: string): string | undefined {
  const match = text.match(new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`));
  if (!match) return undefined;
  try {
    return JSON.parse(match[1]) as string;
  } catch {
    return undefined;
  }
}

/** The newest transcripts of an agent that keeps a directory of them per folder. */
function newestPerDirectory(root: string): Array<{ path: string; at: number }> {
  return names(root)
    .map((name) => newestFile(join(root, name), ".jsonl"))
    .filter((file): file is { path: string; at: number } => file !== undefined)
    .sort((a, b) => b.at - a.at)
    .slice(0, CANDIDATES);
}

function fromTranscripts(agent: string, root: string, isConversation: (text: string) => boolean): HistoryFolder[] {
  return newestPerDirectory(root).flatMap(({ path, at }) => {
    const text = edges(path);
    const folder = field(text, "cwd");
    return folder && isConversation(text) ? [{ folder, agent, updatedAt: Math.round(at / 1000) }] : [];
  });
}

function claudeFolders(home: string): HistoryFolder[] {
  return fromTranscripts("claude", join(home, ".claude", "projects"), (text) => text.includes('"type":"assistant"') || text.includes('"role":"assistant"'));
}

function piFolders(home: string): HistoryFolder[] {
  return fromTranscripts("pi", join(home, ".pi", "agent", "sessions"), (text) => /"type"\s*:\s*"message"/.test(text));
}

/** The rows of a query, read through sqlite3 as `agents history` does. */
function rows<T>(database: string | undefined, sql: string): T[] {
  if (!database || !existsSync(database)) return [];
  try {
    const bundled = bundledSqliteJson(database, sql);
    return JSON.parse((bundled ?? execFileCapture("sqlite3", ["-readonly", "-json", database, sql]).stdout) || "[]") as T[];
  } catch {
    return [];
  }
}

function codexFolders(): HistoryFolder[] {
  return rows<{ cwd?: string; at?: number }>(
    codexStateDbPath(),
    `select cwd, max(updated_at) as at from threads where title <> '' and source not like '{"subagent"%' group by cwd order by at desc limit ${CANDIDATES};`,
  ).flatMap((row) => row.cwd && row.at ? [{ folder: row.cwd.replace(/^\\\\\?\\/, ""), agent: "codex", updatedAt: Math.round(row.at) }] : []);
}

function openCodeFolders(home: string): HistoryFolder[] {
  return rows<{ worktree?: string; at?: number }>(
    join(home, ".local", "share", "opencode", "opencode.db"),
    `select p.worktree as worktree, max(s.time_updated) as at from session s join project p on p.id = s.project_id group by p.worktree order by at desc limit ${CANDIDATES};`,
  ).flatMap((row) => row.worktree && row.at ? [{ folder: row.worktree, agent: "opencode", updatedAt: Math.round(row.at / 1000) }] : []);
}

function copilotFolders(home: string): HistoryFolder[] {
  const root = join(home, ".copilot", "session-state");
  return names(root)
    .map((name) => ({ workspace: join(root, name, "workspace.yaml"), events: join(root, name, "events.jsonl") }))
    .map((session) => ({ ...session, at: modified(session.events) }))
    .filter((session) => session.at > 0)
    .sort((a, b) => b.at - a.at)
    .slice(0, CANDIDATES)
    .flatMap(({ workspace, at }) => {
      try {
        const folder = readFileSync(workspace, "utf8").match(/^cwd:\s*["']?(.*?)["']?\s*$/m)?.[1];
        return folder ? [{ folder, agent: "copilot", updatedAt: Math.round(at / 1000) }] : [];
      } catch {
        return [];
      }
    });
}

function kiroFolders(): HistoryFolder[] {
  const root = kiroSessionsRoot();
  const found: Array<{ session: string; at: number }> = [];
  for (const workspace of names(root)) {
    if (workspace.startsWith(".")) continue;
    if (workspace === "cli") {
      for (const name of names(join(root, "cli"))) {
        if (name.endsWith(".json")) found.push({ session: join(root, "cli", name), at: modified(join(root, "cli", `${name.slice(0, -".json".length)}.jsonl`)) });
      }
      continue;
    }
    for (const name of names(join(root, workspace))) {
      const directory = join(root, workspace, name);
      found.push({ session: join(directory, "session.json"), at: modified(join(directory, "messages.jsonl")) });
    }
  }
  return found
    .filter(({ at }) => at > 0)
    .sort((a, b) => b.at - a.at)
    .slice(0, CANDIDATES)
    .flatMap(({ session, at }) => {
      try {
        const value = JSON.parse(readFileSync(session, "utf8")) as { cwd?: unknown; workspacePaths?: unknown[] };
        const folder = typeof value.cwd === "string" ? value.cwd : value.workspacePaths?.[0];
        return typeof folder === "string" ? [{ folder, agent: "kiro", updatedAt: Math.round(at / 1000) }] : [];
      } catch {
        return [];
      }
    });
}

/** A folder someone starts an agent in: still there, and no scratch folder of a test or a tool. */
function isPlace(folder: string): boolean {
  // C:\code on Windows; there the scratch folders are under AppData\Local\Temp.
  const windows = /^[A-Za-z]:[\\/]./.test(folder);
  if (!windows && (!folder.startsWith("/") || folder === "/")) return false;
  if (/^(\/private)?\/(tmp|var\/folders)(\/|$)/.test(folder)) return false;
  if (windows && /[\\/]AppData[\\/]Local[\\/]Temp([\\/]|$)/i.test(folder)) return false;
  try {
    return statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/** The folders of the latest conversations, newest first, each with its latest one's agent. */
export function latestFolders(found: HistoryFolder[], limit: number, isShown: (folder: string) => boolean = isPlace): HistoryFolder[] {
  const result: HistoryFolder[] = [];
  const seen = new Set<string>();
  for (const entry of [...found].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const folder = entry.folder.length > 1 ? entry.folder.replace(/\/+$/, "") : entry.folder;
    if (result.length >= limit) break;
    if (seen.has(folder)) continue;
    seen.add(folder);
    if (isShown(folder)) result.push({ ...entry, folder });
  }
  return result;
}

export function getHistoryFolders(limit: number): HistoryFolder[] {
  const home = homedir();
  return latestFolders(
    [...claudeFolders(home), ...codexFolders(), ...kiroFolders(), ...piFolders(home), ...openCodeFolders(home), ...copilotFolders(home)],
    Math.max(1, Math.min(100, limit)),
  );
}
