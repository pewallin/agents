// What you have written on a page on a phone and nobody else has yet: the words in its field, and
// messages that did not go. A phone's page ends as you leave it, or as the system needs its memory,
// so the page keeps them by its address and has them when it is opened again.
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { FINGER } from "./phone";
import type { PendingSend } from "./record-page";

export interface Kept { draft?: string; sends?: PendingSend[] }

const place = (): string => `agents-kept:${location.pathname}${location.search}`;

export function readKept(): Kept {
  try { return JSON.parse(localStorage.getItem(place()) ?? "{}") as Kept; } catch { return {}; }
}

/** Keeps `part` beside what is kept already; empty words and an empty list are let go of. */
export function keep(part: Kept): void {
  const kept: Kept = { ...readKept(), ...part };
  if (!kept.draft) delete kept.draft;
  if (!kept.sends?.length) delete kept.sends;
  try {
    if (Object.keys(kept).length) localStorage.setItem(place(), JSON.stringify(kept));
    else localStorage.removeItem(place());
  } catch { /* a large picture, or no storage: the page itself still has it */ }
}

/** The words in the page's field; on a phone they are there again when the page is. */
export function useDraft(): [string, Dispatch<SetStateAction<string>>] {
  const [draft, setDraft] = useState(() => (FINGER ? readKept().draft ?? "" : ""));
  useEffect(() => { if (FINGER) keep({ draft }); }, [draft]);
  return [draft, setDraft];
}
