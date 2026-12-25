// `agents memory add|replace|drop|list|check`: what a project remembers (import design, D2,
// Peter 2026-12-25).
//
//   <program>/MEMORY.md          the index, always read: one line a file, `- [Title](memory/slug.md): when it
//                                matters`, and how things stand right now. The cap of 8 KB is on it alone.
//   <program>/memory/<slug>.md   one subject each, opened when its line fits the work: a head (id, type,
//                                summary, status, version, dates, whether the user approved it, sources)
//                                and what holds, why, and how to apply it.
//
// Plain files, so every agent and the user can read them. The commands exist so that two agents
// writing at once lose nothing, the index and the files stay together, and "the user approved this"
// is only written with words of the user's that are in the project's record. A MEMORY.md from before
// this is left as it is: its text stays, and the lines of new files go above it.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { requestID } from "./app-socket.js";
import { withLock } from "./file-lock.js";
import { MEMORY_CAP_BYTES } from "./messages.js";
import { fail } from "./output.js";
import { oneLine } from "./processes.js";
import { ownCoordinationRecord, programName, recordedCoordinatorProgram, slug, writeFileAtomic } from "./program.js";
import { CONVERSATION_FILE, liveEntries, readRecord, recordDir, type RecordEntry } from "./record.js";
import type { CommandOf, CommandParams, PaneRecord } from "./types.js";

export const MEMORY_DIR = "memory";
/** One subject stays short enough to read whole; a longer one is two subjects, or a document. */
export const MEMORY_FILE_CAP_BYTES = 4096;
export const MEMORY_TYPES = ["decision", "rule", "routine", "trap", "reference"] as const;

/** Where a memory came from: {kind: "message", id}, {kind: "thread", id}, {kind: "file", id: <path>}. */
export interface MemorySource { kind: string; id: string }

export interface MemoryHead {
  id: string;
  title: string;
  type: string;
  summary: string;
  /** replaced: another file says it now (`by`); dropped: it no longer holds (`why`). */
  status: "active" | "replaced" | "dropped";
  version: number;
  created: string;
  updated: string;
  /** user: a source is the user's own message or answer. What an agent learned by itself is none. */
  approved: "user" | "none";
  sources: MemorySource[];
  replaces?: string;
  by?: string;
  why?: string;
}

export interface MemoryFile { slug: string; head: MemoryHead; body: string }

export class MemoryError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const memoryFolder = (program: string) => path.join(program, MEMORY_DIR);
const indexFile = (program: string) => path.join(program, "MEMORY.md");
export const fileOf = (program: string, name: string) => path.join(memoryFolder(program), `${name}.md`);
const readText = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };

// ---------------------------------------------------------------- a file

const HEAD_ORDER: Array<keyof MemoryHead> = ["id", "title", "type", "summary", "status", "version", "created", "updated", "approved", "replaces", "by", "why"];

/** A value as YAML that any reader takes: quoted (JSON is YAML) unless it is plainly a word. */
const yamlValue = (value: string | number) => (typeof value === "number" || /^[A-Za-z][A-Za-z0-9-]*$/.test(value) && !/^(true|false|null|yes|no|on|off)$/i.test(value) ? String(value) : JSON.stringify(value));

export function memoryText(head: MemoryHead, body: string): string {
  const lines = HEAD_ORDER.flatMap((key) => (head[key] === undefined ? [] : [`${key}: ${yamlValue(head[key] as string | number)}`]));
  const sources = head.sources.length ? ["sources:", ...head.sources.map((source) => `  - ${JSON.stringify(source)}`)] : ["sources: []"];
  return `---\n${[...lines, ...sources].join("\n")}\n---\n${body.trim()}\n`;
}

/** What a memory file says; undefined when its head cannot be read. */
export function parseMemory(text: string): { head: MemoryHead; body: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) return undefined;
  const values: Record<string, unknown> = {};
  const sources: MemorySource[] = [];
  try {
    for (const line of match[1].split(/\r?\n/)) {
      const source = /^\s+-\s+(\{.*\})\s*$/.exec(line);
      if (source) { sources.push(JSON.parse(source[1])); continue; }
      const pair = /^([a-z]+):\s*(.*)$/.exec(line);
      if (!pair || pair[1] === "sources") continue;
      values[pair[1]] = pair[2].startsWith('"') ? JSON.parse(pair[2]) : pair[2].trim();
    }
  } catch {
    return undefined;
  }
  const { id, title, type, summary, status, created, updated } = values as Record<string, string>;
  if (!id || !title || !["active", "replaced", "dropped"].includes(status)) return undefined;
  const optional = Object.fromEntries((["replaces", "by", "why"] as const).flatMap((key) => (values[key] ? [[key, String(values[key])]] : [])));
  return {
    head: {
      id, title, type: type ?? "", summary: summary ?? "", status: status as MemoryHead["status"], version: Number(values.version) || 1,
      created: created ?? "", updated: updated ?? "", approved: values.approved === "user" ? "user" : "none", sources, ...optional,
    },
    body: match[2].trim(),
  };
}

