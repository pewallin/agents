// Where a hub's page is (hub-client.ts), and how it goes to another one. The pages of a hub are one
// document: going between them changes the address (the same ones as ever, so a link, a reload and
// the browser's Back work) and what is drawn, never the document. The apps' own pages have one
// document each and nothing here is theirs.
import { create } from "zustand";
import { useState } from "react";

export interface Place {
  /** "/p/<project>"; "" on the list of projects. */
  base: string;
  page: "projects" | "record" | "threads" | "subagents";
  /** The thread; none is the coordinator. */
  task?: string;
}

/** The place an address names; undefined for one no hub serves. */
export function placeAt(at: { pathname: string; search: string }): Place | undefined {
  const query = new URLSearchParams(at.search);
  const base = at.pathname.match(/^\/p\/[^/]+/)?.[0];
  const page = query.get("page");
  if (!base) return page === "projects" ? { base: "", page } : undefined;
  if (page === "threads") return { base, page };
  return { base, page: page === "subagents" ? page : "record", ...(query.get("task") ? { task: query.get("task")! } : {}) };
}

/** A place's address, on the hub that serves it. */
export function addressOf({ base, page, task }: Place): string {
  const query = new URLSearchParams({ page, ...(task ? { task } : {}) });
  // What the page was opened with to try a look goes with it.
  const theme = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("theme");
  if (theme) query.set("theme", theme);
  return `${base}/?${query.toString()}`;
}

/** Two places with the same name are the same page. */
export const placeName = ({ base, page, task }: Place): string => `${base}|${page}|${task ?? ""}`;

/** The page above: where Back leads from one opened by its address. */
export function above({ base, page, task }: Place): Place | undefined {
  if (page === "projects") return undefined;
  if (page === "subagents") return { base, page: "record", ...(task ? { task } : {}) };
  if (page === "threads") return { base, page: "record" };
  return task ? { base, page: "threads" } : { base: "", page: "projects" };
}

/** How the page came: the way in, the way back by the page's own Back, or as the browser took it
 *  there (it has drawn its own motion, a swipe's, or there is none to draw). */
export type Came = "in" | "back" | "still";

export const useHubPlace = create<{ place: Place; came: Came }>(() => ({
  place: (typeof location === "undefined" ? undefined : placeAt(location)) ?? { base: "", page: "projects" },
  came: "still",
}));

/** Run before a place is left, while it is still drawn: where it was read, what is written in it. */
const leaving = new Set<() => void>();
export function onLeaving(run: () => void): () => void {
  leaving.add(run);
  return () => { leaving.delete(run); };
}

/** Changes the page's own state with its place, in the same drawing. */
let change: (to: Place) => void = () => {};
export function onPlace(run: (to: Place) => void): void { change = run; }

/** `address` changes the address, once the page it leaves has told what it keeps. */
function show(place: Place, came: Came, address?: () => void): void {
  for (const run of leaving) run();
  address?.();
  change(place);
  useHubPlace.setState({ place, came });
}

/** How many pages of the hub's the browser's Back has under this one. */
const depth = (): number => (typeof (history.state as { hub?: unknown } | null)?.hub === "number" ? (history.state as { hub: number }).hub : 0);

let anew: (() => boolean) | undefined;
/** The next page is to be a document of its own, once `free` says nothing here would be cut off. */
export function loadAnew(free: () => boolean): void { anew = free; }

export function goPlace(to: Place): void {
  if (placeName(to) === placeName(useHubPlace.getState().place)) return;
  if (anew?.()) { location.assign(addressOf(to)); return; }
  show(to, "in", () => history.pushState({ hub: depth() + 1 }, "", addressOf(to)));
}

let byBack = false;
/** The page's own Back: the page before, or the one above when this one was opened by its address. */
export function goBack(): void {
  if (depth() > 0) { byBack = true; history.back(); return; }
  const to = above(useHubPlace.getState().place);
  if (to) show(to, "back", () => history.replaceState(history.state, "", addressOf(to)));
}

/** The browser went back or forward. */
export function followHistory(): void {
  window.addEventListener("popstate", () => {
    const came = byBack ? "back" : "still";
    byBack = false;
    const to = placeAt(location);
    // The hash alone changed, or it is no page of the hub's.
    if (!to || placeName(to) === placeName(useHubPlace.getState().place)) return;
    show(to, came);
  });
}

/** Whether the window has room for the Threads rows beside the page (hub-router.ts). */
export const useHubWide = create<{ wide: boolean }>(() => ({ wide: false }));

/** The record the window shows at a place: beside the Threads rows, Threads itself has the
 *  coordinator's page. */
export function shownRecord(place: Place, wide = useHubWide.getState().wide): { base: string; task?: string } | undefined {
  if (place.page === "projects" || (place.page === "threads" && !wide)) return undefined;
  return { base: place.base, ...(place.task ? { task: place.task } : {}) };
}

/** A record's own name among all of a hub's. */
export const recordKey = ({ base, task }: { base: string; task?: string }): string => `${base}:${task ?? "coordinator"}`;

/** Where each record was read as its page was left: at its end, or the row at the top and where. */
export const readingAt = new Map<string, { atEnd: boolean; row?: { id: string; top: number } }>();

const kept = new Map<string, unknown>();
/** State a page has again when the user comes back to it, for as long as the document lives. */
export function useKeptState<T>(name: string, first: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => (kept.has(name) ? kept.get(name) as T : first));
  return [value, (next) => { kept.set(name, next); setValue(next); }];
}
