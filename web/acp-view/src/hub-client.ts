// The pages of a hub (`agents hub serve`, src/hub, docs/hub.md): the record pages in a browser on
// another device than the project's computer, over a network that comes and goes. A page keeps the
// record itself (PageStore, the host's own way of putting the lines together) and follows it from
// the last entry it has, so a lost connection costs only what came meanwhile; what the user does is
// a request of its own, and a message sent again under the same id is never taken twice.
//
// A link's hash (never sent to a server by the browser) carries an invitation, good once: the user
// presses Connect and the page changes it for a key of this browser's own, kept here and sent in each
// request's header, never in an address.
import { PageStore } from "../../../src/record-host/page-store";
import type { RecordPageData } from "./record-page";
import type { ThreadsList } from "./threads-list";
import { forgetKeptPages, keepPage, keptPage } from "./kept-pages";
import { deviceName } from "./hub-device";
import { create } from "zustand";

export type Line = Record<string, unknown> & { type?: unknown; record?: unknown };

const KEY = "agents-hub-key";

/** A hub's address for a project's pages: "/p/<project>"; "" on its list of projects; undefined
 *  for a page no hub serves. */
export function hubBase(at: { pathname: string; search: string } | undefined = typeof location === "undefined" ? undefined : location): string | undefined {
  if (!at) return undefined;
  const named = at.pathname.match(/^\/p\/[^/]+/);
  if (named) return named[0];
  return new URLSearchParams(at.search).get("page") === "projects" ? "" : undefined;
}

/** Whether a hub serves this document, whichever of its pages it shows (hub-place.ts). */
export const isHub = hubBase() !== undefined;

/** This browser's key to the hub. */
export function hubKey(): string | null {
  try { return localStorage.getItem(KEY); } catch { return null; }
}

/** The invitation of the link this page was opened by. */
export function hubInvitation(hash = location.hash): string | undefined {
  return new URLSearchParams(hash.slice(1)).get("pair") || undefined;
}

/** The invitation in what the user pasted: a whole link of this hub's, or what follows its "#pair=".
 *  A link of another hub's is no use here, and its invitation is not sent to this one. */
