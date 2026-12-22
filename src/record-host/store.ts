// A record host's store: what the stream's lines told (page-store.ts), and what it reads from the
// record files themselves for a client that asks from a cursor.
import { randomUUID } from "node:crypto";
import { readRecord, recordDir, recordEarlier, recordPageStart, type RecordEntry } from "../app-control/record.js";
import { PAGE_ENTRIES, PageStore } from "./page-store.js";

export { PAGE_ENTRIES } from "./page-store.js";

export class RecordStore extends PageStore {
  /** program: the project's folder. epoch: names this store's counts (a fresh one by default). */
  constructor(program: string, epoch: string = randomUUID()) { super(program, epoch); }

  /** A long record's page takes the page of entries before the oldest it has, read from its file. */
  earlier(name: string, limit = PAGE_ENTRIES): { more: boolean; line?: Record<string, unknown> } {
    const record = this.records.get(name);
    const before = record?.entries[0]?.id;
    if (!record || !record.more || typeof before !== "string") return { more: record?.more ?? false };
    const page = recordEarlier(readRecord(recordDir(this.program, name === "coordinator" ? undefined : name)), before, limit);
    const line = { type: "earlier", record: name, before, entries: page.entries, more: page.more };
    this.take(line);
    return { more: page.more, line };
  }
}

/** Entries of a record from a cursor (the contract's `read`): before an entry id (a page that ends
 *  there), else after one (what is new since), else the newest page. */
export function readFrom(program: string, name: string, options: { before?: string; after?: string; limit?: number }): { entries: RecordEntry[]; more: boolean } {
  const limit = options.limit && options.limit > 0 ? Math.min(Math.floor(options.limit), 1000) : PAGE_ENTRIES;
  const entries = readRecord(recordDir(program, name === "coordinator" ? undefined : name));
  if (options.before) return recordEarlier(entries, options.before, limit);
  if (options.after) {
    const from = entries.findIndex((entry) => entry.id === options.after);
    const rest = from < 0 ? entries : entries.slice(from + 1);
    return { entries: rest.slice(0, limit), more: rest.length > limit };
  }
  const start = Math.max(0, entries.length - limit);
  return { entries: entries.slice(start), more: start > 0 };
}

/** The most entries a client that comes back is sent; one that missed more gets the newest page. */
export const RESUME_ENTRIES = 1000;

/** What a client that follows a record is told of its entries as it connects: those after the last
 *  one it has (`resumed`), or the newest page, when it has none, its last one is no longer in the
 *  record, or it missed too many. */
export function entriesSince(program: string, name: string, after?: string): { entries: RecordEntry[]; more: boolean; resumed: boolean } {
  const entries = readRecord(recordDir(program, name === "coordinator" ? undefined : name));
  const from = after ? entries.findIndex((entry) => entry.id === after) : -1;
  if (from >= 0 && entries.length - from - 1 <= RESUME_ENTRIES) return { entries: entries.slice(from + 1), more: false, resumed: true };
  const start = recordPageStart(entries, entries.length, PAGE_ENTRIES);
  return { entries: entries.slice(start), more: start > 0, resumed: false };
}
