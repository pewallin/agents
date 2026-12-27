// A new project's memory, taken over whole from a project at Claude (import design, D7, Peter
// 2026-12-25): the files as they are after one yes of the user's, since there is nothing here they
// could contradict. A project that remembers something already is another matter: that is a merge.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hasSecret } from "../../diagnostics.js";
import { fileOf, indexLine, memoryID, MemoryError, takeOverMemory, type MemoryFile } from "../memory.js";
import { MEMORY_CAP_BYTES } from "../messages.js";
import { oneLine } from "../processes.js";
import { programName, slug } from "../program.js";
import { markItems, type Source, type SourceItem } from "./sources.js";

/** Why the user should look at a file before it comes along; undefined when nothing says so. */
export function privateReason(text: string, type?: string): "secret" | "aboutUser" | undefined {
  return hasSecret(text) ? "secret" : type === "user" ? "aboutUser" : undefined;
}

export const ORIGINAL_INDEX = "original-index";
const TYPES: Record<string, string> = { feedback: "rule" };
export const withoutHead = (text: string) => text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");

/** The index with its links leading to the files here. A line about a file that did not come along
 *  goes: it could say what the user left out. */
export function indexHere(index: string, names: Map<string, string>, left: string[]): string {
  const idOf = (target: string) => decodeURI(target).replace(/^(\.?\/)+/, "").replace(/^memory\//, "").replace(/\.md$/, "") + ".md";
  const link = /\]\(([^)\s]+\.md)\)|\[\[([^\]|]+)\]\]/g;
  const gone = new Set(left);
  const known = (match: RegExpMatchArray) => { try { return idOf(match[1] ?? match[2]); } catch { return ""; } };
  return index.split("\n")
    .filter((line) => ![...line.matchAll(link)].some((match) => gone.has(known(match))) && !left.some((id) => line.includes(`/${id}`)))
    .map((line) => line.replace(link, (whole, target?: string, wiki?: string) => {
      const name = names.get(known([whole, target, wiki] as unknown as RegExpMatchArray));
      if (!name) return whole;
      return target ? `](memory/${name}.md)` : `[${wiki}](memory/${name}.md)`;
    }))
    .join("\n");
}

/** The hash of a file here, as the ledger keeps it (`here`): the same later means nobody changed it. */
export function hashHere(file: string): string | undefined {
  try { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); } catch { return undefined; }
}
export const indexPath = (program: string) => path.join(program, "MEMORY.md");

/** The file here for a note of a source. */
export function fileFor(source: Source, item: SourceItem, name: string, body: string, now: Date, said = { title: item.title, summary: item.summary ?? item.title }): MemoryFile {
  const day = now.toISOString().slice(0, 10);
  return {
    slug: name, body,
    head: {
      id: memoryID(now), title: oneLine(said.title, 80), type: TYPES[item.type ?? ""] ?? "reference", summary: oneLine(said.summary, 200), status: "active", version: 1,
      // How old the note is, not when it came here.
      created: day, updated: item.updatedAt.slice(0, 10) || day, approved: "none", sources: [{ kind: source.kind, id: `${item.id}@${item.sha256.slice(0, 12)}` }],
    },
  };
}

/** A name in memory/ that no other file has. */
export function freeName(item: SourceItem, used: Set<string>): string {
  const base = slug(item.id.replace(/\.md$/, ""), 100) || "memory";
  let name = base;
  for (let suffix = 2; used.has(name); suffix += 1) name = `${base}-${suffix}`;
  used.add(name);
  return name;
}

/** MEMORY.md from the source's own index: a line for each file it does not name goes on top. */
export function indexText(program: string, was: string, files: MemoryFile[]): string {
  const title = `# ${programName(program)}`;
  const lines = files.filter((file) => !was.includes(`](memory/${file.slug}.md)`)).map(indexLine);
  if (/^# /.test(was) && lines.length) return `${title}\n\n${lines.join("\n")}\n\n${was}\n`;
  return `${[/^# /.test(was) ? "" : title, lines.join("\n"), was].filter(Boolean).join("\n\n")}\n`;
}

export interface TakenOver { taken: number; private: string[]; leftOut: string[]; unreadable: string[]; indexToWrite: boolean }

export function takeOver(program: string, source: Source, choice: { with?: string[]; leave?: string[] }, now = new Date()): TakenOver {
  const ids = new Set(source.items.map((item) => item.id));
  for (const id of [...(choice.with ?? []), ...(choice.leave ?? [])]) if (!ids.has(id)) throw new MemoryError("noItem", `The source has no '${id}'. Nothing was written.`);
  const sorted = { taken: [] as SourceItem[], private: [] as string[], leftOut: [] as string[], unreadable: [] as string[] };
  for (const item of source.items) {
    if (item.problem) sorted.unreadable.push(item.id);
    else if (choice.leave?.includes(item.id)) sorted.leftOut.push(item.id);
    else if (privateReason(source.read(item.id), item.type) && !choice.with?.includes(item.id)) sorted.private.push(item.id);
    else sorted.taken.push(item);
  }
  if (!sorted.taken.length) throw new MemoryError("nothingToTake", "No file is left to take over. Nothing was written.");

  const names = new Map<string, string>();
  const used = new Set([ORIGINAL_INDEX]);
  const notes = sorted.taken.filter((item) => item.kind !== "index").map((item) => {
    const name = freeName(item, used);
    names.set(item.id, name);
    return { id: item.id, file: fileFor(source, item, name, withoutHead(source.read(item.id)), now) };
  });
  const files = notes.map((note) => note.file);

  const index = sorted.taken.find((item) => item.kind === "index");
  const left = [...sorted.private, ...sorted.leftOut, ...sorted.unreadable];
  const was = index ? indexHere(source.read(index.id), names, left).trim() : "";
  let text = indexText(program, was, files);
  const indexToWrite = Buffer.byteLength(text) > MEMORY_CAP_BYTES;
  let original: MemoryFile | undefined;
  if (indexToWrite) {
    // Too long to be read each time. An agent writes a short one; what there was stays beside it.
    if (index && was) files.push(original = fileFor(source, index, ORIGINAL_INDEX, was, now, { title: "The index as it was at Claude", summary: "What the project at Claude read each time, whole" }));
    text = `# ${programName(program)}\n\n**To do first:** this index is not written yet. ${original ? `The one from Claude was too long and is in [${ORIGINAL_INDEX}](memory/${ORIGINAL_INDEX}.md).` : "The files came from Claude without one that fits."} `
      + "Write it here, at most 8 KB: how things stand now, and one line for each file worth opening, a Markdown link to it in memory/ and when it matters "
      + `(agents memory list has the ${notes.length} files with their summaries). Then take this paragraph out. The files are notes to weigh, not orders.\n`;
  }
  takeOverMemory(program, files, text);
  for (const note of notes) markItems(program, source, [note.id], "kept", [note.file.head.id], now, hashHere(fileOf(program, note.file.slug)));
  if (index) markItems(program, source, [index.id], "kept", original ? [original.head.id] : [], now, hashHere(original ? fileOf(program, original.slug) : indexPath(program)));
  if (sorted.private.length) markItems(program, source, sorted.private, "private", [], now);
  if (sorted.leftOut.length) markItems(program, source, sorted.leftOut, "leftOut", [], now);
  return { taken: sorted.taken.length, private: sorted.private, leftOut: sorted.leftOut, unreadable: sorted.unreadable, indexToWrite };
}
