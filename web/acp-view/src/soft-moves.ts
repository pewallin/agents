// Rows that change place glide there instead of popping (the Threads list, Peter 2026-12-11:
// "mjuk transitionering mellan states"). Every element marked `data-move="<key>"` inside the
// container is measured after each render: one whose key was drawn elsewhere slides from there to
// its new place, a new one fades in, and one whose `data-mark` changed fades its `.thread-mark` in.
// All over duration-fast, ease-out ("rapp men mjuk"); at once with Reduce Motion.
import { useLayoutEffect, useRef, type RefObject } from "react";

interface Drawn { top: number; mark?: string }

const MOVE = "soft-move";

function fastDuration(): number {
  return durationMs(getComputedStyle(document.documentElement).getPropertyValue("--duration-fast")) ?? 120;
}

/** A CSS time in milliseconds: the built style sheet writes 120ms as .12s. */
export function durationMs(value: string): number | undefined {
  const match = /^\s*([\d.]+)(ms|s)\s*$/.exec(value);
  if (!match) return undefined;
  const amount = parseFloat(match[1]) * (match[2] === "s" ? 1000 : 1);
  return Number.isFinite(amount) && amount > 0 ? amount : undefined;
}

/** The vertical offset a move still in flight gives the element. */
function offsetInFlight(element: HTMLElement): number {
  const transform = getComputedStyle(element).transform;
  if (!transform || transform === "none") return 0;
  try { return new DOMMatrixReadOnly(transform).m42; } catch { return 0; }
}

/** Where each keyed element was drawn, relative to the container, and how it moved since. */
export function softMoves(container: HTMLElement, before: Map<string, Drawn> | null, { reduce = () => matchMedia("(prefers-reduced-motion: reduce)").matches } = {}): Map<string, Drawn> {
  const origin = container.getBoundingClientRect().top;
  const after = new Map<string, Drawn>();
  const animate = before !== null && !reduce();
  const duration = animate ? fastDuration() : 0;
  for (const element of container.querySelectorAll<HTMLElement>("[data-move]")) {
    const key = element.dataset.move ?? "";
    const flight = offsetInFlight(element);
    const top = element.getBoundingClientRect().top - flight - origin;
    const mark = element.dataset.mark;
    after.set(key, { top, ...(mark !== undefined ? { mark } : {}) });
    if (!animate) continue;
    const was = before.get(key);
    if (!was) {
      element.animate([{ opacity: 0 }, { opacity: 1 }], { duration, easing: "ease-out" });
      continue;
    }
    if (was.mark !== undefined && mark !== undefined && was.mark !== mark) {
      element.querySelector<HTMLElement>(".thread-mark")?.animate([{ opacity: 0 }, { opacity: 1 }], { duration, easing: "ease-out" });
    }
    if (Math.abs(was.top - top) < 0.5) continue;
    // From where it shows now (its old place, less what of an earlier move is left) to its new one.
    const from = was.top + flight - top;
    for (const running of element.getAnimations()) if (running.id === MOVE) running.cancel();
    const move = element.animate([{ transform: `translateY(${from}px)` }, { transform: "translateY(0)" }], { duration, easing: "ease-out" });
    move.id = MOVE;
  }
  return after;
}

/** Runs softMoves after every render of the component, the first drawing as it is. A render that
 *  `still` is set for is drawn at once too: one that scrolls the page as well, where a glide would
 *  sweep rows across what is in sight. */
export function useSoftMoves(container: RefObject<HTMLElement | null>, still?: RefObject<boolean>): void {
  const drawn = useRef<Map<string, Drawn> | null>(null);
  useLayoutEffect(() => {
    if (container.current) drawn.current = softMoves(container.current, still?.current ? null : drawn.current);
    if (still) still.current = false;
  });
}