/** What holds, why, and how to apply it, as one body. */
function bodyOf(text: string, why?: string, how?: string) {
  return [text.trim(), ...(why?.trim() ? [`**Why:** ${why.trim()}`] : []), ...(how?.trim() ? [`**How to apply:** ${how.trim()}`] : [])].join("\n\n");
}

export const slugsIn = (program: string) => {
  try { return fs.readdirSync(memoryFolder(program)).filter((name) => name.endsWith(".md") && !name.startsWith(".")).map((name) => name.slice(0, -3)).sort(); } catch { return []; }
};

/** Every memory file of a project, with the ones whose head cannot be read by name. */
export function readMemory(program: string): { files: MemoryFile[]; unreadable: string[] } {
  const files: MemoryFile[] = [];
  const unreadable: string[] = [];
  for (const name of slugsIn(program)) {
    const parsed = parseMemory(readText(fileOf(program, name)));
    if (parsed) files.push({ slug: name, ...parsed });
    else unreadable.push(name);
  }
  return { files, unreadable };
}

/** The one named by its slug, its path in the index or its id. */
function named(files: MemoryFile[], name: string): MemoryFile {
  const wanted = name.trim().replace(/^memory\//, "").replace(/\.md$/, "");
  const found = files.find((file) => file.slug === wanted || file.head.id === wanted);
  if (!found) throw new MemoryError("noMemory", `No memory is named '${name}'. agents memory list has their names.`);
  return found;
}

// ---------------------------------------------------------------- the index

const LINK = /\]\((?:\.\/)?memory\/([^)\s]+)\.md\)/g;
export const linksIn = (text: string) => [...text.matchAll(LINK)].map((match) => match[1]);

export const memoryID = (now: Date) => `k-${now.getTime().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

export const indexLine = (file: Pick<MemoryFile, "slug" | "head">) => `- [${file.head.title.replace(/[[\]]/g, "")}](memory/${file.slug}.md): ${file.head.summary}`;

/** The index with `line` for the file `name` (undefined takes its line out). Its own line changes in
 *  place; a new one goes after the last line of a file, else right under the title, above the rest. */
export function withIndexLine(index: string, name: string, line: string | undefined, title: string): string {
  const lines = index.split("\n");
  const own = (text: string) => /^\s*[-*] /.test(text) && linksIn(text)[0] === name;
  const at = lines.findIndex(own);
  if (at >= 0) {
    lines.splice(at, 1, ...(line ? [line] : []));
    return lines.join("\n");
  }
  if (!line) return index;
  if (!index.trim()) return `# ${title}\n\n${line}\n`;
  const last = lines.findLastIndex((text) => /^\s*[-*] /.test(text) && linksIn(text).length > 0);
  if (last >= 0) {
    lines.splice(last + 1, 0, line);
    return lines.join("\n");
  }
  const head = /^# /.test(lines[0]) ? 1 : 0;
  const rest = lines.slice(head).join("\n").replace(/^\n+/, "");
  return [...lines.slice(0, head), ...(head ? [""] : []), line, "", rest].join("\n");
}

export function changeIndex(program: string, name: string, line: string | undefined) {
  const file = indexFile(program);
  const now = readText(file);
  const next = withIndexLine(now, name, line, programName(program));
  if (next !== now) writeFileAtomic(file, next);
}

/** What a change says when the index no longer fits what is read each time. */
function overCap(program: string): string | undefined {
  const bytes = Buffer.byteLength(readText(indexFile(program)));
  return bytes > MEMORY_CAP_BYTES ? `MEMORY.md is ${Math.ceil(bytes / 1024)} KB; bring it under 8 KB: move detail into memory/ files, and drop what no longer holds.` : undefined;
}

// ---------------------------------------------------------------- changing it

