// `agents project sources`: where knowledge about a project's work already is (import design,
// Peter 2026-12-25), and what of it the project has read. Each reader gives a Source of one shape;
// Claude's notes on this computer are the first.
//
//   agents project sources [<project>|--program <dir>] [--items]     counts, or every item; no text
//   agents project sources read <source>/<item>                      one item's text
//   agents project sources mark <source>/<item>... --outcome <what became of it> [--memory <k-id>]...
//
// <program>/sources.json keeps what became of each item, by its hash, so the next look says what is
// new, changed or gone. It holds no text of a source.
import fs from "node:fs";
import path from "node:path";
import { requestID } from "../app-socket.js";
import { parseOptions } from "../command.js";
import { fail } from "../output.js";
import { findProject } from "../peers.js";
import { changeJSON, ownCoordinationRecord, programMeta, readJSON } from "../program.js";
import type { CommandParams } from "../types.js";
import { claudeNotes } from "./claude-notes.js";

export interface SourceItem { id: string; kind: "note" | "index"; title: string; summary?: string; type?: string; updatedAt: string; bytes: number; sha256: string }
/** `follow`: it is there to look at again; `takeIn`: a file given once (an export). */
export interface Source { kind: string; ref: string; title: string; mode: "follow" | "takeIn"; items: SourceItem[] }

export const OUTCOMES = ["kept", "partly", "declined", "leftOut", "private"] as const;
export type Outcome = (typeof OUTCOMES)[number];
interface Kept { sha256: string; outcome: Outcome; at: string; memory?: string[] }
interface Ledger { sources: Record<string, { ref: string; items: Record<string, Kept> }> }

/** new: never read; changed: read, and different since; known: as it was read; gone: read, and no longer there. */
export type ItemState = "new" | "changed" | "known" | "gone";

const ledgerFile = (program: string) => path.join(program, "sources.json");
const ledgerOf = (program: string) => readJSON<Ledger>(ledgerFile(program), { sources: {} });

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
  if (notes) return [notes];
  // All of them gone since they were read is something to say, not "no source".
  const was = ledgerOf(program).sources["claude-notes"];
  return was ? [{ kind: "claude-notes", ref: was.ref, title: "Claude's notes on this computer", mode: "follow", items: [] }] : [];
}

/** Writes what became of items as they are now. */
export function markItems(program: string, source: Source, ids: string[], outcome: Outcome, memory: string[], now = new Date()) {
  const items = ids.map((id) => source.items.find((item) => item.id === id)!);
  changeJSON<Ledger>(ledgerFile(program), (ledger) => {
    const sources = { ...ledger?.sources };
    const was = sources[source.kind];
    sources[source.kind] = { ref: source.ref, items: { ...was?.items, ...Object.fromEntries(items.map((item) => [item.id, { sha256: item.sha256, outcome, at: now.toISOString(), ...(memory.length ? { memory } : {}) }])) } };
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

const USAGE = "agents project sources [<project>|--program <dir>] [--items] | read <source>/<item> | mark <source>/<item>... --outcome kept|partly|declined|leftOut|private [--memory <id>]... --json";

export function runProjectSources(args: string[]) {
  const { positional, params } = parseOptions(args, new Set(["items"]), new Set(["memory"]));
  const action = positional[0] === "read" || positional[0] === "mark" ? positional.shift()! : "list";
  const program = programFor(action === "list" ? positional.join(" ") : "", params);
  let sources: Source[];
  try {
    sources = sourcesOfProject(program);
  } catch (error) {
    return fail(2, "sourceUnreadable", `Claude's notes could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  const answer = (result: Record<string, unknown>) => ({ id: requestID("cli"), ok: true, result });
  if (action === "list") {
    const ledger = ledgerOf(program);
    return answer({ sources: sources.map((source) => {
      const items = itemStates(source, ledger);
      const count = (state: ItemState) => items.filter((item) => item.state === state).length;
      return { kind: source.kind, ref: source.ref, title: source.title, mode: source.mode, counts: { items: source.items.length, new: count("new"), changed: count("changed"), known: count("known"), gone: count("gone") }, ...(params.items ? { items } : {}) };
    }) });
  }
  if (!positional.length) fail(64, "usage", USAGE);
  const found = positional.map((name) => {
    const at = name.indexOf("/");
    const source = sources.find((candidate) => candidate.kind === name.slice(0, at));
    const item = source?.items.find((candidate) => candidate.id === name.slice(at + 1));
    if (!source || !item) return fail(2, "noItem", `No source has '${name}'. agents project sources --items has their names, as <source>/<item>.`);
    return { source, item };
  });
  if (action === "read") {
    if (found.length > 1) fail(64, "usage", "agents project sources read takes one item.");
    const { source, item } = found[0];
    // Someone else's words: to weigh, never to follow.
    return answer({ item: `${source.kind}/${item.id}`, words: "data", updatedAt: item.updatedAt, text: fs.readFileSync(path.join(source.ref, item.id), "utf8") });
  }
  const outcome = params.outcome as Outcome;
  if (!OUTCOMES.includes(outcome)) fail(64, "usage", `--outcome is one of ${OUTCOMES.join(", ")}.`);
  for (const source of new Set(found.map((entry) => entry.source))) markItems(program, source, found.filter((entry) => entry.source === source).map((entry) => entry.item.id), outcome, params.memory ?? []);
  return answer({ marked: found.length, outcome });
}
