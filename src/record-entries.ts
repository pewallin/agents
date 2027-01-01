// What a record holds (its entries, its subagents' runs) and the rules every reader of it goes by:
// the CLI (app-control/record.ts, which keeps the files and gives these on) and the web page that
// draws a record (web/acp-view/src/record-page.ts). Pure, so both import it. Whether work is under
// way is record-work.ts's.

import type { SentFrom } from "./app-control/sent-from.js";
import type { WorkRun } from "./record-work.js";
import type { Asked } from "./asked.js";

/** stopped: someone stopped the turn (Stop, Esc in its view); interrupted: its agent went. */
export type TurnOutcome = "ok" | "quiet" | "stopped" | "interrupted" | "failed" | "compacted" | "compact-failed";

export type CardKind = "question" | "permission";
export type NotifyReason = "waiting" | "done" | "failed";

interface EntryBase { id: string; at: string }

/** A thread's question as the project's chat shows it (app-control/asked-in-project.ts). */
export interface AskedInProject {
  task: string; title?: string; card: string; text: string; questions?: Asked[]; final?: true;
  answer?: { at: string; text?: string; pressed?: true; closed?: string };
}

export type RecordEntry = EntryBase & (
  | { kind: "message"; from: "user" | "agent" | "coordinator"; who?: string; text: string; via?: string; /** Where the user wrote it. */ sentFrom?: SentFrom; cid?: string; steer?: boolean; delivery?: string; files?: string[]; forwarded?: ForwardedMessage[];
      /** From another thread, or another project's agent (app-control/peers.ts): the exchange it is
       *  in, what it is there, and that project's name. */
      exchange?: string; as?: "question" | "answer" | "message"; project?: string;
      /** It started nothing: its agent gets it with its next turn. */ rides?: boolean }
  /** What this record's agent asked, told or answered another thread or project (app-control/peers.ts):
   *  the sender's side of the exchange. `failed`: it was not sent, and why. */
  | { kind: "sent"; to: string; task?: string; project?: string; exchange: string; as: "question" | "answer" | "message"; text: string; forwarded?: ForwardedMessage[]; failed?: string }
  /** `files`: the copies of what it attaches; `sources`: the file each was copied from, in the same order. */
  | { kind: "post"; run?: string; text: string; notify?: NotifyReason; status?: string; files?: string[]; sources?: string[];
      /** The thread a coordinator's post is about: its line stands over it. */ about?: { task: string; title?: string } }
  | { kind: "report"; run?: string; text: string; outputs?: string[]; state?: "done" | "blocked" }
  | { kind: "card"; card: string; ask: CardKind; text: string; options?: string[]; run?: string; terminal?: boolean; files?: string[]; sources?: string[];
      /** What a question asks the user to choose between (asked.ts); `text` is then its sentence. */ questions?: Asked[];
      /** What it rests on, Markdown, shown over the questions. */ background?: string;
      /** What it asks for cannot be undone. */ final?: true;
      /** Its agent asked with a tool of its own, which waits for the answer in the turn `run` is in. */ native?: true;
      /** A permission's tool call (title, kind, input, locations) and each option's kind
       *  (allow_once, reject_once…): the page draws the chat view's card from them. */
      tool?: { title?: string; kind?: string; rawInput?: unknown; locations?: Array<{ path: string }>; /** Some of it was too long to keep. */ cut?: boolean }; kinds?: string[];
      /** What its option for always would allow from now on (approvals/always-rule.ts). */ rule?: import("./approvals/always-rule.js").Rule }
  | { kind: "answer"; card: string; text?: string; /** Its answer was pressed on the question, not written in the field. */ pressed?: true; choice?: string; /** Closed without an answer: why, as its page says it. */ closed?: string; sentFrom?: SentFrom; cid?: string; steer?: boolean; files?: string[] }
  | { kind: "turn"; run: string; phase: "start" | "end"; outcome?: TurnOutcome; why?: string; woke?: boolean; /** A failed turn its agent refused for want of a login. */ login?: boolean;
      /** What kind of trouble a failed turn met, and when its limit opens again. */ trouble?: import("./agent-trouble.js").Trouble; /** Seen from its agent's hooks while it ran in its terminal: no ACP host saw it. */ terminal?: boolean; /** Begun by someone writing in that terminal, not by a line the CLI typed. */ typedThere?: boolean;
      /** Why it began (start entries, turn-usage.ts TurnCause). */ cause?: string;
      /** What it used (end entries): numbers only, turn-usage.ts TurnUsage. */ usage?: import("./turn-usage.js").TurnUsage }
  /** `post`: the entry it changes, a post or a question's card (its entry id, not its card id). */
  | { kind: "edit"; post: string; text: string }
  /** The user's emoji under a post (app-control/react.ts); the last one counts, and one with no emoji took it back. */
  | { kind: "reaction"; post: string; emoji?: string; cid?: string; sentFrom?: SentFrom }
  | { kind: "resolved"; who: string }
  | { kind: "reopened"; who: string }
  /** The coordinator started a thread (agents spawn): the project chat shows a row for it from the
   *  record, whether or not the coordinator's turn posts anything (Peter, 2026-12-09). */
  /** In the project's record: a thread's question; a later one of the same card takes its place. */
  | ({ kind: "asked" } & AskedInProject)
  | { kind: "started"; task: string; title?: string }
  | { kind: "notice"; notice: string; reason: NoticeReason; text: string; run?: string; since?: string; ended?: boolean; /** resume: when it goes on by itself. */ until?: string; /** resume, ended: it went on by itself. */ resumed?: boolean }
  /** Delete From Here (Peter, 2026-12-11): everything from the entry `from` up to this one is cut,
   *  from the page and from what its agent knows. `how` says how its agent forgot it: its session
   *  went on in a copy cut before the message (fork: `session` the old one, `fork` the copy), or
   *  its next start is a fresh session told the record without it (fresh, with why). `said`
   *  counts what went, for the line the page shows in its place. */
  | { kind: "deleted"; from: string; run?: string; how: CutHow; said: CutCount; session?: string; fork?: string; why?: string; started?: string[]; only?: string[] }
  | { kind: "restored"; deleted: string }
  /** Purge on a cut's line (Peter, 2026-12-11): what the cut took is gone from the record file for
   *  good, and its line from the page; the `deleted` entry stays (it holds no words) so readers and
   *  the stream keep their place. */
  | { kind: "purged"; deleted: string }
);