/** Whether `id` is something the user said in this project: a message of theirs, their answer, or a
 *  question they answered. A yes to a tool's permission is no word about what to remember. */
export function saidByUser(program: string, id: string): boolean {
  const tasks = (() => { try { return fs.readdirSync(path.join(program, "tasks")); } catch { return []; } })();
  return [undefined, ...tasks].some((task) => {
    const dir = recordDir(program, task);
    if (!readText(path.join(dir, CONVERSATION_FILE)).includes(JSON.stringify(id))) return false;
    return userWords(liveEntries(readRecord(dir))).some((entry) => entry.id === id || (entry.kind === "answer" && entry.card === id));
  });
}

function userWords(entries: RecordEntry[]) {
  const questions = new Set(entries.flatMap((entry) => (entry.kind === "card" && entry.ask === "question" ? [entry.card] : [])));
  return entries.filter((entry) => (entry.kind === "message" && entry.from === "user")
    || (entry.kind === "answer" && questions.has(entry.card) && Boolean(entry.text || entry.choice)));
}

/** `--source message:last`: the latest the user said in the thread that runs this. */
export function lastUserWords(program: string, task: string | undefined): string | undefined {
  return userWords(liveEntries(readRecord(recordDir(program, task)))).at(-1)?.id;
}

export interface MemoryWords {
  title?: string; type?: string; summary?: string; text?: string; why?: string; how?: string;
  sources?: MemorySource[]; approved?: string;
}

function checked(program: string, words: MemoryWords) {
  if (words.type !== undefined && !(MEMORY_TYPES as readonly string[]).includes(words.type)) throw new MemoryError("usage", `--type is one of ${MEMORY_TYPES.join(", ")}; got '${words.type}'.`);
  if (words.approved !== undefined && !["user", "none"].includes(words.approved)) throw new MemoryError("usage", "--approved is user or none.");
  if (words.approved === "user" && !(words.sources ?? []).some((source) => source.kind === "message" && saidByUser(program, source.id))) {
    throw new MemoryError("noUserWords", "--approved user needs the user's own words as its source: --source message:<id> with the id of their message, or of the question they answered (message:last is the latest they said in this thread). Nothing was written.");
  }
}

