// A failure's red box gives its place to one quiet line once its agent works again (record-view.tsx).
// The page follows its end, so without this everything above the box dropped by what it shrank,
// and rose again as the turn's rows came (measured 73 to 141 px, 2026-12-22). The room the box had
// stays at the page's end until what comes next has filled it, so nothing drawn moves.
//
// So does the room a sent message leaves: the field it was written in shrinks to one line, by more
// than the message takes when it was long, and what the user reads went down as it was sent
// (Peter, 2026-12-24: it should only go up). The reply fills it.

import { placeTop, sinksAtEnd } from "./glide";

/** The height that keeps what is in sight from sinking as a message is sent; undefined when it
 *  does not. Set as the column's least height before the page goes to its end. */
export function sentRoom(scroll: HTMLElement, col: HTMLElement): number | undefined {
  const sinks = sinksAtEnd(scroll);
  return sinks > 0.5 ? Math.max(col.getBoundingClientRect().height, scroll.clientHeight) + sinks : undefined;
}

/** The height a page keeps. `was`: its height as last drawn; `boxes`: the failures drawn as boxes
 *  then; `past`: the ones that are lines now; `filled`: how high its rows reach now. */
export function endRoom(held: number | undefined, { was, boxes, past, filled }: { was: number; boxes: ReadonlySet<string>; past: readonly string[]; filled: number }): number | undefined {
  const keep = past.some((id) => boxes.has(id)) ? was : held;
  return keep !== undefined && filled < keep - 0.5 ? keep : undefined;
}

/** How high the page's rows reach, with the room its column has under them. */
export function filledHeight(col: HTMLElement): number {
  const last = col.lastElementChild;
  if (!last) return 0;
  return placeTop(last as HTMLElement) + last.getBoundingClientRect().height - col.getBoundingClientRect().top + parseFloat(getComputedStyle(col).paddingBottom || "0");
}