/** How an agent forgot what was deleted: a copy of its session cut before it, a fresh start, or
 *  none needed (it had not reached the agent, or the agent had no session yet). */
export type CutHow = "fork" | "fresh" | "none";

/** What a cut took: the user's messages (the one deleted first), other agents' messages, posts. */
export interface CutCount { messages: number; relayed: number; posts: number }

/** The user's own message from the project chat that a coordinator's message passes on (agents send
 *  --forward): their words as they wrote them, copied from the coordinator's record by its id, so a
 *  thread's page shows them as theirs, with the whole message the agent got one click away. */
export interface ForwardedMessage { id: string; at: string; text: string; name?: string; files?: string[]; sentFrom?: SentFrom }

/** Why the page says something about a subagent: it has said nothing for long (silent), a
 *  message for it waits because nothing tells whether it is at its prompt (held), its provider
 *  makes it wait (limited), it has not begun on a message for a while (unbegun), its last turn
 *  failed on something that passes and it goes on by itself then (resume), or a background command
 *  of its was stopped with it (stopped: something that happened, written ended, a quiet line). */
export type NoticeReason = "silent" | "held" | "limited" | "unbegun" | "resume" | "stopped";

export type RecordEntryInput = RecordEntry extends infer E ? E extends RecordEntry ? Omit<E, "id" | "at"> & { at?: string } : never : never;

/** Why a subagent started: the user sees it on the subagents page. */
export type RunStart = "fresh" | "continued" | "replaced";

