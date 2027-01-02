// A record page with no app around it (record contract, src/record-host): opened from the record
// host itself (`agents project host`, /?page=record&program=…&task=…#token=…), it reads its record
// and the project's threads from the host, follows the host's lines, and sends what the user does
// to the host, which runs the same commands the app would. In the app nothing here runs: the app
// hands the page its record and takes its actions, as before.
//
// What only an app can do (open an agent, a terminal or a pane beside; a transcript) is an extra:
// without one those controls do nothing, and the page says so instead of failing quietly. The
// user's own acts still need an app's act (src/app-control/user-act.ts): a page alone reads, and its
// sends are refused with the CLI's words. The iPhone app shows these pages through its ssh tunnel
// (HOSTED_APP in bridge.ts): it gives the acts, and goes to the other pages its own way. A hub
// (src/hub) serves them to a browser on another device: its key is the user's, so the hub answers for
// the acts, and the page keeps the record itself (hub-client.ts).
import { APP_HANDLERS, HOSTED_APP, PAGE_ENTRIES, appHandler } from "./bridge";
import { usePendingSends, useRecordPage, type RecordPageData } from "./record-page";
import { agentMarkID, agentMarkName } from "./agent-marks";
import { useThreadsList, type ThreadsList } from "./threads-list";
import { threadNamed, useCoordination } from "./coordination";
import { keyboardTold } from "./keyboard-wait";
import { hubBase, hubKey, isHub } from "./hub-client";
import { goPlace, useHubPlace } from "./hub-place";
import { earlierOnHub, heldRecord, noticeOn, startHub } from "./hub-router";

const TOKEN_KEY = "record-host-token";

function pageKind(): string | null {
  return typeof location === "undefined" ? null : new URLSearchParams(location.search).get("page");
}

/** The token of a host that started again under the page. */
let renewed: string | null = null;

export function renewToken(token: string): void {
  renewed = token;
  try { sessionStorage.setItem(TOKEN_KEY, token); } catch { /* the page keeps it */ }
}

/** The host's token: in the address's hash (never sent to a server), kept for the tab's reloads. */
export function hostToken(): string | null {
  if (typeof location === "undefined") return null;
  if (isHub) return hubKey();
  if (renewed) return renewed;
  const given = new URLSearchParams(location.hash.slice(1)).get("token");
  try {
    if (given) sessionStorage.setItem(TOKEN_KEY, given);
    return given ?? sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return given;
  }
}

/** Whether this page is served by a record host with no app around it. */
export function isHosted(): boolean {
  if (typeof location === "undefined" || typeof window === "undefined") return false;
  if (!/^https?:$/.test(location.protocol) || appHandler(APP_HANDLERS.record)) return false;
  if (isHub) return true;
  return ["record", "subagents", "threads"].includes(pageKind() ?? "") && hostToken() !== null;
}

/** The app a hosted page is in (the iPhone's), when there is one: it answers what it is asked. */
export function hostedApp(): { postMessage: (body: unknown) => Promise<unknown> } | undefined {
  return appHandler(HOSTED_APP.handler as never) as { postMessage: (body: unknown) => Promise<unknown> } | undefined;
}

/** Asks the app for something a page cannot do itself; undefined with no app, or when it failed. */
export async function askApp(body: Record<string, unknown>): Promise<unknown> {
  try { return await hostedApp()?.postMessage(body); } catch { return undefined; }
}

/** Opens a web page a chip names, from a page with no Mac app around it. */
export function openHostedLink(url: string): void {
  if (/^https?:/i.test(url)) window.open(url, "_blank");
}

export interface HostReply { ok: boolean; error?: { code: string; message: string }; [key: string]: unknown }

