// What a worker writes to the user while its turn runs, on a project's or a thread's page (the
// text under Working, outside its fold). Each text stays where it came in: a new one is added
// under the ones before it, never in their place, so the page only grows as the agent writes
// (Peter, 2026-12-18: thread pages jumped back and forth while an agent wrote a lot, as each
// long text took the place of the one before, hundreds of pixels shorter or longer). What came
// before a post stays above that post until the turn ends; the Working block under the post
// shows only what comes after it.

import { create } from "zustand";

/** One text the turn said, and the block it came in: the post its Working block began at
 *  (its `from`), "" for the turn's start. */
export interface SaidText { id: string; text: string; block: string; shown: boolean }

export interface LiveSaid {
  /** The turn the texts are of (its work row's `turnAt`). */
  turn?: string;
  texts: SaidText[];
  /** The session says the turn ended: its words go with it (its posts stay). */
  ended: boolean;
}

export const useLiveSaid = create<LiveSaid>(() => ({ texts: [], ended: false }));

/** The page's texts with what the turn has said now: a text it has not placed goes into `block`,
 *  the block coming in now. Opening (the page has only the session as it was when it opened), it
 *  cannot tell which block a text came in, so it shows only the newest, as the block's own.
 *  The same state back when nothing changed. */
export function placeSaid(have: LiveSaid, turn: string, said: Array<{ id: string; text: string }>, block: string, opening: boolean, ended: boolean): LiveSaid {
  const same = have.turn === turn;
  let changed = !same || have.ended !== ended;
  const now = new Map(said.map((text) => [text.id, text.text]));
  const texts = (same ? have.texts : []).map((placed) => {
    const text = now.get(placed.id);
    if (text === undefined || text === placed.text) return placed;
    changed = true;
    return { ...placed, text };
  });
  const placed = new Set(texts.map((text) => text.id));
  const fresh = said.filter((text) => !placed.has(text.id));
  fresh.forEach((text, index) => texts.push({ id: text.id, text: text.text, block, shown: !opening || index === fresh.length - 1 }));
  if (fresh.length) changed = true;
  return changed ? { turn, texts, ended } : have;
}

/** The texts a block shows, in the order they came. */
export function saidIn(state: LiveSaid, turn: string, block: string): SaidText[] {
  if (state.turn !== turn || state.ended) return [];
  return state.texts.filter((text) => text.shown && text.block === block);
}

/** For each post of the turn under way, the block that ended at it (whose texts go above it):
 *  the post before it in the turn, or the turn's start. */
export function blocksBeforePosts(items: Array<{ kind: string; id: string; at?: string }>, work: { id: string }, turn: string): Map<string, string> {
  const blocks = new Map<string, string>();
  let block = "";
  for (const item of items) {
    if (item.id === work.id) break;
    if (item.kind !== "post" || !item.at || item.at < turn) continue;
    blocks.set(item.id, block);
    block = item.at;
  }
  return blocks;
}
