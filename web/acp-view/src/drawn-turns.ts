// A long conversation draws only its latest turns: every element on the page is laid out and
// composited again on each frame the agent streams, so 600 drawn turns cost the page about 75 %
// CPU and each typed key 20–35 ms (2026-12-14, Peter's typing stutter), against about 40 % and
// 10–25 ms with the latest few dozen. Earlier turns come back, a batch at a time, as the reader
// scrolls up to them, and go again once the reader is back at the end.

/** How many of the latest turns are drawn, and how many more each step up draws. */
export const DRAWN_TURNS = 40;

/** The first turn drawn. `first` is where the reader took it (null: never), held while turns
 *  arrive so nothing above what is read moves; a conversation that got shorter (another one
 *  opened, its history replaced) starts from its latest turns again. */
export function drawnFrom(count: number, first: number | null, batch = DRAWN_TURNS): number {
  const latest = Math.max(0, count - batch);
  return first === null ? latest : Math.min(first, latest);
}

/** Where the drawn turns start once the reader is at the end: back to the latest ones when more
 *  than a batch and a half are drawn, otherwise as they are (null: nothing to change). */
export function trimmedFrom(count: number, from: number, batch = DRAWN_TURNS): number | null {
  return count - from > batch + batch / 2 ? Math.max(0, count - batch) : null;
}

/** One step up: a batch more of the earlier turns. */
export function earlierFrom(from: number, batch = DRAWN_TURNS): number {
  return Math.max(0, from - batch);
}
