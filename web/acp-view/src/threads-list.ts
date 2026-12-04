// A project's Threads tab (Projects and Threads, P3 and C3): one row per thread, the same row as
// Needs you and ⌘K give it. The app hands the rows to the page whenever they change
// (`__agentsNextApplyThreads`, from its thread listing and its panes); a page the app does not
// feed (another browser, an older app) reads the host's listing once.
import { create } from "zustand";
import { PAGE_ENTRIES, definePageEntry } from "./bridge";

/** working, waits (for you), idle, dead (its session is, and it is not finished), watches (it
 *  waits on a watch or reminder of its own), or resolved (folded at the foot). */
export type RowMark = "working" | "waits" | "idle" | "dead" | "watches" | "resolved" | "failed";

export interface ThreadRow {
  task: string;
  title: string;
  mark: RowMark;
  /** Where it stands now, in plain words: the open question while it waits on you, the step under way while it works, else the status its agent last gave. */
  line?: string;
  /** What its age counts from (ISO). */
  at?: string;
  pane?: string;
  /** Where its tab is: "here" in this workspace, else that workspace's name. */
  place?: string;
}

export interface ThreadsList {
  program: string;
  name: string;
  threads: ThreadRow[];
}

export const useThreadsList = create<{ list: ThreadsList | null; fromApp: boolean }>(() => ({ list: null, fromApp: false }));

if (typeof window !== "undefined") {
  definePageEntry(PAGE_ENTRIES.applyThreads, (value: ThreadsList) => {
    useThreadsList.setState({ list: { ...value, threads: value.threads ?? [] }, fromApp: true });
  });
}

/** The host's listing (GET /api/threads) in the rows' words, for a page the app does not feed. */
export function rowsFromListing(listing: { name: string; program?: string; threads: Array<{ task: string; title: string; state: string; dead?: { text: string }; waits?: { text?: string; until?: string }; updatedAt?: string | null; resolvedAt?: string | null; line?: string | null; pane?: string | null }> }, program: string): ThreadsList {
  const mark = ({ state, dead, waits }: { state: string; dead?: unknown; waits?: unknown }): RowMark => dead ? "dead" : waits ? "watches" : state === "working" ? "working" : state === "needs-you" ? "waits" : state === "resolved" ? "resolved" : "idle";
  return {
    program,
    name: listing.name,
    threads: listing.threads.map((thread) => ({
      task: thread.task,
      title: thread.title || thread.task,
      mark: mark(thread),
      ...(thread.dead ? { line: thread.dead.text } : thread.waits ? { line: waitsLine(thread.waits) } : thread.line ? { line: thread.line } : {}),
      ...((thread.state === "resolved" ? thread.resolvedAt : thread.updatedAt) ? { at: (thread.state === "resolved" ? thread.resolvedAt : thread.updatedAt) as string } : {}),
      ...(thread.pane && thread.state !== "resolved" ? { pane: thread.pane } : {}),
    })),
  };
}

/** What a thread waits on by itself, as its row says it: "Waits until 14:30: Look at the deploy",
 *  "Waits for: CI of the release". The app's rows say the same (AgentThread.Waits.line). */
export function waitsLine(waits: { text?: string; until?: string }): string {
  const at = waits.until ? new Date(waits.until) : undefined;
  if (at && Number.isFinite(at.getTime())) {
    const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
    return waits.text ? `Waits until ${time}: ${waits.text}` : `Waits until ${time}`;
  }
  return waits.text ? `Waits for: ${waits.text}` : "Waits for a check of its own";
}

/** The open rows in the order the app gives them (the order they started, so a row never
 *  moves), and the resolved ones apart. */
/** Threads in sections (threads rework, D2): Needs you (only while there is one; a failed thread
 *  is there too, its mark red), Working, Idle. A row keeps its place in the listing's order and
 *  moves section only when its state changes, never by age. */
export function threadSections(threads: ThreadRow[]): Array<{ name: string; rows: ThreadRow[] }> {
  const of = (marks: RowMark[]) => threads.filter((row) => marks.includes(row.mark));
  return [
    { name: "Needs you", rows: of(["waits", "failed"]) },
    { name: "Working", rows: of(["working"]) },
    { name: "Idle", rows: of(["idle", "watches", "dead"]) },
  ].filter((section) => section.rows.length > 0);
}

export function splitRows(threads: ThreadRow[]): { open: ThreadRow[]; resolved: ThreadRow[] } {
  return { open: threads.filter((row) => row.mark !== "resolved"), resolved: threads.filter((row) => row.mark === "resolved") };
}

/** How long ago, as the app's rows say it: "now", "5m", "3h", "2d". */
export function shortAge(at: string | null | undefined, now = Date.now()): string {
  const ms = at ? now - Date.parse(at) : NaN;
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