/** Whether the project remembers anything yet: a file, or more in MEMORY.md than its title. */
export const remembersNothing = (program: string) => !slugsIn(program).length && !readText(indexFile(program)).replace(/^# .*$/m, "").trim();

/** Memory taken over whole from another place into a project without any: the files as they were
 *  there, however long, and the index with them. */
export function takeOverMemory(program: string, files: MemoryFile[], index: string) {
  locked(program, () => {
    if (!remembersNothing(program)) throw new MemoryError("memoryExists", "This project has a memory already, so another cannot be taken over whole. Nothing was written.");
    for (const file of files) writeFileAtomic(fileOf(program, file.slug), memoryText(file.head, file.body));
    writeFileAtomic(indexFile(program), index);
  });
}

function write(program: string, file: MemoryFile) {
  const text = memoryText(file.head, file.body);
  const bytes = Buffer.byteLength(text);
  if (bytes > MEMORY_FILE_CAP_BYTES) throw new MemoryError("tooLong", `This memory is ${bytes} bytes; one holds at most ${MEMORY_FILE_CAP_BYTES}. Split it by subject, or put the detail in the repository's documents. Nothing was written.`);
  writeFileAtomic(fileOf(program, file.slug), text);
}

export const locked = <T>(program: string, work: () => T) => withLock(path.join(program, ".run", "memory.lock"), work);
const day = (now: Date) => now.toISOString().slice(0, 10);

/** Takes one out of the index and says why its file stays. */
function retire(program: string, file: MemoryFile, change: Partial<MemoryHead>, now: Date) {
  writeFileAtomic(fileOf(program, file.slug), memoryText({ ...file.head, ...change, version: file.head.version + 1, updated: day(now) }, file.body));
  changeIndex(program, file.slug, undefined);
}

export function addMemory(program: string, words: MemoryWords & { replaces?: string }, now = new Date()): MemoryFile {
  const title = oneLine(words.title, 80);
  const summary = oneLine(words.summary, 200);
  if (!title || !summary || !words.text?.trim() || !words.type) throw new MemoryError("usage", "agents memory add needs a title, --type, --summary (when it matters) and what holds (--text or --file).");
  checked(program, words);
  return locked(program, () => {
    const { files } = readMemory(program);
    const old = words.replaces ? named(files, words.replaces) : undefined;
    const taken = new Set(slugsIn(program));
    const base = slug(title, 48) || "memory";
    const same = files.find((file) => file.slug === base && file.head.status === "active");
    if (same && same !== old) throw new MemoryError("memoryExists", `memory/${base}.md already covers '${same.head.title}'. Read it, and change it with agents memory replace ${base}. Nothing was written.`);
    let name = base;
    for (let suffix = 2; taken.has(name); suffix += 1) name = `${base}-${suffix}`;
    const file: MemoryFile = {
      slug: name,
      head: {
        id: memoryID(now), title, type: words.type!, summary, status: "active", version: 1,
        created: day(now), updated: day(now), approved: words.approved === "user" ? "user" : "none", sources: words.sources ?? [], ...(old ? { replaces: old.head.id } : {}),
      },
      body: bodyOf(words.text!, words.why, words.how),
    };
    write(program, file);
    if (old) retire(program, old, { status: "replaced", by: file.head.id }, now);
    changeIndex(program, name, indexLine(file));
    return file;
  });
}

/** Changes what a memory says: the words given, the rest as it was. The user's yes was to the words
 *  of then, so changed words are approved only with a new one. */
export function replaceMemory(program: string, name: string, words: MemoryWords, now = new Date()): MemoryFile {
  if (words.text === undefined && (words.why !== undefined || words.how !== undefined)) throw new MemoryError("usage", "agents memory replace takes --why and --how with the whole new text (--text or --file).");
  if (!Object.entries(words).some(([key, value]) => key !== "sources" && value !== undefined)) throw new MemoryError("usage", "agents memory replace needs what changes: --text or --file, --summary, --title or --type.");
  if (words.text !== undefined && !words.text.trim()) throw new MemoryError("usage", "agents memory replace got no text. One that no longer holds: agents memory drop.");
  checked(program, words);
  return locked(program, () => {
    const old = named(readMemory(program).files, name);
    if (old.head.status !== "active") throw new MemoryError("memoryClosed", `memory/${old.slug}.md is ${old.head.status}; add a new one instead.`);
    const known = new Set(old.head.sources.map((source) => JSON.stringify(source)));
    const file: MemoryFile = {
      slug: old.slug,
      head: {
        ...old.head,
        title: oneLine(words.title, 80) || old.head.title, type: words.type ?? old.head.type, summary: oneLine(words.summary, 200) || old.head.summary,
        version: old.head.version + 1, updated: day(now), approved: words.approved === "user" ? "user" : "none",
        sources: [...old.head.sources, ...(words.sources ?? []).filter((source) => !known.has(JSON.stringify(source)))],
      },
      body: words.text === undefined ? old.body : bodyOf(words.text, words.why, words.how),
    };
    write(program, file);
    changeIndex(program, file.slug, indexLine(file));
    return file;
  });
}

/** One that no longer holds and that nothing replaces: out of the index, its file says why. */
export function dropMemory(program: string, name: string, why: string, now = new Date()): string {
  if (!oneLine(why, 200)) throw new MemoryError("usage", "agents memory drop needs --why.");
  return locked(program, () => {
    const file = named(readMemory(program).files, name);
    if (file.head.status !== "active") throw new MemoryError("memoryClosed", `memory/${file.slug}.md is already ${file.head.status}.`);
    retire(program, file, { status: "dropped", why: oneLine(why, 200) }, now);
    return file.slug;
  });
}

// ---------------------------------------------------------------- looking

export interface MemoryProblem { problem: "deadLink" | "notInIndex" | "stillInIndex" | "unreadable" | "indexOverCap" | "fileOverCap" | "sameID"; name: string; say: string }

/** Whether the index and the files say the same, and fit. */
export function checkMemory(program: string): MemoryProblem[] {
  const index = readText(indexFile(program));
  const links = new Set(linksIn(index));
  const { files, unreadable } = readMemory(program);
  const there = new Set([...files.map((file) => file.slug), ...unreadable]);
  const seen = new Map<string, string>();
  const problems: MemoryProblem[] = [];
  const add = (problem: MemoryProblem["problem"], name: string, say: string) => problems.push({ problem, name, say });
  if (Buffer.byteLength(index) > MEMORY_CAP_BYTES) add("indexOverCap", "MEMORY.md", overCap(program)!);
  for (const name of links) if (!there.has(name)) add("deadLink", name, `MEMORY.md names memory/${name}.md, which is not there.`);
  for (const name of unreadable) add("unreadable", name, `The head of memory/${name}.md cannot be read.`);
  for (const file of files) {
    if (file.head.status === "active" && !links.has(file.slug)) add("notInIndex", file.slug, `No line in MEMORY.md names memory/${file.slug}.md, so no agent opens it.`);
    if (file.head.status !== "active" && links.has(file.slug)) add("stillInIndex", file.slug, `MEMORY.md names memory/${file.slug}.md, which is ${file.head.status}.`);
    // One taken over whole is as long as it was; the first change to it brings it under the cap.
    const whole = file.head.version === 1 && file.head.sources[0]?.kind === "claude-project";
    if (!whole && fs.statSync(fileOf(program, file.slug)).size > MEMORY_FILE_CAP_BYTES) add("fileOverCap", file.slug, `memory/${file.slug}.md is over 4 KB: split it by subject.`);
    const other = seen.get(file.head.id);
    if (other) add("sameID", file.slug, `memory/${file.slug}.md has the id of memory/${other}.md.`);
    seen.set(file.head.id, file.slug);
  }
  return problems;
}

// ---------------------------------------------------------------- the command

/** The project a command is about: --program's, else that of the agent that runs it. */
function programOf(params: CommandParams): { program: string; own?: PaneRecord } {
  if (params.program !== undefined) {
    const program = path.resolve(String(params.program));
    if (!fs.existsSync(path.join(program, "program.json"))) fail(2, "noProgram", `${program} is no project's folder.`);
    return { program };
  }
  const own = ownCoordinationRecord(params, "agents memory");
  const program = own.program || (own.role === "coordinator" ? recordedCoordinatorProgram(own) : undefined);
  if (!program) fail(2, "noProgram", "This pane is in no project. Name one with --program <dir>.");
  return { program, own };
}

function sourcesOf(program: string, own: PaneRecord | undefined, given: unknown): MemorySource[] {
  const sources = (Array.isArray(given) ? given : []).map((text: string) => {
    const match = /^([a-z][a-z-]*):(\S.*)$/.exec(text.trim());
    if (!match) fail(64, "usage", `--source is <kind>:<id>, e.g. message:m-… , thread:<task> or file:<path>; got '${text}'.`);
    let id = match[2].trim();
    if (match[1] === "message" && id === "last") {
      const last = own && lastUserWords(program, own.role === "worker" ? own.task : undefined);
      if (!last) fail(2, "noUserWords", "message:last found nothing the user said in this thread. Name the message's id.");
      id = last;
    }
    return { kind: match[1], id };
  });
  // Where it was learned, so it always says something about where it comes from.
  return sources.length || !own ? sources : [{ kind: "thread", id: own.role === "worker" && own.task ? own.task : "coordinator" }];
}

const shown = (file: MemoryFile) => ({ name: file.slug, id: file.head.id, title: file.head.title, type: file.head.type, summary: file.head.summary, status: file.head.status, version: file.head.version, updated: file.head.updated, approved: file.head.approved });

export function runAgentMemory(command: CommandOf<"agent-memory">) {
  const { action, name, params } = command;
  const { program, own } = programOf(params);
  const answer = (result: Record<string, unknown>) => ({ id: requestID("cli"), ok: true, result });
  const words = (): MemoryWords => ({ title: params.title, type: params.type, summary: params.summary, text: params.text, why: params.why, how: params.how, approved: params.approved, sources: sourcesOf(program, own, params.source) });
  try {
    if (action === "list") {
      const { files, unreadable } = readMemory(program);
      return answer({ index: indexFile(program), files: files.filter((file) => params.all || file.head.status === "active").map(shown), ...(unreadable.length ? { unreadable } : {}) });
    }
    if (action === "check") return answer({ problems: checkMemory(program) });
    if (action === "drop") {
      const dropped = dropMemory(program, name, params.why ?? "");
      return answer({ dropped, file: fileOf(program, dropped) });
    }
    const file = action === "add" ? addMemory(program, { ...words(), title: name, replaces: params.replaces }) : replaceMemory(program, name, words());
    const warning = overCap(program);
    return answer({ ...shown(file), file: fileOf(program, file.slug), ...(warning ? { warning } : {}) });
  } catch (error) {
    if (error instanceof MemoryError) fail(error.code === "usage" ? 64 : 2, error.code, error.message);
    throw error;
  }
}
