// What a hub's document reads and holds as the user goes between its pages (hub-place.ts): one
// reading of what the page shows, a record or a project's Threads rows, and one of the projects,
// on their own page or beside every other; and for each record what was under way on its page. A page that was left draws nothing in
// the next one; a message on its way goes on, and what came of it is there when the user is back.
import { followHomeApp, nameHomeApp } from "./hub-device";
import { hubKey, openHubProjects, openHubRecord, openHubThreads, useHubProjects, useHubState, type Connection, type HubProjectRow, type HubReading } from "./hub-client";
import { addressOf, goPlace, followHistory, loadAnew, onPlace, placeAt, placeName, readingAt, recordKey, shownRecord, useHubPlace, useHubWide, type Place } from "./hub-place";
import { keep, keptFor, readKept } from "./kept";
import { keepPage, keptPage } from "./kept-pages";
import { pageFollow } from "./page-follow";
import { takeUnderWay, underWay, useRecordPage, withNotice, type RecordPageData, type UnderWay } from "./record-page";
import { useThreadsList, type ThreadsList } from "./threads-list";

export interface HubParts {
  /** A page with its lookups' own address (throughThisPage). */
  here: (page: RecordPageData, base: string) => RecordPageData;
  request: (base: string, body: Record<string, unknown>) => Promise<Record<string, unknown> & { ok: boolean }>;
}

let parts: HubParts;
let page: ({ name: string } & HubReading & { earlier?: () => void }) | undefined;
let rows: ({ base: string } & HubReading) | undefined;
let projects: HubReading | undefined;
/** What the reading of the projects last said of the hub: beside a page it is not the page's to say. */
let saidOfProjects: { state: Connection | "opening"; why?: string } = { state: "opening" };
/** The place that is followed, and the name of what it shows. */
let at: Place | undefined;
let showing: string | undefined;
/** The Threads rows of each project the user has seen. */
const lists = new Map<string, ThreadsList>();
/** What was under way on each record's page as it was left. */
const left = new Map<string, UnderWay>();

function follow(place: Place): void {
  // Nothing to ask with: the page says how to connect (useHubRefusal).
  if (!hubKey()) return;
  const shown = shownRecord(place);
  const name = shown && recordKey(shown);
  const tell = (state: Connection, why?: string) => {
    if (state === "refused") lists.clear();
    const now = useHubState.getState();
    if (now.state !== state || now.why !== why) useHubState.setState({ state, why });
  };
  if (page && page.name !== name) { page.stop(); page = undefined; }
  if (!page && shown && name) {
    const { base, task } = shown;
    useRecordPage.setState({ data: null }, true);
    page = { name, ...openHubRecord(base, task ?? "coordinator", {
      draw: (data) => useRecordPage.setState({ data: parts.here(data, base) }, true),
      request: (body) => parts.request(base, body), state: tell,
    }) };
  }
  const base = place.page === "threads" ? place.base : undefined;
  if (rows && rows.base !== base) { rows.stop(); rows = undefined; }
  if (!rows && base !== undefined) {
    const seen = lists.get(base);
    useThreadsList.setState({ list: seen ?? null, fromApp: true });
    if (!seen) void keptPage<ThreadsList>(`${base}:rows`).then((list) => { if (list && rows?.base === base && !lists.has(base)) useThreadsList.setState({ list, fromApp: true }); });
    rows = { base, ...openHubThreads(base, {
      draw: (list) => { lists.set(base, list); useThreadsList.setState({ list, fromApp: true }); void keepPage(`${base}:rows`, list); },
      request: (body) => parts.request(base, body), state: tell,
    }) };
  }
  const listed = place.page === "projects" || useHubWide.getState().wide;
  if (projects && !listed) { projects.stop(); projects = undefined; }
  if (!projects && listed) {
    saidOfProjects = { state: "opening" };
    projects = openHubProjects((state, why) => {
      saidOfProjects = { state, why };
      // Beside a page they only tell that the browser's key is no longer good.
      if (at?.page === "projects" || state === "refused") tell(state, why);
    });
  }
}

function enter(place: Place): void {
  const shown = shownRecord(place);
  const is = shown && recordKey(shown);
  at = place;
  const shows = is ?? placeName(place);
  if (shows !== showing) useHubState.setState(place.page === "projects" && projects ? { why: undefined, ...saidOfProjects } : { state: "opening", why: undefined });
  showing = shows;
  if (is && is !== holds) {
    if (holds) left.set(holds, underWay());
    takeUnderWay(left.get(is) ?? { sends: readKept(keptFor(shown)).sends ?? [], acts: [], notice: null });
    holds = is;
    pageFollow.atEnd = readingAt.get(is)?.atEnd ?? true;
    pageFollow.touched = false;
  }
  follow(place);
  lookForNewer();
}