export function pastedInvitation(text: string, host: string): { invitation: string } | { wrong: string } {
  const pasted = text.trim();
  if (/^https?:\/\//i.test(pasted)) {
    try {
      const url = new URL(pasted);
      if (url.host !== host) return { wrong: `This link is for ${url.host}, and this is ${host}.` };
      const invitation = hubInvitation(url.hash);
      if (invitation) return { invitation };
    } catch { /* no address */ }
    return { wrong: "This is not a link to connect a device with." };
  }
  const invitation = pasted.replace(/^#?pair=/, "");
  return /^[\w-]+\.[\w-]+$/.test(invitation) ? { invitation } : { wrong: "This is not a link to connect a device with." };
}

/** Takes the invitation out of the address: it is used, or this browser is connected already. */
export function forgetInvitation(): void {
  history.replaceState(history.state, "", `${location.pathname}${location.search}`);
}

/** Changes the invitation for a key of this browser's own; else why not, and whether to try again. */
export async function connectHub(invitation: string, fetcher: typeof fetch = fetch): Promise<{ text: string; again: boolean } | undefined> {
  let answer: { key?: unknown; message?: unknown };
  try {
    const response = await fetcher("/api/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ invitation, device: deviceName() }) });
    answer = await response.json() as typeof answer;
  } catch { return { text: `${hubName(location.hostname)} does not answer.`, again: true }; }
  if (typeof answer.key !== "string") return { text: `${typeof answer.message === "string" ? answer.message : "The link does not work."} Make a new one on that computer.`, again: false };
  try { localStorage.setItem(KEY, answer.key); } catch { return { text: "This browser keeps nothing for a page (private browsing?), so it cannot be connected.", again: false }; }
  return undefined;
}

/** What this browser kept of the hub's pages goes with its key. */
function forgetPages(): void {
  opened.clear();
  void forgetKeptPages();
}

// A new link opened over a page of the hub's changes only the hash: the page starts over with it.
if (isHub && typeof window !== "undefined") {
  window.addEventListener("hashchange", () => { if (hubInvitation()) location.reload(); });
}

/** Lines out of a stream of server-sent events, whatever pieces they come in. */
export function eventLines(take: (line: Line) => void): (text: string) => void {
  let rest = "";
  return (text) => {
    const events = (rest + text).split("\n\n");
    rest = events.pop() ?? "";
    for (const event of events) {
      if (!event.startsWith("data: ")) continue;
      try { take(JSON.parse(event.slice(6)) as Line); } catch { /* not a line of the contract */ }
    }
  };
}

/** How long a page is without its host before it says so (docs/design-system/ios.md, Connections). */
export const SAY_AWAY_MS = 2500;
/** The host says something at least every 15 s: silent this long, the connection is gone. */
const SILENT_MS = 40_000;
const LOOK_AGAIN_MS = 20_000;
const CONNECT_MS = 10_000;
/** How often a project or thread the host does not have is asked for again. */
const GONE_MS = 10_000;

/** How long to wait before the next try: soon at first, never more than ten seconds. */
export function retryDelay(tries: number, random = Math.random()): number {
  return Math.min(10_000, 400 * 2 ** Math.min(tries, 6)) * (0.75 + random / 2);
}

export type Connection = "on" | "away" | "refused" | "gone";

export interface FollowOptions {
  /** Where the lines are, asked anew for each connection (it carries where the page is). */
  address: () => string;
  key: () => string | null;
  take: (line: Line) => void;
  /** on: the host answers. away: it has not for SAY_AWAY_MS. refused: the key is no longer good.
   *  gone: it has no such project or thread (`why`), which is asked for again now and then. */
  state: (state: Connection, why?: string) => void;
  fetcher?: typeof fetch;
}

/** Follows a host's lines until told to stop, connecting again whenever the connection goes. */
export function followHub(options: FollowOptions): { again: () => void; stop: () => void } {
  const fetcher = options.fetcher ?? fetch;
  let stopped = false;
  /** When the host last said something, or was asked to: a connection just asked for is alive. */
  let heardAt = 0;
  let current: AbortController | undefined;
  let wake: (() => void) | undefined;
  let away: ReturnType<typeof setTimeout> | undefined;
  const lost = () => { away ??= setTimeout(() => options.state("away"), SAY_AWAY_MS); };
  const back = () => { clearTimeout(away); away = undefined; options.state("on"); };
  const run = async () => {
    for (let tries = 0; !stopped;) {
      const connection = current = new AbortController();
      let watchdog = setTimeout(() => connection.abort(), CONNECT_MS);
      heardAt = Date.now();
      try {
        const response = await fetcher(options.address(), { headers: { Authorization: `Bearer ${options.key() ?? ""}` }, signal: connection.signal, cache: "no-store" });
        if (stopped) return;
        if (response.status === 401) { clearTimeout(away); forgetPages(); options.state("refused"); clearTimeout(watchdog); return; }
        if (response.status === 404) {
          const answer = await response.json() as { error?: { message?: unknown } };
          if (stopped) return;
          clearTimeout(watchdog);
          clearTimeout(away);
          away = undefined;
          options.state("gone", typeof answer.error?.message === "string" ? answer.error.message : undefined);
          await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, GONE_MS); });
          continue;
        }
        if (!response.ok || !response.body) throw new Error(String(response.status));
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const lines = eventLines(options.take);
        for (;;) {
          const { done, value } = await reader.read();
          // A page that was left takes nothing more.
          if (stopped) return;
          if (done) break;
          heardAt = Date.now();
          clearTimeout(watchdog);
          watchdog = setTimeout(() => connection.abort(), SILENT_MS);
          tries = 0;
          back();
          lines(decoder.decode(value, { stream: true }));
        }
      } catch { /* no answer, or the connection went: tried again below */ }
      clearTimeout(watchdog);
      if (stopped) return;
      lost();
      await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, retryDelay(tries)); });
      tries += 1;
    }
  };
  // Back in sight or on a network: try at once, and drop a connection that only looks alive.
  const look = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (Date.now() - heardAt > LOOK_AGAIN_MS) current?.abort();
    wake?.();
  };
  const again = () => { current?.abort(); wake?.(); };
  if (typeof window !== "undefined") {
    document.addEventListener("visibilitychange", look);
    window.addEventListener("online", again);
    window.addEventListener("pageshow", look);
  }
  lost();
  void run();
  return {
    again,
    stop: () => {
      stopped = true;
      clearTimeout(away);
      if (typeof window !== "undefined") {
        document.removeEventListener("visibilitychange", look);
        window.removeEventListener("online", again);
        window.removeEventListener("pageshow", look);
      }
      current?.abort();
      wake?.();
    },
  };
}

