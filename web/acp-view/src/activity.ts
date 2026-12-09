// The Agent Activity page (?page=activity, agent-control spec M6): what agents ran in Agents Next,
// newest first, by agent, one row each ("12:04  Split Right → vim · beryl"), with the ones that
// did not simply run marked (Waiting for you, Denied, Failed). The app hands it the log
// (PAGE_ENTRIES.applyActivity) and again whenever an agent runs something. On demand only: the
// page never announces itself.
import { create } from "zustand";

export interface ActivityRow {
  id: string;
  /** ISO 8601. */
  at: string;
  line: string;
  /** The word after a row that did not simply run. */
  mark?: string;
  /** Its colour: waits (orange), failed (red); none for the rest. */
  state?: "waits" | "failed";
  /** Why it failed or was refused. */
  why?: string;
}

export interface ActivityGroup { agent: string; rows: ActivityRow[] }

/** The groups the app handed, read defensively. */
export function readActivity(value: unknown): ActivityGroup[] {
  const groups = (value as { groups?: unknown } | null)?.groups;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group): ActivityGroup[] => {
    const { agent, rows } = (group ?? {}) as Record<string, unknown>;
    if (typeof agent !== "string" || !Array.isArray(rows)) return [];
    const read = rows.flatMap((row): ActivityRow[] => {
      const { id, at, line, mark, state, why } = (row ?? {}) as Record<string, unknown>;
      if (typeof id !== "string" || typeof at !== "string" || typeof line !== "string") return [];
      return [{
        id, at, line,
        ...(typeof mark === "string" ? { mark } : {}),
        ...(state === "waits" || state === "failed" ? { state } : {}),
        ...(typeof why === "string" && why ? { why } : {}),
      }];
    });
    return read.length ? [{ agent, rows: read }] : [];
  });
}

/** A row's time: the clock today, the day and clock before (the log keeps 30 days). */
export function activityTime(at: string, now: Date = new Date()): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const clock = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return sameDay ? clock : `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${clock}`;
}

/** What the app handed last; null until it has. */
export const useActivity = create<{ groups: ActivityGroup[] | null }>(() => ({ groups: null }));