/** How often a document that stays asks whether the hub has a newer one. */
const NEWER_MS = 60_000;
let askedAt = Date.now();
/** The hub's agents CLI was updated under this document: the parts of it not loaded yet are gone, so
 *  the next page the user goes to is a document of its own, from the new one. */
function lookForNewer(): void {
  if (Date.now() - askedAt < NEWER_MS) return;
  askedAt = Date.now();
  const own = document.querySelector<HTMLScriptElement>("script[type=module][src]")?.getAttribute("src");
  if (own) void fetch("/", { cache: "no-store" }).then(async (response) => { if (response.ok && !(await response.text()).includes(own)) loadAnew(() => underWay().sends.every((send) => send.failed)); }, () => {});
}

/** The record whose page's sends and presses the stores hold: the last one shown. */
let holds: string | undefined;

/** The record the page shows, by its name; what a request came from. */
export const heldRecord = (): string | undefined => holds;

/** What could not be done on a record's page, said there: now, or when the user is back. */
export function noticeOn(record: string | undefined, text: string, cid?: unknown): void {
  if (!record || record === holds) { takeUnderWay(withNotice(underWay(), text, cid)); return; }
  const was = left.get(record);
  if (!was) return;
  const now = withNotice(was, text, cid);
  left.set(record, now);
  const at = record.lastIndexOf(":");
  const task = record.slice(at + 1);
  keep({ sends: now.sends }, keptFor({ base: record.slice(0, at), ...(task === "coordinator" ? {} : { task }) }));
}

/** Older entries of the record the page shows. */
export function earlierOnHub(): void { page?.earlier?.(); }

/** Reads the page anew, with the key this browser now has. */
export function openHub(): void {
  page?.stop();
  rows?.stop();
  projects?.stop();
  page = rows = projects = undefined;
  useHubState.setState({ state: "opening", why: undefined });
  void nameHomeApp();
  follow(useHubPlace.getState().place);
}

/** From this width the projects stand beside the page. */
const PROJECTS_BESIDE_PX = 900;

/** Follows the user between the hub's pages from now on, beginning where the document was opened. */
export function startHub(given: HubParts): void {
  parts = given;
  followHomeApp();
  onPlace(enter);
  followHistory();
  document.addEventListener("click", follows, true);
  document.addEventListener("auxclick", follows, true);
  const room = matchMedia(`(min-width: ${PROJECTS_BESIDE_PX}px)`);
  useHubWide.setState({ wide: room.matches });
  room.addEventListener("change", () => {
    useHubWide.setState({ wide: room.matches });
    enter(useHubPlace.getState().place);
  });
  // The projects as this browser last had them, whose names and symbols every page's bar has.
  void keptPage<HubProjectRow[]>("projects").then((projects) => { if (projects && !useHubProjects.getState().projects) useHubProjects.setState({ projects }); });
  useHubProjects.subscribe(({ projects }) => { if (projects) void keepPage("projects", projects); });
  enter(useHubPlace.getState().place);
  // The system's own bar around the page has its ground, by day and by night.
  for (const [scheme, content] of [["light", "#fcfcfd"], ["dark", document.documentElement.dataset.phone ? "#111113" : "#1c1c1f"]]) {
    const meta = document.createElement("meta");
    Object.assign(meta, { name: "theme-color", content, media: `(prefers-color-scheme: ${scheme})` });
    document.head.append(meta);
  }
}

/** A click on a link to another of the hub's pages goes there in this document; with a modifier or
 *  the middle button it opens a tab, as in any browser. */
function follows(event: MouseEvent): void {
  if (event.defaultPrevented || event.button > 1) return;
  const pressed = (event.target as Element | null)?.closest?.("a[href], button, [role=button]");
  // A control inside a row that is a link does its own thing.
  const href = pressed?.matches("a[href]") ? pressed.getAttribute("href")! : "";
  if (!href || href.startsWith("#")) return;
  const to = linkedPlace(href);
  if (!to) return;
  const aside = event.button === 1 || event.metaKey || event.ctrlKey || event.shiftKey;
  // The browser's own way with an address it knows.
  if (aside && !/^agents-/.test(href)) return;
  event.preventDefault();
  if (aside) window.open(addressOf(to), "_blank"); else goPlace(to);
}

/** The place a link in a page leads to. The project's pages name each other as the apps know them. */
export function linkedPlace(href: string, from: Place = useHubPlace.getState().place): Place | undefined {
  if (/^agents-coordinator:/.test(href)) return { base: from.base, page: "record" };
  if (/^agents-thread:/.test(href)) {
    const task = decodeURIComponent(href.replace(/^agents-thread:/, ""));
    return { base: from.base, ...(task ? { page: "record", task } : { page: "threads" }) };
  }
  try {
    const url = new URL(href, location.href);
    return url.origin === location.origin ? placeAt(url) : undefined;
  } catch { return undefined; }
}
