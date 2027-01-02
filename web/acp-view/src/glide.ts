// How a conversation read at its end moves as something comes: it glides to its new place instead
// of standing still and jumping a whole line (Peter, 2026-12-23: text scrolled choppily, seen on
// the iPhone). The scroll is set at once, so every rule of the page's scroll holds as before, and
// each row in sight is drawn where it was and slides to where it is now. The slide is the
// compositor's (`translate`), so it stays even while the page is busy drawing what came, and it
// keeps its speed when more comes meanwhile.
//
// What stands still stays still: new text comes up from behind a line below it (a Working line).
// The page has no colour of its own in the app, so the line cannot cover it: the text is cut there.
// What the user sends is at its place at once, and what stands above it moves up from behind it.
// Nothing glides as the page opens, as its size changes (the
// keyboard, the field as it is written in, a window), with a finger on it, over more than a page, or with Reduce Motion.

import { keyboardTakesLines, waitsForKeyboard } from "./keyboard-wait";

/** A critically damped spring's stiffness, per millisecond: about 0.3 s to its place, no overshoot. */
const STIFFNESS = 0.014;
/** Closer than this to its place a row is there. */
const REST_PX = 0.3;
/** One drawn step of the slide, as on a 120 Hz screen. */
const STEP_MS = 1000 / 120;
const LONGEST_MS = 1000;
/** A slide stands still for its first 50 ms: the time from asking for it until it is on the screen. */
const HOLD_STEPS = 6;
/** A page that opens settles for a moment: its moves are not gliding. */
const OPENING_MS = 1000;

/** How far a row is from its place, and its speed, a time after it was `x` away at speed `v`. */
export function springAt(x: number, v: number, milliseconds: number): { x: number; v: number } {
  const k = v + STIFFNESS * x;
  const left = Math.exp(-STIFFNESS * milliseconds);
  return { x: (x + k * milliseconds) * left, v: (v - STIFFNESS * k * milliseconds) * left };
}

/** The slide drawn step by step, from `x` away to its place. */
export function slide(x: number, v: number): number[] {
  const steps = [x];
  for (let at = STEP_MS; at < LONGEST_MS; at += STEP_MS) {
    const now = springAt(x, v, at);
    if (Math.abs(now.x) < REST_PX && Math.abs(now.v) < 0.01) break;
    steps.push(now.x);
  }
  steps.push(0);
  return steps;
}

export interface Away { x: number; v: number }

/** How far each row is drawn from its new place: a row that was here from where it showed, a new
 *  one along with the row above it (the row below, when it is the first), and one the user `sent`
 *  not at all. With the page's height `resized` (the field, the keyboard) only what is on its way
 *  goes on from where it showed. Null when no row that showed is left: another page. */
export function awayFromPlace<Row>(rows: readonly { row: Row; top: number; sent?: boolean }[], before: ReadonlyMap<Row, number>, inFlight: (row: Row) => Away | undefined, resized = false): Away[] | null {
  const known = rows.map(({ row, top, sent }) => {
    const was = before.get(row);
    if (was === undefined) return sent ? { x: 0, v: 0 } : undefined;
    const flight = inFlight(row);
    // Places are whole pixels while a row slides: less than one is no move.
    const moved = Math.abs(was - top) < 1 || (resized && !flight) ? 0 : was - top;
    return { x: moved + (flight?.x ?? 0), v: flight?.v ?? 0 };
  });
  const first = known.find((away) => away !== undefined);
  if (!first || !rows.some(({ row }) => before.has(row))) return null;
  let above = first;
  return known.map((away) => (above = away ?? above));
}

/** The first row that the ones above it slide out from behind: it stands nearer its place than the
 *  row above it. The rows' count when there is none. */
export function firstStill(away: readonly Away[]): number {
  const at = away.findIndex((row, index) => index > 0 && away[index - 1].x - row.x > 1);
  return at === -1 ? away.length : at;
}

/** `holds`: how long it stands still before it moves. */
interface Flight { animations: Animation[]; column: HTMLElement; holds: number; x: number; v: number }
interface Placed { row: HTMLElement; top: number; bottom: number; sent: boolean }
/** `overflows`: the page was longer than its window, so its end could move up. */
interface Places { tops: Map<HTMLElement, number>; width: number; height: number; since: number; overflows: boolean }

/** Where the rows stood as the user pressed Send, until the page with the message is painted: it is
 *  laid out more than once before that (the field shrinks, the message folds), and the browser moves
 *  the scroll itself in between. */
const sending = new Map<HTMLElement, Places>();

const flights = new Map<HTMLElement, Flight>();
const places = new WeakMap<HTMLElement, Places>();

/** Where a row's place is in the window, whatever it slides or rises by now. Not its rectangle less
 *  what its style says: WebKit reads the two at different moments of a slide, and a row whose slide
 *  had just begun was taken for standing 50 px off (seen 1 time in 9 as a post landed on another's
 *  slide, 2026-12-23). A row drawn at its place is measured to the fraction. */
