// On the phone the app moves the lines up with the keyboard, to the frame, and tells the page of
// the keyboard's room a moment later. The field grows as it is tapped, and a page that went to its
// end for that before it knew of the keyboard took the lines back down where they had come from:
// up, down and up again, with their end blank for a frame (measured 2026-12-31: 56 pt in one
// frame). So a page that follows its end waits for the keyboard and goes there once. The keyboard is
// also told of before the page has measured the field that grew: what moves the page to its end while
// the keyboard is on its way up is at its place at once. Gliding there, the rows started from where
// they had stood, 296 pt further down, as the app took them up (measured 2027-01-02).

/** Longer than the app takes to tell of it. With a keyboard of its own the phone never does. */
const COMES_WITHIN_MS = 600;

let timer: ReturnType<typeof setTimeout> | undefined;
let owed: (() => void) | undefined;

/** As long as the keyboard takes to come up, and the page a frame or two to hear of it. */
const COMES_UP_MS = 450;
let cameAt = -Infinity;

/** The app takes the lines up with the keyboard: nothing of the page's own glides meanwhile. */
export const keyboardTakesLines = (): boolean => performance.now() - cameAt < COMES_UP_MS;

/** The app told of the keyboard's room: it has begun to take the lines up when that grew. */
export function keyboardTold(was: number, now: number): boolean {
  if (now > was) cameAt = performance.now();
  return keyboardCame();
}

/** The field was tapped with no keyboard up. */
export function keyboardComes(): void {
  clearTimeout(timer);
  timer = setTimeout(keyboardCame, COMES_WITHIN_MS);
}

/** Whether the page's way to its end waits for the keyboard: it is taken then, the latest one. */
export function waitsForKeyboard(go: () => void): boolean {
  if (timer === undefined) return false;
  owed = go;
  return true;
}

/** The page knows of the keyboard's room, or none came. Whether the page had its end to go to. */
export function keyboardCame(): boolean {
  clearTimeout(timer);
  timer = undefined;
  const go = owed;
  owed = undefined;
  go?.();
  return go !== undefined;
}
