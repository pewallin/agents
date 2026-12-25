// What you have written on a page on a phone and nobody else has yet: the words in its field, and
// messages that did not go. A phone's page ends as you leave it, or as the system needs its memory,
// so the page keeps them by its address and has them when it is opened again. A hub's pages, which
// the user goes between in one document, do so in every browser.
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { HOSTED_APP, appHandler } from "./bridge";
import { isHub } from "./hub-client";
import { shownRecord, useHubPlace } from "./hub-place";
import type { PendingSend } from "./record-page";

export interface Kept { draft?: string; sends?: PendingSend[] }

/** Whether this page keeps what is written on it. */
export const KEEPS = typeof window !== "undefined" && (isHub || appHandler(HOSTED_APP.handler as never) !== undefined);

/** The page these are kept for: one of a hub's by its record, however its address was written. */
export function keptFor(record = isHub ? shownRecord(useHubPlace.getState().place) : undefined): string {
  if (record) return `agents-kept:${record.base}/?page=record${record.task ? `&task=${encodeURIComponent(record.task)}` : ""}`;
  return `agents-kept:${location.pathname}${location.search}`;
}

export function readKept(at = keptFor()): Kept {
  try { return JSON.parse(localStorage.getItem(at) ?? "{}") as Kept; } catch { return {}; }
}

/** Keeps `part` beside what is kept already; empty words and an empty list are let go of. */
export function keep(part: Kept, at = keptFor()): void {
  const kept: Kept = { ...readKept(at), ...part };
  if (!kept.draft) delete kept.draft;
  if (!kept.sends?.length) delete kept.sends;
  try {
    if (Object.keys(kept).length) localStorage.setItem(at, JSON.stringify(kept));
    else localStorage.removeItem(at);
  } catch { /* a large picture, or no storage: the page itself still has it */ }
}

/** The words in the page's field; where the page keeps them they are there again when it is. */
export function useDraft(): [string, Dispatch<SetStateAction<string>>] {
  // Its own page's, also when the words are kept a moment after the user went to another one.
  const [at] = useState(() => (KEEPS ? keptFor() : ""));
  const [draft, setDraft] = useState(() => (KEEPS ? readKept(at).draft ?? "" : ""));
  useEffect(() => { if (KEEPS) keep({ draft }, at); }, [draft, at]);
  return [draft, setDraft];
}