export function placeTop(row: HTMLElement): number {
  const column = row.parentElement;
  if (!column || (!flights.has(row) && !row.classList.contains("arrive"))) return row.getBoundingClientRect().top;
  const inside = row.offsetParent === column ? row.offsetTop + column.clientTop : row.offsetTop - column.offsetTop;
  return column.getBoundingClientRect().top + inside;
}

/** How far from its place a slide has its row on the screen now. The screen is ahead of the frame
 *  the page draws, by as long as that takes: the clock says where, not the animation's own time. */
function awayNow(row: HTMLElement): Away | undefined {
  const flight = flights.get(row);
  if (!flight) return undefined;
  const { startTime } = flight.animations[0];
  const at = startTime === null ? 0 : performance.now() - Number(startTime) - flight.holds;
  return at > 0 ? springAt(flight.x, flight.v, at) : { x: flight.x, v: flight.v };
}

const columnOf = (scroll: HTMLElement) => scroll.querySelector<HTMLElement>(":scope > .col");

/** The rows in sight and a page above them, with their places in the scroll's window. */
function rowsNear(scroll: HTMLElement): Placed[] {
  const rows: Placed[] = [];
  const top = scroll.getBoundingClientRect().top;
  for (let row = columnOf(scroll)?.lastElementChild; row; row = row.previousElementSibling) {
    if (!(row instanceof HTMLElement) || row.classList.contains("leaving")) continue;
    const place = placeTop(row) - top;
    const bottom = place + row.getBoundingClientRect().height;
    rows.push({ row, top: place, bottom, sent: row.querySelector(".you") !== null });
    if (bottom < -scroll.clientHeight) break;
  }
  return rows.reverse();
}

function remember(scroll: HTMLElement, rows: Placed[], since: number): void {
  places.set(scroll, { tops: new Map(rows.map(({ row, top }) => [row, top])), width: scroll.clientWidth, height: scroll.clientHeight, since, overflows: scroll.scrollHeight > scroll.clientHeight + 1 });
}

/** The most a row would sink, from where it showed to where it is with the page at its end: how
 *  `rows` stand now, `down` further once the page is there. */
export function sinksMost<Row>(rows: readonly { row: Row; top: number }[], before: ReadonlyMap<Row, number>, down: number): number {
  return rows.reduce((most, { row, top }) => Math.max(most, top + down - (before.get(row) ?? Infinity)), 0);
}

/** How far the rows in sight would sink were the page set to its end now, also as its window grows
 *  (the field under it shrinks). Nothing on a page that fits its window: what is under a new
 *  message goes down there, to make room. */
export function sinksAtEnd(scroll: HTMLElement): number {
  const before = sending.get(scroll) ?? places.get(scroll);
  if (!before?.overflows || before.width !== scroll.clientWidth) return 0;
  const end = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
  const rows = rowsNear(scroll).filter(({ row }) => { const was = before.tops.get(row); return was !== undefined && was < before.height; });
  return sinksMost(rows, before.tops, scroll.scrollTop - end);
}

function whenPainted(done: () => void): void {
  requestAnimationFrame(() => requestAnimationFrame(done));
}

/** The user sends from here: nothing they saw sinks as the message comes (sinksAtEnd). */
export function sendsFrom(scroll: HTMLElement): void {
  const now = places.get(scroll);
  if (!now) return;
  const from = { ...now, tops: new Map(now.tops) };
  sending.set(scroll, from);
  whenPainted(() => { if (sending.get(scroll) === from) sending.delete(scroll); });
}

/** Whether what the user just sent is not painted yet. */
export const isSending = (scroll: HTMLElement): boolean => sending.has(scroll);

/** Where the rows are after the reader has moved the page: what comes next slides from there. */
export function placesMoved(scroll: HTMLElement): void {
  if (sending.has(scroll)) return;
  remember(scroll, rowsNear(scroll), places.get(scroll)?.since ?? performance.now());
}

/** A page read further up does not follow what comes. */
export function placesLost(scroll: HTMLElement): void {
  const known = places.get(scroll);
  if (known) known.tops.clear();
}

function land(row: HTMLElement, flight: Flight): void {
  if (flights.get(row) !== flight) return;
  flights.delete(row);
  if (![...flights.values()].some((other) => other.column === flight.column)) delete flight.column.dataset.gliding;
}

/** Set while a slide waits for what came to be drawn. Drawing it takes the iPhone some 100 ms: a
 *  slide on its way meanwhile showed first a third along, as a jump. */
let waiting = false;

function startWhenDrawn(): void {
  if (waiting) return;
  waiting = true;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    waiting = false;
    for (const { animations } of flights.values()) for (const animation of animations) if (animation.playState === "paused") animation.play();
  }));
}

