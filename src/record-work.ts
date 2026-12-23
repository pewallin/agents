// Whether work is under way on a thread's or the coordinator's record, from its entries and its
// runs: the one answer the page's Working row, the page's title mark, the Threads list's row and
// the project's mark all give (Peter, 2026-12-17: rows and the page's title spun while the page
// itself showed nothing working and the agent was done). Pure, so the web page imports it too.
//
// Work is under way while
//   - a turn runs: the last turn began and has not ended, and the subagent it ran in has not ended
//     (a subagent that rested, was closed or died ends its turn, whether or not its end was written);
//   - or a message waits for its turn: written after the last turn began, not steered into it, and
//     not one the turn under way then took in, nor one whose start failed. It stops waiting once a
//     turn takes it, once its subagent's agent said it would not begin on it (an "unbegun" notice),
//     or NO_AGENT_MS after it was written while no subagent runs for it (the page says so instead).
//     One from an agent waits with a record that goes on by itself later (a "resume" notice: its
//     agent is out of usage): that is a wait the page tells, not work.
// A message another agent sent only for knowing (`rides`) waits for none.
// A message written while a turn ran, and no turn started on it after that turn ended, was taken
// into that turn (an agent reads what is typed while it works): it waits only NO_AGENT_MS more.

/** How long a message may wait with nothing begun on it before the page stops calling it work. */
export const NO_AGENT_MS = 20_000;

/** The fields of a record entry this needs (record.ts RecordEntry; the page's own type). */
export interface WorkEntry {
  id?: string;
  kind: string;
  at: string;
  from?: string;
  phase?: "start" | "end";
  run?: string;
  woke?: boolean;
  steer?: boolean;
  rides?: boolean;
  text?: string;
  files?: string[];
  only?: string[];
  notice?: string;
  reason?: string;
  ended?: boolean;
}

/** The fields of a run this needs: whether its subagent has ended. */
export interface WorkRun { id: string; endedAt?: string }

export interface Work {
  /** A turn runs, or a message waits for one. */
  working: boolean;
  /** The turn that runs (its run, "" for one without), when one does. */
  turn?: string;
  /** Since when a message waits for its turn (from when the turn before it ended, if later). */
  waitsSince?: string;
  /** Why a message written since the last turn began does not wait (undefined when there is none,
   *  or it waits): a turn under way will take it (behind), the turn it was written in took it
   *  (taken), the start made for it failed (failed), its agent has not begun on it and said why
   *  (unbegun), no subagent runs for it (no-agent: the page says so in its place), or it waits with
   *  its record for the agent's limit to open again (resume). */
  stale?: "behind" | "taken" | "failed" | "unbegun" | "no-agent" | "resume";
  /** When this answer changes with time alone (ms): a reader that keeps it reads again then. */
  until?: number;
}

function said(entry: WorkEntry): boolean {
  return (entry.kind === "message" && !entry.rides) || (entry.kind === "answer" && Boolean(entry.text || entry.files?.length));
}

/** `runs` undefined: its subagents are not known, so none counts as ended and none as missing. */
export function workUnderWay(entries: readonly WorkEntry[], runs: readonly WorkRun[] | undefined, now: number = Date.now()): Work {
  const ended = (run: string | undefined) => Boolean(run && runs?.find((candidate) => candidate.id === run)?.endedAt);
  let running: { run?: string; woke: boolean } | undefined;
  // The message that waits: when it was written, the turn it was written in, when that turn took it.
  let pending: { at: string; users?: boolean; during?: { run?: string; woke: boolean }; taken?: string; failed?: boolean } | undefined;
  let lastEndAt: string | undefined;
  let lastStart = -1;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (said(entry)) {
      // Into the turn under way: steered there, or an answer to what that turn asks.
      if (running && (entry.steer || entry.kind === "answer")) continue;
      if (pending?.taken) pending = undefined;
      pending ??= { at: entry.at };
      if (entry.kind === "answer" || entry.from === undefined || entry.from === "user") pending.users = true;
      if (running && !running.woke) pending.during ??= running;
      continue;
    }
    if (entry.kind === "deleted" && !entry.only) {
      pending = undefined;
      continue;
    }
    if (entry.kind !== "turn") continue;
    if (entry.phase === "start") {
      lastStart = index;
      if (pending?.taken && Date.parse(entry.at) - Date.parse(pending.taken) >= NO_AGENT_MS) pending = undefined;
      // A turn a note or wake began is not the one a waiting message waits for.
      if (!entry.woke) pending = undefined;
      running = { run: entry.run, woke: Boolean(entry.woke) };
      continue;
    }
    lastEndAt = entry.at;
    const own = running && (running.run ?? "") === (entry.run ?? "") ? running : undefined;
    if (own) running = undefined;
    if (own && pending?.during === own) pending.taken = entry.at;
    // An end with no turn of its own under way: the start a waiting message was to make failed.
    if (!own && pending) pending.failed = true;
  }

  const turn = running && !ended(running.run) ? { turn: running.run ?? "" } : {};
  const working = running !== undefined && !ended(running.run);
  if (!pending) return { working, ...turn };
  // A message waits its turn behind one that runs (or ran in a subagent that went without its end).
  if (pending.failed) return { working, ...turn, stale: "failed" };
  if (running && !running.woke) return { working, ...turn, stale: "behind" };
  const changes: number[] = [];
  if (pending.taken) {
    const lastStartAt = lastStart >= 0 ? Date.parse(entries[lastStart].at) : undefined;
    const takenAt = Date.parse(pending.taken);
    if (now - takenAt >= NO_AGENT_MS || (lastStartAt !== undefined && lastStartAt - takenAt >= NO_AGENT_MS)) return { working, ...turn, stale: "taken" };
    changes.push(takenAt + NO_AGENT_MS);
  }
  // What its subagent's agent says about it: it has not begun on it, and why.
  const closed = new Set(entries.flatMap((entry) => (entry.kind === "notice" && entry.ended && entry.notice ? [entry.notice] : [])));
  const open = [...entries].reverse().find((entry, back) => entry.kind === "notice" && !entry.ended && !closed.has(entry.notice ?? "")
    && entries.length - 1 - back > lastStart && !ended(entry.run));
  if (open?.reason === "resume" && !pending.users) return { working, ...turn, stale: "resume" };
  const notice = open?.reason === "resume" ? undefined : open;
  if (notice?.reason === "unbegun") return { working, ...turn, stale: "unbegun" };
  const since = lastEndAt && Date.parse(lastEndAt) > Date.parse(pending.at) ? lastEndAt : pending.at;
  if (!notice && runs && runs.every((run) => run.endedAt)) {
    if (now - Date.parse(since) >= NO_AGENT_MS) return { working, ...turn, stale: "no-agent" };
    changes.push(Date.parse(since) + NO_AGENT_MS);
  }
  return { working: true, ...turn, waitsSince: since, ...(changes.length ? { until: Math.min(...changes) } : {}) };
}
