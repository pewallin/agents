// The arrow to the latest message (Peter, 2026-12-25), on every page with a field: over Send, once
// the page is read a way up from its end. It floats, so nothing moves as it comes or goes. An orange
// dot says that a question waits further down, and then it leads to that question's first line.
import { useEffect, useRef, useState, type RefObject } from "react";
import { wayDown, wayDownTo, type WayDown } from "./page-follow";
import { placeTop } from "./glide";
import { coveredTop } from "./record-host-client";

/** `--duration-slow`. */
const WAY_MS = 350;
/** From further away the page is first brought this many of its heights from there: the way is seen,
 *  not everything on it. */
const SEEN_PAGES = 2;

const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** What of the scroll's lower part the field (and a phone's keyboard) stands over. */
function coveredBottom(scroll: HTMLElement): number {
  const field = scroll.closest(".main")?.querySelector(".dock .box");
  return field ? Math.max(0, scroll.getBoundingClientRect().bottom - field.getBoundingClientRect().top) : 0;
}

/** Where the first open question that begins below what shows stands in the scroll. */
function questionBelow(scroll: HTMLElement): number | null {
  const from = scroll.scrollTop + scroll.clientHeight - coveredBottom(scroll);
  for (const question of scroll.querySelectorAll<HTMLElement>("[data-waits]")) {
    // Its row may be on its way to its place.
    const row = question.closest<HTMLElement>(".col > *") ?? question;
    const inRow = question.getBoundingClientRect().top - row.getBoundingClientRect().top;
    const top = placeTop(row) + inRow - scroll.getBoundingClientRect().top + scroll.scrollTop;
    if (top > from) return top;
  }
  return null;
}


export function ToEnd({ scroller, onEnd }: { scroller: RefObject<HTMLElement | null>; onEnd: () => void }) {
  const [way, setWay] = useState<WayDown>({ shows: false, question: false });
  const moving = useRef(0);
  useEffect(() => {
    const scroll = scroller.current;
    if (!scroll) return;
    let asked = 0;
    const look = () => {
      asked = 0;
      // The questions are looked for only where the arrow shows.
      const next = wayDown(scroll, wayDown(scroll, null).shows ? questionBelow(scroll) : null);
      setWay((was) => (was.shows === next.shows && was.question === next.question ? was : next));
    };
    const ask = () => { asked ||= requestAnimationFrame(look); };
    const stop = () => { cancelAnimationFrame(moving.current); };
    const observer = new ResizeObserver(ask);
    observer.observe(scroll);
    for (const column of scroll.children) observer.observe(column);
    scroll.addEventListener("scroll", ask, { passive: true });
    // The reader's own hand on the page ends the way down.
    for (const type of ["wheel", "touchstart", "keydown"] as const) scroll.addEventListener(type, stop, { passive: true });
    return () => {
      cancelAnimationFrame(asked);
      stop();
      observer.disconnect();
      scroll.removeEventListener("scroll", ask);
      for (const type of ["wheel", "touchstart", "keydown"] as const) scroll.removeEventListener(type, stop);
    };
  }, []);
  const go = () => {
    const scroll = scroller.current;
    if (!scroll) return;
    cancelAnimationFrame(moving.current);
    const question = way.question ? questionBelow(scroll) : null;
    // The end moves on while an agent writes: looked up at every step.
    const target = () => wayDownTo(scroll, question, coveredTop());
    const arrive = () => { scroll.scrollTop = target(); if (question === null) onEnd(); };
    if (calm()) { arrive(); return; }
    scroll.scrollTop = Math.max(scroll.scrollTop, target() - SEEN_PAGES * scroll.clientHeight);
    const from = scroll.scrollTop;
    const began = performance.now();
    const step = (now: number) => {
      const part = Math.min(1, Math.max(0, now - began) / WAY_MS);
      if (part === 1) { arrive(); return; }
      scroll.scrollTop = from + (target() - from) * (1 - (1 - part) ** 3);
      moving.current = requestAnimationFrame(step);
    };
    moving.current = requestAnimationFrame(step);
  };
  const label = way.question ? "To the question" : "To the latest message";
  return (
    <button type="button" className={`to-end${way.shows ? " shows" : ""}`} aria-label={label} title={label}
      aria-hidden={!way.shows} tabIndex={way.shows ? undefined : -1}
      // The field keeps the focus, and a phone its keyboard.
      onMouseDown={(event) => event.preventDefault()} onClick={go}>
      <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M7 2.5v9M3 7.5l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      <i className={way.question ? "dot on" : "dot"} aria-hidden="true" />
    </button>
  );
}
