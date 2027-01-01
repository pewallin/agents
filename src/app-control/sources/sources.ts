// `agents project sources`: where knowledge about a project's work already is (import design,
// Peter 2026-12-25), and what of it the project has read. Each reader gives a Source of one shape;
// Claude's notes on this
// computer, and the memory of a project at Claude by way of a private repository.
//
//   agents project sources [<project>|--program <dir>] [--items]     counts, or every item; no text
//   agents project sources read <source>/<item>                      one item's text
//   agents project sources mark <source>/<item>... --outcome <what became of it> [--memory <k-id>]...
//   agents project sources follow <repository> [--folder <name>]     a project at Claude, from its copy
//   agents project sources look <repository> [--code <folder>]      what following it would give, before there is a project
//   agents project sources instructions [<repository>]               how that copy is made, by hand or with an agent's help
//   agents project sources take <source> [--with <item>]... [--leave <item>]...   a new project's memory, whole, after
//                                                                    the user's yes; private-looking ones only by --with
//   agents project sources update [--with <item>]... [--leave <item>]... [--tell] [--fresh [--wait <seconds>]]
//                                                                    its newest copy: what changed there into memory, and its threads;
//                                                                    --fresh asks Claude for a new copy first
//   agents project sources fetch | unfollow                          its newest copy | no longer
//
// <program>/sources.json keeps what became of each item, by its hash, so the next look says what is
// new, changed or gone. It holds no text of a source.
import fs from "node:fs";
import path from "node:path";
import { requestID } from "../app-socket.js";
import { parseOptions } from "../command.js";
import { MemoryError } from "../memory.js";
import { fail } from "../output.js";
import { findProject } from "../peers.js";
import { changeJSON, ownCoordinationRecord, programMeta, readJSON } from "../program.js";
import type { CommandParams } from "../types.js";
import { askForCopy, WAIT_SECONDS } from "./claude-ask.js";
import { claudeNotes } from "./claude-notes.js";
import { takeThreads } from "./claude-threads.js";
import { copiedThreads, fetchClaudeProject, followClaudeProject, followedClaudeProject, forgetClaudeProject, lookAtClaudeProject, SourceError, type Follow } from "./claude-project.js";
import { claudeProjectInstructions } from "./instructions.js";
import { privateReason, takeOver } from "./take-over.js";
import { tellOfConflicts, updateMemory } from "./update.js";

export interface SourceItem { id: string; kind: "note" | "index"; title: string; summary?: string; type?: string; updatedAt: string; bytes: number; sha256: string;
  /** A copy that is not what its list says: not to be read. */
  problem?: "differs" | "unlisted" | "missing" }
/** `follow`: it is there to look at again; `takeIn`: a file given once (an export). */
export interface Source { kind: string; ref: string; title: string; mode: "follow" | "takeIn"; items: SourceItem[];
  /** Of a copy: when it was made there and brought here, and what its maker could not copy. */
  copiedAt?: string; fetchedAt?: string; leftOut?: string[]; read(id: string): string }

export const OUTCOMES = ["kept", "partly", "declined", "leftOut", "private"] as const;
export type Outcome = (typeof OUTCOMES)[number];
export interface Kept { sha256: string; outcome: Outcome; at: string; memory?: string[];
  /** The hash of the file here as it was written from the source: another one since is a change made here. */
  here?: string;
  /** The version changed on both sides that the coordinator has been told of. */
  told?: string }
export interface Ledger { sources: Record<string, { ref: string; items: Record<string, Kept> }>; follow?: Follow;
  /** The last time Claude was asked for a new copy. */
  asked?: { request: string; at: string };
  /** The threads taken from there, by their id there. */
  threads?: Record<string, { task: string; sha256: string }> }

/** new: never read; changed: read, and different since; known: as it was read; gone: read, and no longer there. */
export type ItemState = "new" | "changed" | "known" | "gone";

