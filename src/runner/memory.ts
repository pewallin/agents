// A project's memory (app-control/memory.ts) on two computers: MEMORY.md and one file a subject in
// memory/. Written on one side, a file replaces the other's. Written on both before either heard of
// it, nothing of either is lost: the index and each subject keep what the other side added.
import fs from "node:fs";
import { fileOf, linksIn, memoryText, parseMemory, saidByUser, slugsIn, type MemoryFile } from "../app-control/memory.js";
import { addedLines, withAdded } from "./carry.js";

const read = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return undefined; } };

/** Whether a memory of this name may be written here: a file in memory/, and nothing else. */
export const memoryName = (name: unknown): name is string => typeof name === "string" && /^\w[\w.-]{0,120}$/.test(name);

/** The project's memories as they stand, each with when it was last written. */
export function memoriesOf(program: string): Array<{ name: string; file: string; stamp: string }> {
  return slugsIn(program).filter(memoryName).flatMap((name) => {
    const file = fileOf(program, name);
    try { const { size, mtimeMs } = fs.statSync(file); return [{ name, file, stamp: `${size}:${mtimeMs}` }]; } catch { return []; }
  });
}

/** The index with the lines the other side added. A memory that has a line keeps it as it is: what
 *  that line says comes with the memory itself. */
export function indexWith(text: string, added: string[]): string {
  const known = new Set(linksIn(text));
  return withAdded(text, added.filter((line) => !linksIn(line).some((name) => known.has(name))));
}

/** A memory both sides changed: `kept`, and what `came` says that it does not. Nobody has approved
 *  the two together. */
export function mergedMemory(kept: string, came: string): string {
  const [own, other] = [parseMemory(kept), parseMemory(came)];
  if (!other) return kept;
  if (!own) return came;
  if (own.body === other.body) return other.head.version > own.head.version ? came : kept;
  const body = withAdded(own.body, addedLines(own.body, other.body));
  if (body === own.body) return kept;
  const known = new Set(own.head.sources.map((source) => JSON.stringify(source)));
  const sources = [...own.head.sources, ...other.head.sources.filter((source) => !known.has(JSON.stringify(source)))];
  return memoryText({ ...own.head, sources, approved: "none", version: Math.max(own.head.version, other.head.version) + 1 }, body);
}

/** A runner's memory as the project takes it; undefined when it is none. That the user approved it
 *  stands only with words of theirs in the project's record, or as it stood here already. */
export function memoryFrom(program: string, name: string, text: string): MemoryFile | undefined {
  const came = parseMemory(text);
  if (!came) return undefined;
  const own = parseMemory(read(fileOf(program, name)) ?? "");
  const approved = came.head.approved === "user"
    && ((own?.head.approved === "user" && own.body === came.body) || came.head.sources.some((source) => source.kind === "message" && saidByUser(program, source.id)));
  return { slug: name, body: came.body, head: { ...came.head, approved: approved ? "user" : "none" } };
}
