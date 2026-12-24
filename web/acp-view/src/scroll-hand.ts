// Whether the user moved the page just now. The browser also moves a scroll by itself: a row drawn
// again is lower for a moment, the scroll is cut to the shorter page, and stays there once the row
// is as high as before. Taken for the user's own move up, that ended the following of the page's
// end, and what they read sank (Chat 2026-12-06; project and thread pages as a post had come in,
// 2026-12-24).
import { useEffect, useRef, type RefObject } from "react";

/** A flick goes on a while after the finger. */
const HAND_MS = 1500;

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/** Writing and sending move no page; nor does a pointer with nothing pressed. */
function movesPage(event: Event): boolean {
  if (event instanceof KeyboardEvent) return SCROLL_KEYS.has(event.key) && !(event.target instanceof HTMLTextAreaElement);
  return event.type !== "pointermove" || (event as PointerEvent).buttons !== 0;
}

/** When the user last moved anything, by the page's clock. */
export function useHandledAt(): RefObject<number> {
  const handledAt = useRef(-Infinity);
  useEffect(() => {
    const handled = (event: Event) => { if (movesPage(event)) handledAt.current = performance.now(); };
    const ways = ["wheel", "touchmove", "touchend", "pointerdown", "pointermove", "keydown"];
    for (const way of ways) window.addEventListener(way, handled, { capture: true, passive: true });
    return () => { for (const way of ways) window.removeEventListener(way, handled, { capture: true }); };
  }, []);
  return handledAt;
}

let fingersCome = 0;

/** Called with each `touchstart`: tells that a finger is down, and when the last one has left. Asked
 *  of what the finger came down on: a line drawn anew under it is gone from the page, which then
 *  never hears of it. Told a frame later, once the page has heard how far it was scrolled. */
export function fingerDown(event: { target: EventTarget }, changed: (down: boolean) => void): void {
  const { target } = event;
  fingersCome += 1;
  const left = (up: Event) => {
    if ((up as TouchEvent).touches.length > 0) return;
    for (const way of ["touchend", "touchcancel"]) target.removeEventListener(way, left);
    const come = fingersCome;
    requestAnimationFrame(() => { if (come === fingersCome) changed(false); });
  };
  for (const way of ["touchend", "touchcancel"]) target.addEventListener(way, left, { passive: true });
  changed(true);
}

export function byHand(handledAt: number, now = performance.now()): boolean {
  return now - handledAt <= HAND_MS;
}
