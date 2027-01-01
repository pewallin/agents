// The record contract (E0 of the shared project server, phase 0 of the iOS catch-up): how any
// client reads a project's records and acts on them, whatever carries it. One set of messages,
// JSON objects, over every transport:
//
//   ssh stdio   `agents project watch --program <dir>`: lines out on stdout, requests in on stdin
//   loopback    `agents project host --program <dir>` (and `watch --serve`): the page bundle,
//               POST /api/record for requests, GET /api/record/events for the lines (SSE)
//   network     `agents hub serve` (src/hub): the same, for several projects, each under /p/<project>/,
//               for clients that each hold a key
//
// What a host sends: a `hello` first, then the record lines `agents project watch` has always
// streamed (state, entry, steps, runs, meta, settings, report, now, usage, seen, removed, window,
// earlier, host; to a client that follows one record also `ready`), and a `reply` for each request that carries an `id`. What a client sends:
//
//   {id?, op: "page", record}                  the page of a record, put together (record-page.ts reads it)
//   {id?, op: "threads"}                        the project's Threads rows
//   {id?, op: "read", record, before?|after?, limit?}   entries from a cursor (an entry id)
//   {id?, op: "earlier", record}                the page of a long record takes its next older page
//   {id?, op: "projects"}                       a hub's projects (asked of the hub, not of one of them)
//   {id?, op: "action", action, record, act?, …}  what the user does on a page (RECORD_ACTIONS)
//
// Rules that keep old clients working: a message type, an op, an action or a field is only ever
// added; a new meaning gets a new name. RECORD_CONTRACT goes up when something is added, and a
// client reads `hello.contract` to know what it may ask. contracts/record-host.schema.json and
// contracts/record-request.schema.json hold the shapes; src/contracts.test.ts holds this code to them.
//
// Nothing here can do more than the CLI already lets its caller do: an action runs the same
// `agents project …` command the app runs, and the user's own acts still need the app's act
// (AGENTS_USER_ACT, requireUserAct): a host never vouches for the user by itself. A client with no
// app on this computer (the phone) starts the host with --vouch and answers for its acts itself
// (vouch.ts).

/** The contract's version: 1 was the first; 2 has the open-agent action; 3 tells a
 *  resolved thread in short until its page is asked for, with when it was resolved; 4 lets a client
 *  follow one record from the last entry it has (streams.ts), and a hub list its projects; 6 tells what a
 *  record's agent asked, told and answered another thread or project (`sent`), and its setting
 *  (otherProjects); 7 takes where the user wrote a send (sentFrom); 8 a yes with the computer's password
 *  (password, ask); 9 says of a thread that runs on another of the user's computers which one, and whether
 *  it is connected (5 was that, on its branch alone); 10 lists what the project's agents may always do
 *  (settings' allowed) and takes one back (forget); 11 tells how far the user has read a record, and
 *  takes it (seen), and the user's emoji under a post (react). */
export const RECORD_CONTRACT = 11;

/** What a client may ask. */
export const RECORD_OPS = ["page", "threads", "read", "earlier", "action"] as const;
/** What it may ask a hub itself, which has several projects (src/hub/server.ts). */
export const HUB_OPS = ["projects"] as const;
export type RecordOp = (typeof RECORD_OPS)[number] | (typeof HUB_OPS)[number];

/** What the user does on a page, as the page names it (the app's RecordPages has the same). Opening
 *  other pages, agents and terminals is the app's own (an extra); for an agent the host answers where
 *  it runs, and starts it again in its session when it had ended (`open-agent`). */
export const RECORD_ACTIONS = ["send", "settings", "stop", "compact", "fresh", "delete", "undelete", "purge", "resolve", "reopen", "open-agent", "seen", "react"] as const;
export type RecordAction = (typeof RECORD_ACTIONS)[number];

/** The record lines a host streams (record-watch.ts), each with `record`. */
export const RECORD_LINES = ["state", "entry", "steps", "runs", "meta", "settings", "report", "now", "usage", "seen", "removed", "window", "earlier", "host", "ready"] as const;

export interface RecordRequest {
  id?: string;
  op: RecordOp;
  /** "coordinator" or a thread's task. */
  record?: string;
  before?: string;
  after?: string;
  limit?: number;
  action?: RecordAction;
  /** The app's act for the user's own action, passed on to the command (AGENTS_USER_ACT). */
  act?: string;
  [key: string]: unknown;
}

export interface RecordReply {
  type: "reply";
  record: "";
  id?: string;
  ok: boolean;
  error?: { code: string; message: string };
  [key: string]: unknown;
}

export function hello(program: string, project: string): Record<string, unknown> {
  return { type: "hello", record: "", contract: RECORD_CONTRACT, program, project, ops: [...RECORD_OPS], actions: [...RECORD_ACTIONS] };
}

/** A record's name as a request may give it: the coordinator, or a task that stays in tasks/. */
export function recordName(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return "coordinator";
  if (typeof value !== "string") return undefined;
  if (value === "coordinator") return value;
  return /^[^/\\.][^/\\]*$/.test(value) && !value.includes("..") ? value : undefined;
}

/** A request read from a line or a body; undefined when it is none of the contract's. */
export function parseRequest(value: unknown): RecordRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const request = value as Record<string, unknown>;
  if (typeof request.op !== "string" || !([...RECORD_OPS, ...HUB_OPS] as string[]).includes(request.op)) return undefined;
  if (request.id !== undefined && typeof request.id !== "string") return undefined;
  return request as RecordRequest;
}

export function failed(request: { id?: string } | undefined, code: string, message: string): RecordReply {
  return { type: "reply", record: "", ...(request?.id ? { id: request.id } : {}), ok: false, error: { code, message } };
}

export function answered(request: { id?: string }, value: Record<string, unknown>): RecordReply {
  return { type: "reply", record: "", ...(request.id ? { id: request.id } : {}), ok: true, ...value };
}