/** What shows of a row that slides, `hidden` cut from its foot. A ground keeps its round foot. */
export function shownOf(hidden: number, round: string): string {
  return round ? `inset(-100vmax 0 ${hidden.toFixed(2)}px round 0 0 ${round} ${round})` : `inset(-100vmax -100vmax ${hidden.toFixed(2)}px)`;
}

/** The corner of an answer's ground (the phone's); nothing where it has none. */
function roundOf(row: HTMLElement): string {
  const corner = row.classList.contains("answer") ? getComputedStyle(row).borderBottomLeftRadius : "";
  return parseFloat(corner) > 0 ? corner : "";
}

/** `goesOn`: from a slide under way, so from this moment. `past`: how far below the line it
 *  comes up from behind the row would reach at its place, less than nothing when it ends above it. */
function fly(row: HTMLElement, column: HTMLElement, away: Away, goesOn: boolean, past: number, round = ""): void {
  const before = flights.get(row);
  const holds = goesOn && !waiting ? 0 : HOLD_STEPS;
  const steps = [...Array<number>(holds).fill(away.x), ...slide(away.x, away.v)];
  const timing: KeyframeAnimationOptions = { duration: (steps.length - 1) * STEP_MS, easing: "linear", fill: "both" };
  const animations = [row.animate(steps.map((x) => ({ translate: `0 ${x.toFixed(2)}px` })), timing)];
  if (past + away.x > 0) animations.push(row.animate(steps.map((x) => ({ clipPath: shownOf(Math.max(0, past + x), round) })), timing));
  for (const animation of animations) {
    if (waiting) animation.pause();
    else if (goesOn) animation.startTime = performance.now();
  }
  const flight = { animations, column, holds: holds * STEP_MS, ...away };
  flights.set(row, flight);
  before?.animations.forEach((animation) => animation.cancel());
  animations[0].onfinish = () => {
    land(row, flight);
    // Its end is held until here (fill): without that WebKit now and then draws the row where its
    // slide began in its last frame, a jump back and forth (macOS 27, 2026-12-24).
    for (const animation of animations) animation.cancel();
  };
}

const finish = (row: HTMLElement) => flights.get(row)?.animations.forEach((animation) => animation.finish());

const calm = () => document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches;

/** What the user just sent and the Working row under it, until painted: a long message folds once
 *  it is measured, and both are at their place at once then too. */
const unpainted = new Set<HTMLElement>();

function sentNow(row: HTMLElement): void {
  unpainted.add(row);
  whenPainted(() => unpainted.delete(row));
}

/** Moves the page with `move` (which sets its scroll) and lets the rows in sight slide to where
 *  they are after it. `still`: at once, for a move the reader makes. */
export function glide(scroll: HTMLElement, move: () => void, { still = false }: { still?: boolean } = {}): void {
  if (waitsForKeyboard(() => { if (scroll.isConnected) glide(scroll, move, { still: true }); })) return;
  const before = places.get(scroll);
  for (const row of unpainted) before?.tops.delete(row);
  move();
  const now = performance.now();
  const rows = rowsNear(scroll);
  for (const { row, sent } of rows) if ((sent || sending.has(scroll)) && before?.tops.size && !before.tops.has(row) && !unpainted.has(row)) sentNow(row);
  const flying = rows.some(({ row }) => flights.has(row));
  // A send is no resize, though the page's window grows as the field shrinks: what is above glides.
  const resized = before !== undefined && before.height !== scroll.clientHeight && !sending.has(scroll);
  const away = before ? awayFromPlace(rows, before.tops, awayNow, resized) : null;
  remember(scroll, rows, away || !before?.tops.size ? before?.since ?? now : now);
  if (!before || !away || before.width !== scroll.clientWidth || (resized && !flying) || still || keyboardTakesLines() || now - before.since < OPENING_MS || calm()) return;
  const moved = rows.some(({ row, top }) => { const was = before.tops.get(row); return was === undefined ? flying : Math.abs(was - top) >= 1; });
  if (!moved) return;
  if (away.some(({ x }) => Math.abs(x) > scroll.clientHeight)) {
    for (const { row } of rows) finish(row);
    return;
  }
  if (!flying) startWhenDrawn();
  const behind = firstStill(away);
  const line = behind < rows.length ? rows[behind].top : Infinity;
  const column = columnOf(scroll)!;
  rows.forEach(({ row, bottom }, index) => {
    const { x, v } = away[index];
    if (Math.abs(x) < REST_PX && Math.abs(v) < 0.01) finish(row);
    // A row out of sight all the way is not drawn on its own.
    else if (bottom + Math.max(0, x) > 0) {
      // A ground over the line that stands still has its foot where it will be, not at the line.
      const round = index === behind - 1 ? roundOf(row) : "";
      fly(row, column, away[index], flying, round ? 0 : index < behind ? bottom - line : -Infinity, round);
    }
  });
  if (rows.some(({ row }) => flights.has(row))) column.dataset.gliding = "";
}