/** A record as a page of a hub's keeps it: put together from the lines, and where it is in them. */
export class FollowedRecord {
  private store: PageStore;
  /** What a new connection tells, until it has told all the host held (`ready`). */
  private coming: PageStore | undefined;
  private project = "";
  ready = false;

  constructor(readonly program: string, readonly record: string) {
    this.store = new PageStore(program, "page");
  }

  /** The last entry it has: what a new connection goes on after. */
  get last(): string | undefined {
    const id = this.store.records.get(this.record)?.entries.at(-1)?.id;
    return typeof id === "string" ? id : undefined;
  }

  /** Its oldest entry, when the record has older ones. */
  get before(): string | undefined {
    const own = this.store.records.get(this.record);
    const id = own?.more ? own.entries[0]?.id : undefined;
    return typeof id === "string" ? id : undefined;
  }

  /** Takes a line; "draw" when the page has changed, "over" when it must start over (the user purged
   *  some of it: what this page still holds of that goes). */
  take(line: Line): "draw" | "over" | undefined {
    if (line.type === "hello") {
      if (typeof line.project === "string") this.project = line.project;
      this.coming = new PageStore(this.program, "page");
      const own = this.store.records.get(this.record);
      // Its entries stand; everything else is told anew, and what is no longer told is gone.
      if (line.resumed === true && own) this.coming.records.set(this.record, { entries: [...own.entries], ids: new Set(own.ids), more: own.more, runs: [], state: own.state });
      return undefined;
    }
    if (line.type === "ready") {
      if (this.coming) this.store = this.coming;
      this.coming = undefined;
      this.ready = true;
      return "draw";
    }
    (this.coming ?? this.store).take(line);
    if (line.type === "entry" && line.record === this.record && (line.entry as { kind?: unknown } | undefined)?.kind === "purged") {
      this.store = new PageStore(this.program, "page");
      this.coming = undefined;
      return "over";
    }
    return this.coming ? undefined : "draw";
  }

  /** Older entries, read from the cursor `before`. */
  earlier(before: string, entries: unknown, more: unknown): void {
    if (this.before === before && Array.isArray(entries)) this.store.take({ type: "earlier", record: this.record, before, entries, more: more === true });
  }

  page(): Record<string, unknown> {
    const host = this.store.host;
    const page = this.store.page(this.record, this.project);
    return host ? { ...page, host } : page;
  }

  /** What it holds, as lines, to open from at once the next time. */
  kept(): Line[] {
    return [{ type: "hello", record: "", project: this.project }, ...this.store.snapshot(), { type: "ready", record: this.record }];
  }
}

/** Records this document has had open, the last one last: gone back to, one is drawn at once. */
const opened = new Map<string, { followed: FollowedRecord; since: string }>();
/** How many of them stay in memory. */
const MOST_OPENED = 30;
/** A page that changes is kept this long after, not at every line. */
const KEEP_MS = 2000;

/** Why there is nothing to show yet, or no longer. */
export const useHubState = create<{ state: Connection | "opening"; why?: string }>(() => ({ state: "opening" }));

/** The hub as its pages name it: its computer's own name on the tailnet. */
export function hubName(hostname: string): string {
  return /^[\d.:[\]]+$|^localhost$/.test(hostname) ? "The hub" : hostname.split(".")[0];
}

type Request = (body: Record<string, unknown>) => Promise<Record<string, unknown> & { ok: boolean }>;
/** One of a page's readings of the hub; after `stop` it draws and says nothing more. */
export interface HubReading { stop: () => void; again: () => void }

/** Opens a record's page and keeps it at what its host has: `draw` is given it each time, first as
 *  this browser last had it: at once when the document did, else from what the browser keeps. */
