// On the phone the app moves the lines up with the keyboard, to the frame, and tells the page of
// the keyboard's room a moment later. The field grows as it is tapped, and a page that went to its
// end for that before it knew of the keyboard took the lines back down where they had come from:
// up, down and up again, with their end blank for a frame (measured 2026-12-31: 56 pt in one
// frame). So a page that follows its end waits for the keyboard and goes there once.

/** Longer than the app takes to tell of it. With a keyboard of its own the phone never does. */
const COMES_WITHIN_MS = 600;

let timer: ReturnType<typeof setTimeout> | undefined;
let owed: (() => void) | undefined;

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