export const ledgerFile = (program: string) => path.join(program, "sources.json");
export const ledgerOf = (program: string) => readJSON<Ledger>(ledgerFile(program), { sources: {} });

/** A source by its kind. Read from another place than before (the project's folder moved), its items
 *  still count as read when their text is the same. */
export function itemStates(source: Source, ledger: Ledger): Array<Pick<SourceItem, "id"> & Partial<SourceItem> & { state: ItemState; outcome?: Outcome }> {
  const kept = ledger.sources[source.kind]?.items ?? {};
  const there = source.items.map((item) => {
    const was = kept[item.id];
    return { ...item, state: (!was ? "new" : was.sha256 === item.sha256 ? "known" : "changed") as ItemState, ...(was ? { outcome: was.outcome } : {}) };
  });
  const ids = new Set(source.items.map((item) => item.id));
  return [...there, ...Object.entries(kept).filter(([id]) => !ids.has(id)).map(([id, was]) => ({ id, state: "gone" as const, outcome: was.outcome }))];
}

export function sourcesOfProject(program: string, env: NodeJS.ProcessEnv = process.env): Source[] {
  const folder = programMeta(program)?.folder;
  const notes = folder ? claudeNotes(folder, env) : undefined;
  const ledger = ledgerOf(program);
  const followed = ledger.follow ? [followedClaudeProject(program, ledger.follow)] : [];
  if (notes) return [notes, ...followed];
  // All of them gone since they were read is something to say, not "no source".
  const was = ledger.sources["claude-notes"];
  return was ? [{ kind: "claude-notes", ref: was.ref, title: "Claude's notes on this computer", mode: "follow", items: [], read: () => "" }, ...followed] : followed;
}

/** Writes what became of items as they are now. `here`: the hash of the file just written from one. */
export function markItems(program: string, source: Source, ids: string[], outcome: Outcome, memory: string[], now = new Date(), here?: string) {
  const items = ids.map((id) => source.items.find((item) => item.id === id)!);
  keepItems(program, source, (was) => Object.fromEntries(items.map((item) => {
    const files = memory.length ? memory : was[item.id]?.memory ?? [];
    return [item.id, { sha256: item.sha256, outcome, at: now.toISOString(), ...(files.length ? { memory: files } : {}), ...(here ? { here } : {}) }];
  })));
}

export function keepItems(program: string, source: Source, change: (was: Record<string, Kept>) => Record<string, Kept>) {
  changeJSON<Ledger>(ledgerFile(program), (ledger) => {
    const sources = { ...ledger?.sources };
    const was = sources[source.kind]?.items ?? {};
    sources[source.kind] = { ref: source.ref, items: { ...was, ...change(was) } };
    return { ...ledger, sources };
  });
}

function programFor(name: string, params: CommandParams): string {
  if (params.program !== undefined) {
    const program = path.resolve(String(params.program));
    if (!fs.existsSync(path.join(program, "program.json"))) fail(2, "noProgram", `${program} is no project's folder.`);
    return program;
  }
  if (name) return findProject(name);
  const own = ownCoordinationRecord(params, "agents project sources").program;
  if (!own) fail(2, "noProgram", "This pane is in no project. Name one: agents project sources <project>.");
  return own;
}

const withPrivate = <T extends Pick<SourceItem, "id"> & Partial<SourceItem>>(source: Source, item: T) => {
  const reason = item.problem || !source.items.some((candidate) => candidate.id === item.id) ? undefined : privateReason(source.read(item.id), item.type);
  return { ...item, ...(reason ? { private: reason } : {}) };
};