/** One request of the contract, answered by the host: a hub's for the project the page is in. */
export async function hostRequest(body: Record<string, unknown>, fetcher: typeof fetch = fetch, base = isHub ? hubBase() ?? "" : ""): Promise<HostReply> {
  const response = await fetcher(`${base}/api/record`, {
    method: "POST",
    headers: { Authorization: `Bearer ${hostToken() ?? ""}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status === 401) return { ok: false, error: { code: "token", message: isHub ? "This browser's key was taken back: it needs a new link." : "The page's token is no longer the host's: open it again." } };
  return await response.json() as HostReply;
}

/** The record a hosted page shows: its task, else the coordinator's. */
function ownRecord(): string {
  return new URLSearchParams(location.search).get("task") || "coordinator";
}

/** What the app says when it could not do an action (RecordPages), said the same way here. */
const NOT_DONE: Record<string, string> = {
  send: "Not sent", settings: "Not saved", stop: "Not stopped", switch: "Not switched", compact: "Not compacted",
  fresh: "Not started afresh", delete: "Not deleted", undelete: "Not undone", purge: "Not purged",
  resolve: "Not resolved", reopen: "Not reopened",
  // Nothing the user pressed: one that did not get there says nothing.
  seen: "", react: "Reaction not sent",
};

/** `from`: the record of a hub's whose page asked, which may not be the one shown by now. */
function notice(text: string, cid?: unknown, from?: string): void {
  if (isHub) { noticeOn(from, text, cid); return; }
  const entry = (window as unknown as Record<string, unknown>)[PAGE_ENTRIES.recordNotice];
  if (typeof entry === "function") (entry as (text: string, cid?: unknown) => void)(text, cid);
}

/** Goes to another page of the same project on the same host. */
function go(page: "record" | "threads" | "subagents", task?: string): void {
  if (isHub) { goPlace({ base: useHubPlace.getState().place.base, page, ...(task ? { task } : {}) }); return; }
  const params = new URLSearchParams(location.search);
  params.set("page", page);
  if (task) params.set("task", task); else params.delete("task");
  params.delete("run");
  location.assign(`${location.pathname}?${params.toString()}${location.hash}`);
}

/** A thread's title as this page has it: the app's bar says it from the page's first frame, where
 *  "Thread" else stood until the new page had told it (2026-12-31). */
function titleOf(task: string | undefined): string | undefined {
  if (!task) return undefined;
  return useThreadsList.getState().list?.threads.find((thread) => thread.task === task)?.title ?? threadNamed(useCoordination.getState(), task)?.title;
}

/** The agent of a thread's row: its mark is in the app's bar from the page's first frame too. */
function agentOf(task: string | undefined): { mark: string; name: string; run?: string } | undefined {
  const row = task ? useThreadsList.getState().list?.threads.find((thread) => thread.task === task) : undefined;
  const mark = agentMarkID(row?.agent);
  return row?.agent && mark ? { mark, name: agentMarkName(row.agent), ...(row.run ? { run: row.run } : {}) } : undefined;
}

/** Goes to another page: the app's own way when it is in one, else in this page's place. */
function goTo(page: "record" | "threads" | "subagents", task?: string): void {
  if (!hostedApp()) { go(page, task); return; }
  const title = titleOf(task);
  void askApp({ ask: "open", action: page, ...(task ? { task } : {}), ...(title ? { title } : {}), ...(page === "record" ? agentOf(task) : {}) }).then((took) => { if (took !== true) go(page, task); });
}

/** What the user does on a hosted page: the host runs it, or the page goes to another page. */
export function hostedAct(body: Record<string, unknown>, request = hostRequest): void {
  const action = typeof body.action === "string" ? body.action : "";
  const record = typeof body.task === "string" && body.task ? body.task : ownRecord();
  if (action === "earlier" && isHub) { earlierOnHub(); return; }
  if (action === "earlier") { void request({ op: "earlier", record }).then(refresh, () => {}); return; }
  if (action === "record") { goTo("record", record === "coordinator" ? undefined : record); return; }
  if (action === "subagents") { goTo("subagents", record === "coordinator" ? undefined : record); return; }
  // A hub's browser has no place for the agent itself: its page says who ran and when.
  if (action === "open-agent" && isHub && pageKind() !== "subagents") { goTo("subagents", record === "coordinator" ? undefined : record); return; }
  if (action === "open-agent" && hostedApp()) { openAgent({ ...body, record }, request); return; }
  if (!(action in NOT_DONE)) {
    void askApp({ ...body, ask: "open", record }).then((took) => {
      if (took !== true) notice("This needs Agents Next: open the page there to see the agent itself.");
    });
    return;
  }
  const asked = { ...body, op: "action", action, record };
  if (action === "send" && !isHub && usePendingSends.getState().sends.some((send) => send.id === body.cid)) { sendWritten(asked, request); return; }
  const from = isHub ? heldRecord() : undefined;
  void (hostedApp() && action !== "seen" ? vouched(asked).then((given) => request(given)) : request(asked)).then((reply) => {
    if (reply.ok) { refresh(); return; }
    if (NOT_DONE[action]) notice(`${NOT_DONE[action]}: ${reply.error?.message ?? "the host said no"}`, body.cid, from);
  }, (error: unknown) => {
    // A fetch the computer never answered is a TypeError whose words are the browser's ("Load failed").
    const why = error instanceof TypeError ? "no answer" : error instanceof Error ? error.message : String(error);
    if (NOT_DONE[action]) notice(`${NOT_DONE[action]}: ${why}`, body.cid, from);
  });
}

/** How long after it was written a message still goes by itself once the computer answers again:
 *  after that what it says may no longer be so, and the user sends it (Retry). */
export const GOES_BY_ITSELF_MS = 60 * 60_000;
/** A send that has heard nothing for this long has the app ask whether its connection still answers;
 *  one with files is on its way longer. */
const SILENT_MS = 8_000, SILENT_WITH_FILES_MS = 30_000;
/** Refusals that are a connection's, not the host's: the app's word that the user pressed Send, or a
 *  host's new token, was still on its way. */
const UNHEARD = new Set(["userActRefused", "noAnswer", "token"]);
const TRIES = 3;

/** Messages on their way now, and how often a refusal of the connection's has met each. */
const going = new Set<string>();
const refusals = new Map<string, number>();
let attempts = 0;
let next: ReturnType<typeof setTimeout> | undefined;

const waiting = (now = Date.now()) => usePendingSends.getState().sends.filter((send) => send.again && send.body && !going.has(send.id) && now - Date.parse(send.at) < GOES_BY_ITSELF_MS);
const asAsked = (send: { id: string; body?: Record<string, unknown> }): Record<string, unknown> =>
  ({ ...send.body, op: "action", action: "send", record: typeof send.body?.task === "string" && send.body.task ? send.body.task : ownRecord(), cid: send.id });
const mark = (cid: unknown, how: { again: boolean; failed?: string }) => usePendingSends.setState((state) => ({ sends: state.sends.map((send) => (send.id === cid ? { ...send, ...how } : send)) }));

/** A message the user wrote: at once, or behind those that still wait for the computer. */
function sendWritten(asked: Record<string, unknown>, request: typeof hostRequest): void {
  if (going.has(asked.cid as string)) return;
  const others = waiting().some((send) => send.id !== asked.cid);
  if (!others) { void goes(asked, request); return; }
  mark(asked.cid, { again: true });
  void sendWaiting(request);
}

/** Sends it; whether the computer took it or refused it. One it did not answer is kept, said to be not
 *  sent, and goes by itself under the same id, which is never recorded twice (record-send.ts). */
async function goes(asked: Record<string, unknown>, request: typeof hostRequest): Promise<boolean> {
  const cid = asked.cid as string;
  going.add(cid);
  const silent = setTimeout(() => { void askApp({ ask: "silent" }); }, asked.files ? SILENT_WITH_FILES_MS : SILENT_MS);
  let why = "no answer", again = true;
  try {
    const reply = await request(hostedApp() ? await vouched(asked) : asked);
    if (reply.ok) { refusals.delete(cid); mark(cid, { again: false, failed: undefined }); refresh(); return true; }
    const code = reply.error?.code ?? "";
    const met = (refusals.get(cid) ?? 0) + 1;
    refusals.set(cid, met);
    again = UNHEARD.has(code) && (code !== "userActRefused" || hostedApp() !== undefined) && met < TRIES;
    if (!again) { why = reply.error?.message ?? "the host said no"; refusals.delete(cid); }
  } catch { /* the connection went, before it or with its answer */ } finally {
    clearTimeout(silent);
    going.delete(cid);
  }
  mark(cid, { again, failed: why });
  if (again) sendLater();
  return !again;
}

/** The messages that wait, one after the other as they were written; the rest wait on with the first
 *  that gets no answer. */
export async function sendWaiting(request = hostRequest): Promise<void> {
  clearTimeout(next);
  next = undefined;
  if (going.size) { if (waiting().length) sendLater(); return; }
  for (let send = waiting()[0]; send; send = waiting()[0]) {
    if (!await goes(asAsked(send), request)) return;
    attempts = 0;
  }
}

function sendLater(): void {
  if (next) return;
  attempts += 1;
  next = setTimeout(() => { void sendWaiting(); }, Math.min(15_000, 1_500 * 2 ** attempts));
}

/** Tells the app what has not gone yet, for it to send when the page is left (AgentsNextIOSOutbox). */
function tellWaiting(): void {
  let told = "";
  usePendingSends.subscribe(({ sends }) => {
    const left = sends.filter((send) => send.body && (send.again || !send.failed));
    const ids = left.map((send) => send.id).join(" ");
    if (ids === told) return;
    told = ids;
    void askApp({ ask: "waiting", sends: left.map((send) => ({ at: Date.parse(send.at), request: asAsked(send) })) });
  });
}

/** The agent itself, in the app the page is in: the host says where it runs, and starts it again in
 *  its session when it had ended. */
function openAgent(body: Record<string, unknown>, request: typeof hostRequest): void {
  void vouched({ op: "action", action: "open-agent", record: body.record, run: body.run }).then((given) => request(given)).then(async (reply) => {
    if (!reply.ok) { notice(`Not opened: ${reply.error?.message ?? "the host said no"}`); return; }
    const result = reply.result as { run?: string } & Record<string, unknown>;
    const agent = useRecordPage.getState().data?.runs.find((run) => run.id === (result.run ?? body.run))?.agent;
    const mark = agent && agentMarkID(agent);
    const took = await askApp({ ...body, ...result, ...(mark ? { mark, name: agentMarkName(agent) } : {}), ask: "open" });
    if (took !== true) notice("This needs a newer Agents Next on the phone.");
  }, (error: unknown) => notice(`Not opened: ${error instanceof TypeError ? "no answer" : String(error)}`));
}

/** The request with the app's one-time act for it. */
async function vouched(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const [act, device] = await Promise.all([
    askApp({ ask: "act", action: body.action }),
    // Where the user wrote it, for the agent (record contract `sentFrom`); an app from before says nothing.
    body.action === "send" || body.action === "react" ? askApp({ ask: "device" }) : undefined,
  ]);
  return {
    ...body,
    ...(typeof act === "string" && act ? { act } : {}),
    ...(device && typeof device === "object" ? { sentFrom: { ...device, page: body.record === "coordinator" ? "project" : "thread" } } : {}),
  };
}

let version: unknown;
let pending: ReturnType<typeof setTimeout> | undefined;

/** Reads the page's record (or the Threads rows) again, once per burst of lines. */
function refresh(): void {
  // A hub's page is told what changed.
  if (pending || isHub) return;
  pending = setTimeout(() => {
    pending = undefined;
    load();
  }, 60);
}

let reads = 0;
let shown = 0;

/** Reads what the page shows. Two readings may be under way over a slow network: an answer that
 *  comes after a later one's is older, and is left. */
function load(): void {
  read().catch(() => { /* no answer: read again as the stream comes back */ });
}

async function read(): Promise<void> {
  reads += 1;
  const own = reads;
  const isLate = () => {
    if (own < shown) return true;
    shown = own;
    return false;
  };
  if (pageKind() === "threads") {
    const reply = await hostRequest({ op: "threads" });
    if (reply.ok && !isLate()) useThreadsList.setState({ list: reply.threads as ThreadsList, fromApp: true });
    return;
  }
  const reply = await hostRequest({ op: "page", record: ownRecord(), ...(version ? { since: version } : {}) });
  if (!reply.ok || isLate()) return;
  version = reply.version;
  if (reply.same) return;
  useRecordPage.setState({ data: throughThisPage(reply.page as RecordPageData) }, true);
}

/** The page's own address for its host's lookups: the host names where it listens on its
 *  computer, and a tunnel may have brought the page here under another port. */
export function throughThisPage(page: RecordPageData, base = isHub ? hubBase() ?? "" : ""): RecordPageData {
  if (!page.host) return page;
  // A picture's address cannot carry a hub's key: the hub gave a token for pictures alone.
  return { ...page, host: { ...page.host, url: `${location.origin}${base}`, token: hostToken() ?? page.host.token, ...(isHub ? { pictures: page.host.token } : {}) } };
}

/** The lines that change what this page shows: its own record's, and what every page shows of the
 *  others (their titles, states, panes) and of the host. */
export function concernsPage(line: { type?: unknown; record?: unknown }, record: string, threads: boolean): boolean {
  if (line.type === "hello" || line.type === "host") return true;
  if (threads) return line.record !== "coordinator";
  return line.record === record || line.type === "state" || line.type === "meta" || line.type === "runs" || line.type === "removed";
}

/** Said on the window when the host answers again after it was away: what failed meanwhile is asked
 *  for once more. */
export const HOST_BACK = "agents-host-back";
function hostIsBack(): void {
  window.dispatchEvent(new Event(HOST_BACK));
  attempts = 0;
  void sendWaiting();
}

/** Follows the host: reads the page now, then again whenever a line concerns it. A dropped
 *  connection comes back by itself (EventSource), and the page reads itself again then. */
function follow(): void {
  if (isHub) { startHub({ here: throughThisPage, request: (base, body) => hostRequest(body, fetch, base) }); return; }
  const threads = pageKind() === "threads";
  const record = ownRecord();
  load();
  if (hostedApp()) tellWaiting();
  // What did not go when the page was last here (record-view.tsx has it once every module has run).
  setTimeout(() => { void sendWaiting(); }, 0);
  // Links between a project's pages go to the same host's pages.
  document.addEventListener("click", (event) => {
    const link = (event.target as Element | null)?.closest?.("a[href]");
    const href = link?.getAttribute("href") ?? "";
    if (!/^agents-(thread|coordinator):/.test(href)) return;
    event.preventDefault();
    if (href.startsWith("agents-coordinator:")) { goTo("record"); return; }
    const task = decodeURIComponent(href.replace(/^agents-thread:/, ""));
    if (task) goTo("record", task); else goTo("threads");
  }, true);
  let events: EventSource | undefined;
  let away = false;
  // Only what this page shows (contract 4): the whole project's records came over the phone's
  // network each time it connected.
  const which = threads ? "rows=1" : `record=${encodeURIComponent(record)}`;
  const listen = () => {
    events?.close();
    events = new EventSource(`/api/record/events?${which}&token=${encodeURIComponent(hostToken() ?? "")}`);
    events.onerror = () => { away = true; };
    events.onopen = () => { if (away) hostIsBack(); away = false; };
    events.onmessage = (message) => {
      try {
        if (concernsPage(JSON.parse(message.data as string), record, threads)) refresh();
      } catch { /* not a line of the contract */ }
    };
  };
  listen();
  // The host started again (a phone back from the background): the same page under a new token.
  (window as unknown as Record<string, unknown>)[HOSTED_APP.reconnected] = (token: unknown) => {
    if (typeof token !== "string" || !token) return false;
    renewToken(token);
    away = true;
    listen();
    refresh();
    return true;
  };
}

/** How much of the page's top the app's bar lies over, and with the keyboard up what went out of
 *  sight above that. The app says so before the page's first paint. */
export function coveredTop(): number {
  return parseFloat(document.documentElement.style.getPropertyValue("--covered-top")) || 0;
}

let fingerDown = false;
/** What covers the top by now, told while a finger was on the page. */
let covering: number | undefined;
/** The time the page takes to its place after the finger: the keyboard's own. */
const LET_GO_MS = 250;

/** A finger came down on the page, or the last one left it. */
export function fingerOnPage(down: boolean): void {
  fingerDown = down;
  if (!down && covering !== undefined) coverTop(covering, LET_GO_MS);
}

/** The page's top is covered by this much: the room is added above its first line, and what
 *  is in sight stays where it is. A page too short to scroll cannot hold it there, so its lines go
 *  to their new place as the keyboard moves, in its time. A finger that takes the keyboard down has
 *  the page with it: moved under it the page would jerk, so it waits until the finger lets go. */
export function coverTop(height: unknown, milliseconds: unknown = 0): void {
  if (typeof height !== "number" || !(height >= 0)) return;
  covering = undefined;
  if (height === coveredTop()) return;
  if (fingerDown) { covering = height; return; }
  const scroll = document.querySelector<HTMLElement>(".scroll");
  const lines = scroll?.querySelector<HTMLElement>(":scope > .col");
  const place = () => lines?.lastElementChild?.getBoundingClientRect().top ?? 0;
  const before = place();
  const below = scroll ? scroll.scrollHeight - scroll.scrollTop : 0;
  document.documentElement.style.setProperty("--covered-top", `${height}px`);
  if (scroll) scroll.scrollTop = scroll.scrollHeight - below;
  const moved = place() - before;
  if (Math.abs(moved) < 1 || typeof milliseconds !== "number" || milliseconds <= 0) return;
  lines?.animate([{ transform: `translateY(${-moved}px)` }, { transform: "none" }], { duration: milliseconds, easing: "cubic-bezier(0.38, 0.7, 0.125, 1)" });
}

/** The keyboard's room, below the page's last line and what the page keeps there (view.css
 *  `.scroll::after`), so nothing in the page is laid out again. The field goes to its place on the
 *  keyboard, and a page read at its end stays there. */
export function keyboardCovers(height: unknown): void {
  if (typeof height !== "number" || !(height >= 0)) return;
  const scroll = document.querySelector<HTMLElement>(".scroll");
  const wasAtEnd = scroll !== null && scroll.scrollTop >= scroll.scrollHeight - scroll.clientHeight - 2;
  const was = parseFloat(document.documentElement.style.getPropertyValue("--keyboard")) || 0;
  document.documentElement.style.setProperty("--keyboard", `${height}px`);
  // The way to its end that waited for this (keyboard-wait.ts) is taken now, both rooms at once.
  if (keyboardTold(was, height)) return;
  if (scroll && wasAtEnd) scroll.scrollTop = scroll.scrollHeight;
}

if (isHosted()) follow();
