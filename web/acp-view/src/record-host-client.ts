// A record page with no app around it (record contract, src/record-host): opened from the record
// host itself (`agents project host`, /?page=record&program=…&task=…#token=…), it reads its record
// and the project's threads from the host, follows the host's lines, and sends what the user does
// to the host, which runs the same commands the app would. In the app nothing here runs: the app
// hands the page its record and takes its actions, as before.
//
// What only the app can do (open an agent, a terminal or a pane beside; a transcript) is an extra:
// without the app those controls do nothing, and the page says so instead of failing quietly. The
// user's own acts still need the app's act (src/app-control/send.ts): a page alone reads, and its
// sends are refused with the CLI's words until a client that can vouch for the user carries one.
import { APP_HANDLERS, PAGE_ENTRIES, appHandler } from "./bridge";
import { useRecordPage, type RecordPageData } from "./record-page";
import { useThreadsList, type ThreadsList } from "./threads-list";

const TOKEN_KEY = "record-host-token";

function pageKind(): string | null {
  return typeof location === "undefined" ? null : new URLSearchParams(location.search).get("page");
}

/** The host's token: in the address's hash (never sent to a server), kept for the tab's reloads. */
export function hostToken(): string | null {
  if (typeof location === "undefined") return null;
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
  return ["record", "subagents", "threads"].includes(pageKind() ?? "") && hostToken() !== null;
}

export interface HostReply { ok: boolean; error?: { code: string; message: string }; [key: string]: unknown }

/** One request of the contract, answered by the host. */
export async function hostRequest(body: Record<string, unknown>, fetcher: typeof fetch = fetch): Promise<HostReply> {
  const response = await fetcher("/api/record", {
    method: "POST",
    headers: { Authorization: `Bearer ${hostToken() ?? ""}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status === 401) return { ok: false, error: { code: "token", message: "The page's token is no longer the host's: open it again." } };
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
};

function notice(text: string, cid?: unknown): void {
  const entry = (window as unknown as Record<string, unknown>)[PAGE_ENTRIES.recordNotice];
  if (typeof entry === "function") (entry as (text: string, cid?: unknown) => void)(text, cid);
}

/** Goes to another page of the same project on the same host. */
function go(page: string, task?: string): void {
  const params = new URLSearchParams(location.search);
  params.set("page", page);
  if (task) params.set("task", task); else params.delete("task");
  params.delete("run");
  location.assign(`${location.pathname}?${params.toString()}${location.hash}`);
}

/** What the user does on a hosted page: the host runs it, or the page goes to another page. */
export function hostedAct(body: Record<string, unknown>, request = hostRequest): void {
  const action = typeof body.action === "string" ? body.action : "";
  const record = typeof body.task === "string" && body.task ? body.task : ownRecord();
  if (action === "earlier") { void request({ op: "earlier", record }).then(refresh, () => {}); return; }
  if (action === "record") { go("record", record === "coordinator" ? undefined : record); return; }
  if (action === "subagents") { go("subagents", record === "coordinator" ? undefined : record); return; }
  if (!(action in NOT_DONE)) {
    notice("This needs Agents Next: open the page there to see the agent itself.");
    return;
  }
  void request({ ...body, op: "action", action, record }).then((reply) => {
    if (reply.ok) { refresh(); return; }
    if (NOT_DONE[action]) notice(`${NOT_DONE[action]}: ${reply.error?.message ?? "the host said no"}`, body.cid);
  }, (error: unknown) => {
    if (NOT_DONE[action]) notice(`${NOT_DONE[action]}: ${error instanceof Error ? error.message : String(error)}`, body.cid);
  });
}

let version: unknown;
let pending: ReturnType<typeof setTimeout> | undefined;

/** Reads the page's record (or the Threads rows) again, once per burst of lines. */
function refresh(): void {
  if (pending) return;
  pending = setTimeout(() => {
    pending = undefined;
    void load();
  }, 60);
}

async function load(): Promise<void> {
  if (pageKind() === "threads") {
    const reply = await hostRequest({ op: "threads" });
    if (reply.ok) useThreadsList.setState({ list: reply.threads as ThreadsList, fromApp: true });
    return;
  }
  const reply = await hostRequest({ op: "page", record: ownRecord(), ...(version ? { since: version } : {}) });
  if (!reply.ok) return;
  version = reply.version;
  if (reply.same) return;
  useRecordPage.setState({ data: reply.page as RecordPageData }, true);
}

/** The lines that change what this page shows: its own record's, and what every page shows of the
 *  others (their titles, states, panes) and of the host. */
export function concernsPage(line: { type?: unknown; record?: unknown }, record: string, threads: boolean): boolean {
  if (line.type === "hello" || line.type === "host") return true;
  if (threads) return line.record !== "coordinator";
  return line.record === record || line.type === "state" || line.type === "meta" || line.type === "runs" || line.type === "removed";
}

/** Follows the host: reads the page now, then again whenever a line concerns it. A dropped
 *  connection comes back by itself (EventSource), and the page reads itself again then. */
function follow(): void {
  const threads = pageKind() === "threads";
  const record = ownRecord();
  void load();
  // Links between a project's pages go to the same host's pages.
  document.addEventListener("click", (event) => {
    const link = (event.target as Element | null)?.closest?.("a[href]");
    const href = link?.getAttribute("href") ?? "";
    if (!/^agents-(thread|coordinator):/.test(href)) return;
    event.preventDefault();
    if (href.startsWith("agents-coordinator:")) { go("record"); return; }
    const task = decodeURIComponent(href.replace(/^agents-thread:/, ""));
    if (task) go("record", task); else go("threads");
  }, true);
  const events = new EventSource(`/api/record/events?token=${encodeURIComponent(hostToken() ?? "")}`);
  events.onmessage = (message) => {
    try {
      if (concernsPage(JSON.parse(message.data as string), record, threads)) refresh();
    } catch { /* not a line of the contract */ }
  };
}

if (isHosted()) follow();