export interface RunLine {
  id: string;
  agent: string;
  session?: string;
  start: RunStart;
  why?: string;
  startedAt: string;
  endedAt?: string;
  /** The tmux window in the agents' home while it runs: Open Terminal links it beside the user. */
  window?: string;
  /** Its pane in the agents' home, for Open Terminal. */
  pane?: string;
  /** Its agent's address (@agents_uuid): what is sent to a coordinator's gone subagent finds the
   *  one that runs now by it. */
  uuid?: string;
  /** The tmux server its window is on, by pid: while that runs, a tmux that does not answer is busy. */
  server?: number;
  /** The ACP view host build it runs on, for Restart on an older one. */
  host?: string;
  /** Another agent was chosen while it was in a turn: it ends once the turn does (followSettings). */
  switchAfterTurn?: boolean;
  /** It ended by itself before it began any turn, within START_FAILED_MS (its command not found, its
   *  agent refusing its options): what waits for it starts no other run of the same agent until the
   *  user writes or chooses another (subagentFor), so a start that cannot work is said once, not
   *  tried every tick. */
  startFailed?: boolean;
  /** Closed by its coordinator while it was in a turn (`agents close`): it rests once the turn ends,
   *  with this why, so the turn's last words reach its page. */
  restAfterTurn?: string;
  /** Ended on purpose (its coordinator closed or replaced it, the user started it afresh or resolved
   *  its thread), not because it rested or went: its failed turn does not go on by itself (resume.ts). */
  closed?: boolean;
  /** Delete From Here could not cut its session: its next start is a fresh session, told the
   *  record without what was deleted (an agent that cannot fork, such as Copilot). */
  freshNext?: boolean;
  /** The user's other computer it runs on, by its name (runner-threads.ts); none for this one. */
  on?: string;
  /** Whether its session offered `compact` among its commands, once it said which it has: an
   *  agent that offers none (Copilot before 1.0.39) is never asked to compact (Compact when
   *  resting), since it takes "/compact" as a message for its model. */
  compacts?: boolean;
}

export interface StepList { steps: string[]; done: number; at: string }

export type RecordState = "needs-you" | "working" | "failed" | "idle" | "resolved";

type Deleted = Extract<RecordEntry, { kind: "deleted" }>;

/** A cut (Delete From Here): its `deleted` entry, and the index of its first entry and its own. */
export interface Cut { entry: Deleted; from: number; at: number }

/** Each post's reaction as it last stands. */
export function reactionsOf(entries: RecordEntry[]): Map<string, Extract<RecordEntry, { kind: "reaction" }>> {
  return new Map(entries.flatMap((entry) => (entry.kind === "reaction" ? [[entry.post, entry] as const] : [])));
}

const deletedBy = (entries: RecordEntry[], kind: "restored" | "purged") => new Set(entries.flatMap((entry) => (entry.kind === kind ? [entry.deleted] : [])));

/** Every cut no `restored` took back. `paged`: a page holds only the newest entries of a long record,
 *  so a cut whose first entry it does not have began on an earlier page, and takes all before it;
 *  but not one that was purged, whose entries are gone from the record. */
function cuts(entries: RecordEntry[], paged: boolean): Cut[] {
  const restored = deletedBy(entries, "restored");
  const purged = deletedBy(entries, "purged");
  const index = new Map(entries.map((entry, at) => [entry.id, at]));
  return entries.flatMap((entry, at) => {
    if (entry.kind !== "deleted" || restored.has(entry.id)) return [];
    const from = index.get(entry.from) ?? (paged && !purged.has(entry.id) ? 0 : undefined);
    return from === undefined || from >= at ? [] : [{ entry, from, at }];
  });
}

/** The cuts that stand: a purged one no longer does, what it took is gone. */
export function standingCuts(entries: RecordEntry[], paged = false): Cut[] {
  const purged = deletedBy(entries, "purged");
  return cuts(entries, paged).filter((cut) => !purged.has(cut.entry.id));
}

