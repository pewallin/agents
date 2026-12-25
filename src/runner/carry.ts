// What goes between a hub and a runner (docs/runner.md): the lines each sends, and how what they
// carry is made to fit the other computer.
//
//   POST /p/<project>/api/runner/work   {protocol, have}: the runner's one long connection; the hub
//                                       answers with lines (Down) for as long as it holds
//   POST /p/<project>/api/runner/up     {behind, lines}: what happened on the runner (Up), and how far
//                                       its clock is behind the hub's. Answered once the hub has
//                                       written it down
//   GET|PUT /p/<project>/api/runner/file?record=<task>&path=<path>   a file of a thread's
//
// The record itself is what both sides keep and compare, so nothing needs a queue of its own: an
// entry has an id, either side asks for what follows the last one it has, and what comes twice is
// there once. The hub's record has the order; the runner's is a working copy.
import { createHash } from "node:crypto";
import path from "node:path";
import type { RecordEntry, RunLine } from "../app-control/record.js";
import type { QueuedMessage } from "../app-control/types.js";

/** Goes up when one side could no longer take what the other sends. What is only added needs no new
 *  one: either side leaves out a kind of line it does not know. */
export const RUNNER_PROTOCOL = 1;
/** The hub's clock in its answers (ms): each runner puts right what it writes with it. */
export const CLOCK_HEADER = "agents-now";
/** A clock this far off is put right; less is what a slow answer looks like. */
export const CLOCK_MS = 2000;

/** What stood at `at`, by a clock that is `by` ms ahead of it. */
export function shifted(at: string, by: number): string {
  const time = Date.parse(at);
  return Math.abs(by) > CLOCK_MS && Number.isFinite(time) ? new Date(time + by).toISOString() : at;
}

export type Down =
  | { type: "project"; record: ""; name: string; language?: string; memory?: string }
  | { type: "thread"; record: string; title?: string; createdAt?: string; resolved?: string; prompt: string; language?: string; settings: { agent?: string; model?: string; effort?: string } }
  | { type: "entries"; record: string; entries: RecordEntry[] }
  /** One subject of the memory (memory/<name>.md), whole. */
  | { type: "subject"; record: ""; name: string; text: string }
  | { type: "ask"; record: string; id: string; request: Record<string, unknown> };

export type Up =
  | { type: "here" }
  | { type: "entries"; record: string; entries: RecordEntry[] }
  | { type: "runs"; record: string; runs: RunLine[] }
  /** One of the thread's small files whole, as it stands (THREAD_FILES); without text it is gone. */
  | { type: "file"; record: string; name: string; text?: string }
  /** Something for the project's coordinator, as it was queued. */
  | { type: "note"; record: string; name: string; note: QueuedMessage }
  /** The memory as the runner's agents left it, and what they added to what the hub sent. */
  | { type: "memory"; record: ""; was: string; text: string; added: string[] }
  /** One subject of it, whole; `was` is the hash of what the hub sent (saidHash), "" for a new one. */
  | { type: "subject"; record: ""; name: string; was: string; text: string }
  /** The folder its agents work in, as a person there would write it: never put in this side's words. And
   *  whether a request there can only be refused, as that computer cannot ask for a password (proof.ts). */
  | { type: "place"; record: ""; folder: string; onlyNo?: boolean }
  | { type: "answer"; record: string; id: string; ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } };

/** What a page shows of a thread beside its entries and runs. */
export const THREAD_FILES = ["now.json", "usage.json", "steps.json", "report.json", "report.md"];
/** How long either side goes on without a word from the other. The hub's stream beats every 15 s. */
export const SILENT_MS = 40_000;
/** How often a runner with nothing to say says that it is there. */
export const HERE_MS = 10_000;

/** Where a project is on one computer: its record's folder, the folder its agents work in, and the
 *  CLI they run. */
export interface Places { program: string; folder: string; cli: string }

const NAMES = { program: "agents-project:", folder: "agents-folder:", cli: "agents-cli:" } as const;
const PLACES = Object.keys(NAMES) as Array<keyof Places>;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A folder's path where it stands as one: followed by a path below it, or by nothing of a name (a full stop that ends a sentence is none). */
const standing = (folder: string) => new RegExp(`${escaped(folder.replace(/\/+$/, ""))}(?![\\w~-]|\\.[\\w.])`, "g");

function mapped<T>(value: T, change: (text: string) => string): T {
  if (typeof value === "string") return change(value) as T;
  if (Array.isArray(value)) return value.map((each) => mapped(each, change)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, mapped(each, change)])) as T;
  return value;
}

/** What is said here as it goes to the other computer: this one's folders by what they are. */
export function carried<T>(value: T, places: Places): T {
  // The longer path first: one may be inside another.
  const own = PLACES.filter((place) => places[place].length > 1).sort((a, b) => places[b].length - places[a].length).map((place) => [standing(places[place]), NAMES[place]] as const);
  return mapped(value, (text) => own.reduce((said, [path, name]) => said.replace(path, name), text));
}

/** What came from the other computer, with this one's folders. */
export function placed<T>(value: T, places: Places): T {
  return mapped(value, (text) => PLACES.reduce((said, place) => said.replaceAll(NAMES[place], places[place]), text));
}

/** What a text is, by a hash that is the same on both computers. */
export const saidHash = (text: string, places: Places) => createHash("sha1").update(carried(text, places)).digest("hex");

/** The lines of `text` that `was` had not. */
export function addedLines(was: string, text: string): string[] {
  const known = new Set(was.split("\n"));
  return text.split("\n").filter((line) => line.trim() && !known.has(line));
}

/** The memory after both sides wrote in it: this side's, with what the other added that it lacks.
 *  Nothing either side wrote is lost; what one took away while the other wrote may come back. */
export function withAdded(text: string, added: string[]): string {
  const known = new Set(text.split("\n"));
  const lacking = added.filter((line) => !known.has(line));
  return lacking.length ? `${text.replace(/\n+$/, "")}${text.trim() ? "\n\n" : ""}${lacking.join("\n")}\n` : text;
}

/** The real place of a file sent in a thread, or in the project chat (`shared`: a message passed on
 *  from there): never a way to any other file. */
export function sentFile(program: string, task: string, name: string, shared = false): string | undefined {
  const target = path.resolve(name);
  const within = (folder: string) => target.startsWith(path.join(folder, "files") + path.sep);
  return within(path.join(program, "tasks", task)) || (shared && within(program)) ? target : undefined;
}

/** A name or a title from the other computer as one plain line: tmux gives "#" in a name a meaning. */
export function plainName(text: unknown): string {
  return typeof text === "string" ? text.replace(/[#\p{Cc}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";
}

/** Whether an id is one the CLI makes (an entry's, a message's): it becomes a file's name. */
export function ownID(id: unknown): id is string {
  return typeof id === "string" && /^[a-z]-[0-9a-z]+-[0-9a-f]{6}$/.test(id);
}

/** The files an entry carries. */
export function filesOf(entry: RecordEntry): string[] {
  const own = "files" in entry && Array.isArray(entry.files) ? entry.files : [];
  const forwarded = entry.kind === "message" ? (entry.forwarded ?? []).flatMap((message) => message.files ?? []) : [];
  return [...own, ...forwarded].filter((file) => typeof file === "string");
}