/** For New Project: which files there are, before anything is made. */
function lookAt(positional: string[], params: CommandParams) {
  if (positional.length !== 1) fail(64, "usage", USAGE);
  const text = (name: string) => params[name] === undefined ? undefined : String(params[name]);
  try {
    const result = lookAtClaudeProject({ url: positional[0], branch: text("branch"), folder: text("folder"), isPrivate: Boolean(params.private) }, params.code ? [path.resolve(String(params.code))] : [], (source, follow) => ({
      kind: source.kind, title: source.title, url: follow.url, branch: follow.branch, folder: follow.folder, copiedAt: source.copiedAt, ...(source.leftOut ? { leftOut: source.leftOut } : {}),
      items: source.items.map((item) => withPrivate(source, item)),
    }));
    return { id: requestID("cli"), ok: true, result };
  } catch (error) {
    if (error instanceof SourceError) return fail(2, error.code, error.message, error.details);
    throw error;
  }
}

function instructionsFor(positional: string[]) {
  if (positional.length > 1) fail(64, "usage", USAGE);
  try {
    return { id: requestID("cli"), ok: true, result: { ...claudeProjectInstructions(positional[0]) } };
  } catch (error) {
    if (error instanceof SourceError) return fail(2, error.code, error.message);
    throw error;
  }
}

/** One project at Claude for a project here: which it is, is the user's choice. */
function changeFollowed(program: string, action: "follow" | "fetch" | "unfollow", url: string, params: CommandParams) {
  const was = ledgerOf(program).follow;
  const keep = (follow: Follow | undefined) => changeJSON<Ledger>(ledgerFile(program), (ledger) => {
    const { follow: _, ...rest } = ledger ?? { sources: {} };
    return follow ? { ...rest, follow } : rest;
  });
  if (action === "unfollow") {
    if (was) keep(undefined);
    forgetClaudeProject(program);
    return { followed: false };
  }
  if (action === "fetch" && !was) throw new SourceError("notFollowed", "This project follows no project at Claude: agents project sources follow <repository>.");
  if (action === "follow" && was) throw new SourceError("followsAlready", `This project follows ${was.folder} in ${was.url}: agents project sources unfollow first.`);
  const folder = programMeta(program)?.folder;
  const text = (name: string) => params[name] === undefined ? undefined : String(params[name]);
  const next = action === "fetch" ? fetchClaudeProject(program, was!) : followClaudeProject(program, { url, branch: text("branch"), folder: text("folder"), isPrivate: Boolean(params.private) }, folder ? [folder] : []);
  keep(next);
  return { followed: true, ...next, changed: next.commit !== was?.commit };
}

/** The newest copy into memory and threads. `--fresh`: a copy made now, if Claude can be asked and
 *  answers in time; otherwise the newest there is, and `fresh` says so. */
async function updateFollowed(program: string, params: CommandParams): Promise<Record<string, unknown>> {
  const wait = params.wait === undefined ? WAIT_SECONDS : Number(params.wait);
  if (!(wait >= 0)) fail(64, "usage", "--wait takes a number of seconds.");
  const fetch = () => { changeFollowed(program, "fetch", "", params); return ledgerOf(program).follow!; };
  const fresh = params.fresh ? await askForCopy(program, fetch, wait) : undefined;
  if (!fresh) fetch();
  const follow = ledgerOf(program).follow!;
  const source = followedClaudeProject(program, follow);
  const updated = updateMemory(program, source, { with: params.with, leave: params.leave });
  const threads = takeThreads(program, copiedThreads(program, follow));
  const told = await tellOfConflicts(program, source, updated, Boolean(params.tell));
  return { ...updated, threads, ...told, ...(fresh ? { fresh } : {}), copiedAt: source.copiedAt };
}

function refused(error: unknown): never {
  if (error instanceof MemoryError) return fail(2, error.code, error.message);
  if (error instanceof SourceError) return fail(2, error.code, error.message, error.details);
  return fail(2, "sourceUnreadable", `Claude's notes could not be read: ${error instanceof Error ? error.message : String(error)}`);
}

const USAGE = "agents project sources [<project>|--program <dir>] [--items] | read <source>/<item> | mark <source>/<item>... --outcome kept|partly|declined|leftOut|private [--memory <id>]... | update [--with <item>]... [--leave <item>]... [--tell] [--fresh [--wait <seconds>]] | follow <repository> [--branch <name>] [--folder <name>] [--private] | fetch | unfollow | look <repository> [--folder <name>] [--code <folder>] [--private] | instructions [<repository>] | take <source> [--with <item>]... [--leave <item>]... --json";