/** The entries a cut takes, by index: from its first up to its own `deleted`, but the end of a
 *  turn that began before it (the delete stopped that turn; else it would work on for ever in what
 *  readers make of the record), and only the lines taken out of the queue for such a cut. */
export function cutIndexes(entries: RecordEntry[], cut: Cut): number[] {
  const open = new Set<string>();
  for (const entry of entries.slice(0, cut.from)) {
    if (entry.kind === "turn") entry.phase === "start" ? open.add(entry.run) : open.delete(entry.run);
  }
  const only = cut.entry.only ? new Set(cut.entry.only) : undefined;
  const gone: number[] = [];
  for (let index = cut.from; index < cut.at; index++) {
    const entry = entries[index];
    if (only) { if (only.has(entry.id)) gone.push(index); continue; }
    if (entry.kind === "turn" && entry.phase === "end" && open.has(entry.run)) { open.delete(entry.run); continue; }
    gone.push(index);
  }
  return gone;
}

/** The record as its agent and its readers know it now: what Delete From Here cut is left out
 *  (the `deleted` entry stays, the page draws its line from it); a cut taken back or purged leaves
 *  nothing, not even its line. A page may still hold what a purged cut took: that stays left out. */
export function liveEntries(entries: RecordEntry[], paged = false): RecordEntry[] {
  const over = new Set([...deletedBy(entries, "restored"), ...deletedBy(entries, "purged")]);
  const gone = new Set(cuts(entries, paged).flatMap((cut) => cutIndexes(entries, cut)));
  return entries.filter((entry, index) => !gone.has(index) && entry.kind !== "restored" && entry.kind !== "purged" && !(entry.kind === "deleted" && over.has(entry.id)));
}

/** The cut Undo can still take back: the latest that stands, while no turn has begun and no
 *  message come since (after that its agent has gone on from the cut). Not lines taken out of the queue. */
export function undoableCut(entries: RecordEntry[], paged = false): Deleted | undefined {
  const last = standingCuts(entries, paged).at(-1);
  // A line taken out of the queue has left it: nothing to take back.
  if (!last || last.entry.only) return undefined;
  const after = entries.slice(last.at + 1);
  if (after.some((entry) => entry.kind === "message" || entry.kind === "answer" || (entry.kind === "turn" && entry.phase === "start") || entry.kind === "deleted")) return undefined;
  return last.entry;
}

/** The card that waits on the user, if any: the latest card no answer took, with its edited text
 *  (a copy then: find its place in the record by its id). */
export function openCard(entries: RecordEntry[]): (Extract<RecordEntry, { kind: "card" }> & { edited?: string }) | undefined {
  const answered = new Set(entries.flatMap((entry) => (entry.kind === "answer" ? [entry.card] : [])));
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.kind !== "card" || answered.has(entry.card)) continue;
    let edit: Extract<RecordEntry, { kind: "edit" }> | undefined;
    for (const other of entries.slice(index)) if (other.kind === "edit" && other.post === entry.id) edit = other;
    return edit ? { ...entry, text: edit.text, edited: edit.at } : entry;
  }
  return undefined;
}

/** The notice that stands now: the latest one opened and not ended, and none from before the last
 *  turn began or about a run that has ended (`runs`): it was about its run as it was then, whether
 *  or not its end was written (Peter, 2026-12-07: a notice of a window that was closed stayed under
 *  the conversation that went on after it). */
export function openNotice(entries: RecordEntry[], runs: readonly WorkRun[] = []): Extract<RecordEntry, { kind: "notice" }> | undefined {
  const ended = new Set(entries.flatMap((entry) => (entry.kind === "notice" && entry.ended ? [entry.notice] : [])));
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.kind === "turn" && entry.phase === "start") return undefined;
    if (entry.kind === "notice" && !entry.ended && !ended.has(entry.notice) && !runs.find((run) => run.id === entry.run)?.endedAt) return entry;
  }
  return undefined;
}
