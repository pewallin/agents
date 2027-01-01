// How far the user has read a record: the newest entry a page of it showed them, in the record's
// own folder (seen.json), so a page on any of their devices knows what is new. Nothing else reads
// it: a message is never held, sent or counted by it.
import fs from "node:fs";
import path from "node:path";
import { readRecord, recordDir } from "./record.js";

export const SEEN_FILE = "seen.json";

export interface Seen { entry: string; at: string }

export function readSeen(dir: string): Seen | undefined {
  try {
    const { entry, at } = JSON.parse(fs.readFileSync(path.join(dir, SEEN_FILE), "utf8")) as Partial<Seen>;
    return typeof entry === "string" && typeof at === "string" ? { entry, at } : undefined;
  } catch { return undefined; }
}

/** Marks a record ("coordinator" or a task) read as far as `entry`, and answers how far it now is. It only moves forward: a
 *  page further back says nothing new. An entry the record does not have changes nothing. */
export function markSeen(program: string, record: string, entry: string): Seen | undefined {
  const dir = recordDir(program, record === "coordinator" ? undefined : record);
  const before = readSeen(dir);
  if (before?.entry === entry) return before;
  const entries = readRecord(dir);
  const to = entries.findIndex((each) => each.id === entry);
  if (to < 0 || (before && entries.findIndex((each) => each.id === before.entry) >= to)) return before;
  const seen = { entry, at: entries[to].at };
  const file = path.join(dir, SEEN_FILE);
  const temporary = `${file}.${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(seen)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
  return seen;
}