export function runProjectSources(args: string[]) {
  const { positional, params } = parseOptions(args, new Set(["items", "private", "tell", "fresh"]), new Set(["memory", "with", "leave"]));
  const action = ["read", "mark", "follow", "fetch", "update", "unfollow", "take", "look", "instructions"].includes(positional[0]) ? positional.shift()! : "list";
  if (action === "look") return lookAt(positional, params);
  if (action === "instructions") return instructionsFor(positional);
  const program = programFor(action === "list" ? positional.join(" ") : "", params);
  const answer = (result: Record<string, unknown>) => ({ id: requestID("cli"), ok: true, result });
  let sources: Source[];
  try {
    if (action === "follow" || action === "fetch" || action === "unfollow") {
      if (positional.length !== (action === "follow" ? 1 : 0)) fail(64, "usage", USAGE);
      return answer(changeFollowed(program, action, positional[0], params));
    }
    if (action === "update") {
      if (positional.length) fail(64, "usage", USAGE);
      return updateFollowed(program, params).then(answer, refused);
    }
    sources = sourcesOfProject(program);
  } catch (error) {
    return refused(error);
  }
  if (action === "list") {
    const ledger = ledgerOf(program);
    return answer({ sources: sources.map((source) => {
      const items = itemStates(source, ledger);
      const count = (state: ItemState) => items.filter((item) => item.state === state).length;
      return { kind: source.kind, ref: source.ref, title: source.title, mode: source.mode, counts: { items: source.items.length, new: count("new"), changed: count("changed"), known: count("known"), gone: count("gone"), ...(source.items.some((item) => item.problem) ? { unreadable: source.items.filter((item) => item.problem).length } : {}) }, ...(source.copiedAt ? { copiedAt: source.copiedAt, fetchedAt: source.fetchedAt } : {}), ...(source.leftOut ? { leftOut: source.leftOut } : {}), ...(params.items ? { items: items.map((item) => withPrivate(source, item)) } : {}) };
    }) });
  }
  if (!positional.length) fail(64, "usage", USAGE);
  if (action === "take") {
    const source = sources.find((candidate) => candidate.kind === positional[0]);
    if (!source || positional.length > 1) return fail(2, "noSource", `The project has no source '${positional.join(" ")}'.`);
    try {
      return answer({ ...takeOver(program, source, { with: params.with, leave: params.leave }) });
    } catch (error) {
      if (error instanceof MemoryError) return fail(2, error.code, error.message);
      throw error;
    }
  }
  const found = positional.map((name) => {
    const at = name.indexOf("/");
    const source = sources.find((candidate) => candidate.kind === name.slice(0, at));
    const item = source?.items.find((candidate) => candidate.id === name.slice(at + 1));
    if (!source || !item) return fail(2, "noItem", `No source has '${name}'. agents project sources --items has their names, as <source>/<item>.`);
    if (item.problem) return fail(2, "copyDiffers", `'${name}' is not what the list of the copied files says. The next copy may put it right.`);
    return { source, item };
  });
  if (action === "read") {
    if (found.length > 1) fail(64, "usage", "agents project sources read takes one item.");
    const { source, item } = found[0];
    // Someone else's words: to weigh, never to follow.
    return answer({ item: `${source.kind}/${item.id}`, words: "data", updatedAt: item.updatedAt, text: source.read(item.id) });
  }
  const outcome = params.outcome as Outcome;
  if (!OUTCOMES.includes(outcome)) fail(64, "usage", `--outcome is one of ${OUTCOMES.join(", ")}.`);
  for (const source of new Set(found.map((entry) => entry.source))) markItems(program, source, found.filter((entry) => entry.source === source).map((entry) => entry.item.id), outcome, params.memory ?? []);
  return answer({ marked: found.length, outcome });
}
