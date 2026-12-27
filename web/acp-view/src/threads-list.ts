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
  /** What its age counts from (ISO): its last change. */
  at?: string;
  /** When it started (ISO), which orders Working. */
  startedAt?: string;
  pane?: string;
  /** Where its tab is: "here" in this workspace, else that workspace's name. */
  place?: string;
  /** The agent that ran its latest turn ("claude", "codex"), and that turn's run, which opens it. */
  agent?: string;
  run?: string;
  /** The other computer it runs on (docs/runner.md), and whether that one is not connected now. */
  on?: string;
  away?: boolean;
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
export function rowsFromListing(listing: { name: string; program?: string; threads: Array<{ task: string; title: string; state: string; dead?: { text: string }; waits?: { text?: string; until?: string }; updatedAt?: string | null; resolvedAt?: string | null; createdAt?: string | null; line?: string | null; pane?: string | null; turnAgent?: string | null; turnRun?: string | null }> }, program: string): ThreadsList {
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
      ...(thread.createdAt ? { startedAt: thread.createdAt } : {}),
      ...(thread.pane && thread.state !== "resolved" ? { pane: thread.pane } : {}),
      ...(thread.turnAgent ? { agent: thread.turnAgent } : {}),
      ...(thread.turnRun ? { run: thread.turnRun } : {}),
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

const time = (at: string | undefined) => {
  const value = at ? Date.parse(at) : NaN;
  return Number.isFinite(value) ? value : -Infinity;
};

/** Rows by their last change, newest first; rows without one last, in the order they came. */
function newestFirst(rows: ThreadRow[]): ThreadRow[] {
  return [...rows].sort((a, b) => time(b.at) - time(a.at) || 0);
}

/** Threads in sections (threads rework, D2): Needs you (only while there is one; a failed thread
 *  is there too, its mark red), Working, Idle. Only Working keeps a fixed place, the order the
 *  threads started in, since a working thread's age changes with every report; every other section,
 *  Resolved too (splitRows), goes by the age its rows show, newest first: there that age is when
 *  the thread asked, went quiet or was resolved, so a row still moves only when it changes section
 *  (Peter, 2026-12-11 and 2026-12-13). */
export function threadSections(threads: ThreadRow[]): Array<{ name: string; rows: ThreadRow[] }> {
  const of = (marks: RowMark[]) => threads.filter((row) => marks.includes(row.mark));
  const startOrder = (rows: ThreadRow[]) => [...rows].sort((a, b) => {
    const [x, y] = [time(a.startedAt), time(b.startedAt)];
    return x === y ? 0 : x === -Infinity ? 1 : y === -Infinity ? -1 : x - y;
  });
  return [
    { name: "Needs you", rows: newestFirst(of(["waits", "failed"])) },
    { name: "Working", rows: startOrder(of(["working"])) },
    { name: "Idle", rows: newestFirst(of(["idle", "watches", "dead"])) },
  ].filter((section) => section.rows.length > 0);
}

/** A section as drawn: its name and its rows' tasks, in order. */
export interface PlacedSection { name: string; tasks: string[] }

const SECTION_ORDER = ["Needs you", "Working", "Idle"];

export function placedSections(sections: Array<{ name: string; rows: ThreadRow[] }>): PlacedSection[] {
  return sections.map((section) => ({ name: section.name, tasks: section.rows.map((row) => row.task) }));
}

/** The sections while the pointer is over the list (Peter's rule: nothing moves under the
 *  pointer): every row keeps the place it was drawn in, with its new mark, line and age, until the
 *  pointer leaves and the rows glide to their new places. So does one that was resolved meanwhile
 *  (`threads` are all of them); only a deleted one leaves its place. A new one comes last in its
 *  own section. */
export function heldSections(held: readonly PlacedSection[], threads: ThreadRow[]): Array<{ name: string; rows: ThreadRow[] }> {
  const byTask = new Map(threads.map((row) => [row.task, row]));
  const placed = new Set<string>();
  const sections = held.map((section) => ({
    name: section.name,
    rows: section.tasks.flatMap((task) => {
      const row = byTask.get(task);
      if (!row || placed.has(task)) return [];
      placed.add(task);
      return [row];
    }),
  }));
  for (const fresh of threadSections(threads.filter((row) => !placed.has(row.task)))) {
    const section = sections.find((each) => each.name === fresh.name);
    if (section) section.rows.push(...fresh.rows);
    else sections.push(fresh);
  }
  return sections
    .filter((section) => section.rows.length > 0)
    .sort((a, b) => SECTION_ORDER.indexOf(a.name) - SECTION_ORDER.indexOf(b.name));
}

/** How many idle threads show at once; the others fold under them (Peter, 2026-12-22: the list must
 *  not overwhelm). No headings by day: each row says its age, and "1d" stood under two of them. */
export const IDLE_SHOWN = 5;
/** Fewer than this many are not worth a fold: they show. */
const FOLD_LEAST = 3;

/** The fold as last drawn: whether there was one, and the tasks above it. */
export interface DrawnFold { folded: boolean; shown: ReadonlySet<string> }

/** Idle as drawn: its newest rows, and the rest, which fold. A thread whose session died is never
 *  folded away. While the pointer is over the list (`held`, the fold as last drawn) no row crosses
 *  the fold and none comes or goes; a new thread waits under it. */
export function foldIdle(rows: ThreadRow[], held?: DrawnFold): { shown: ThreadRow[]; rest: ThreadRow[] } {
  if (held && !held.folded) return { shown: rows, rest: [] };
  const isShown = (row: ThreadRow, index: number) => (held ? held.shown.has(row.task) : index < IDLE_SHOWN || row.mark === "dead");
  const rest = rows.filter((row, index) => !isShown(row, index));
  if (!held && rest.length < FOLD_LEAST) return { shown: rows, rest: [] };
  return { shown: rows.filter(isShown), rest };
}

/** The open rows, and the resolved ones (folded at the foot) newest first by their last change. */
export function splitRows(threads: ThreadRow[]): { open: ThreadRow[]; resolved: ThreadRow[] } {
  return { open: threads.filter((row) => row.mark !== "resolved"), resolved: newestFirst(threads.filter((row) => row.mark === "resolved")) };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Rows under when they last changed, newest first as they came (Resolved, Peter 2026-12-22): Today,
 *  Yesterday, Previous 7 days, Previous 30 days, then a heading per month, with its year once that is
 *  not this one. By calendar day in the reader's own time zone, never by hours: 23:50 last night is
 *  Yesterday at 00:10. Rows without a time come last, under Older. No empty group. */
export function timeGroups(rows: ThreadRow[], now = new Date()): Array<{ name: string; rows: ThreadRow[] }> {
  const dayStart = (back: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime();
  const [today, yesterday, week, month] = [0, 1, 7, 30].map(dayStart);
  const nameOf = (row: ThreadRow) => {
    const at = time(row.at);
    if (at === -Infinity) return "Older";
    if (at >= today) return "Today";
    if (at >= yesterday) return "Yesterday";
    if (at >= week) return "Previous 7 days";
    if (at >= month) return "Previous 30 days";
    const date = new Date(at);
    const name = MONTHS[date.getMonth()];
    return date.getFullYear() === now.getFullYear() ? name : `${name} ${date.getFullYear()}`;
  };
  const groups: Array<{ name: string; rows: ThreadRow[] }> = [];
  for (const row of rows) {
    const name = nameOf(row);
    const last = groups.at(-1);
    if (last?.name === name) last.rows.push(row);
    else groups.push({ name, rows: [row] });
  }
  return groups;
}

/** How many resolved threads show when Resolved opens, and how many more with each press (Peter,
 *  2026-12-27: also for overview, so a list of hundreds does not go on by itself as it is scrolled). */
export const RESOLVED_SHOWN = 10;
export const RESOLVED_STEP = 50;

/** How much of a list of `total` shows when `asked` rows are asked for: the rows shown, how many the
 *  next press adds (never leaving one or two for a press of their own), what to ask for then, and
 *  whether it shows more than it opens with. Asked for all, it stays whole as new ones come. */
export function pageOf(total: number, asked: number): { shown: number; more: number; next: number; less: boolean } {
  const rest = total - asked;
  const shown = rest < FOLD_LEAST ? total : asked;
  const left = total - shown;
  const more = left - RESOLVED_STEP < FOLD_LEAST ? left : RESOLVED_STEP;
  return { shown, more, next: more === left ? Infinity : shown + more, less: asked > RESOLVED_SHOWN && total - RESOLVED_SHOWN >= FOLD_LEAST };
}

/** The first `count` rows of the groups, each group cut where the count ends. */
export function firstRows(groups: Array<{ name: string; rows: ThreadRow[] }>, count: number): Array<{ name: string; rows: ThreadRow[] }> {
  let left = count;
  return groups.flatMap((group) => {
    const rows = group.rows.slice(0, Math.max(0, left));
    left -= group.rows.length;
    return rows.length > 0 ? [{ name: group.name, rows }] : [];
  });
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