export function openHubRecord(base: string, record: string, { draw: show, request, state: tell }: { draw: (page: RecordPageData) => void; request: Request; state: (state: Connection, why?: string) => void }): HubReading & { earlier: () => void } {
  const name = `${base}:${record}`;
  const before = opened.get(name);
  const own = before ?? { followed: new FollowedRecord(decodeURIComponent(base.replace(/^\/p\//, "")), record), since: new Date().toISOString() };
  const { followed } = own;
  opened.delete(name);
  opened.set(name, own);
  for (const [oldest] of opened) { if (opened.size <= MOST_OPENED) break; opened.delete(oldest); }
  let away = false;
  let stopped = false;
  let drawing: ReturnType<typeof setTimeout> | undefined;
  const draw = () => {
    clearTimeout(drawing);
    drawing = undefined;
    if (stopped || !followed.ready) return;
    const page = followed.page() as unknown as RecordPageData;
    show(away ? { ...page, stale: { host: hubName(location.hostname), since: own.since } } : page);
  };
  /** Whether there is something here the browser has not kept yet, and when it will be. */
  let keeping: ReturnType<typeof setTimeout> | undefined;
  const keep = () => {
    if (!keeping) return;
    clearTimeout(keeping);
    keeping = undefined;
    if (followed.ready && useHubState.getState().state !== "refused") void keepPage(name, { at: own.since, lines: followed.kept() });
  };
  draw();
  const start = () => followHub({
    address: () => {
      const query = new URLSearchParams({ record });
      if (followed.last) query.set("after", followed.last);
      return `${base}/api/record/events?${query.toString()}`;
    },
    key: hubKey,
    take: (line) => {
      own.since = new Date().toISOString();
      const what = followed.take(line);
      if (what === "over") { clearTimeout(keeping); keeping = undefined; void keepPage(name, undefined); following?.again(); return; }
      if (line.type !== "hello") keeping ??= setTimeout(keep, KEEP_MS);
      // A burst of lines is one drawing.
      if (what === "draw") { if (line.type === "ready") draw(); else drawing ??= setTimeout(draw, 40); }
    },
    state: (state, why) => {
      tell(state, why);
      if (away !== (state !== "on")) { away = state !== "on"; draw(); }
    },
  });
  let following: HubReading | undefined;
  if (before) following = start();
  else void keptPage<{ at: string; lines: Line[] }>(name).then((kept) => {
    if (stopped) return;
    if (kept && Array.isArray(kept.lines)) { for (const line of kept.lines) followed.take(line); own.since = kept.at; draw(); }
    following = start();
  });
  const hidden = () => { if (document.visibilityState === "hidden") keep(); };
  window.addEventListener("pagehide", keep);
  document.addEventListener("visibilitychange", hidden);
  let asking = false;
  return {
    again: () => following?.again(),
    stop: () => {
      keep();
      stopped = true;
      clearTimeout(drawing);
      following?.stop();
      window.removeEventListener("pagehide", keep);
      document.removeEventListener("visibilitychange", hidden);
    },
    earlier: () => {
      const cursor = followed.before;
      if (!cursor || asking) return;
      asking = true;
      void request({ op: "read", record, before: cursor }).then((reply) => {
        if (reply.ok) { followed.earlier(cursor, reply.entries, reply.more); draw(); }
      }, () => { /* no answer: asked again at the next scroll */ }).finally(() => { asking = false; });
    },
  };
}

/** The Threads rows of a project, as the host puts them together, read again as they change. */
export function openHubThreads(base: string, { draw, request, state }: { draw: (list: ThreadsList) => void; request: Request; state: (state: Connection, why?: string) => void }): HubReading {
  let pending: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const read = () => {
    pending ??= setTimeout(() => {
      pending = undefined;
      void request({ op: "threads" }).then((reply) => { if (reply.ok && !stopped) draw(reply.threads as ThreadsList); }, () => { /* the next connection reads it */ });
    }, 60);
  };
  let told = false;
  const following = followHub({
    address: () => { told = false; return `${base}/api/record/events?rows=1`; },
    key: hubKey,
    take: (line) => { if (line.type === "ready") told = true; if (told) read(); },
    state,
  });
  return { again: following.again, stop: () => { stopped = true; clearTimeout(pending); following.stop(); } };
}

export interface HubProjectRow { program: string; name: string; color?: string; icon?: { letter?: string; nerd?: string }; state: "needs-you" | "working" | "idle"; needsYou: number }
/** The projects, and whether this device is to make its passkey (`approves`, passkey.ts). */
export const useHubProjects = create<{ projects: HubProjectRow[] | null; approves?: "set-up" | "ready" }>(() => ({ projects: null }));

/** The hub's own page: its projects. */
export function openHubProjects(state: (state: Connection, why?: string) => void): HubReading {
  return followHub({
    address: () => "/api/record/events",
    key: hubKey,
    take: (line) => { if (line.type === "projects") useHubProjects.setState({ projects: line.projects as HubProjectRow[], approves: line.approves as "set-up" | "ready" | undefined }); },
    state,
  });
}
