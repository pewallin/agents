import { describe, expect, it } from "vitest";
import { followSent, followsAfterScroll, glidesToEnd, isPastEnd, keepAtEnd, wayDown, wayDownTo, type PageFollow, type ScrollBox } from "./page-follow";

/** A page 3000 high in a box 500 high, scrolled to `top`. */
const page = (top: number, height = 3000): ScrollBox => ({ scrollTop: top, scrollHeight: height, clientHeight: 500 });

describe("page follow", () => {
  it("stops following the moment the user scrolls up, and follows again at the very end", () => {
    expect(followsAfterScroll(true, page(2490), 2500, false)).toBe(false);
    expect(followsAfterScroll(false, page(2400), 2300, false)).toBe(false);
    expect(followsAfterScroll(false, page(2499), 2400, false)).toBe(true);
    // The page grew or shrank under the reader: its move, not theirs.
    expect(followsAfterScroll(true, page(2400), 2500, true)).toBe(true);
  });

  it("leaves a page pulled past its end alone, and follows again as it springs back", () => {
    const follow: PageFollow = { atEnd: true };
    const box = page(2560);
    expect(isPastEnd(box)).toBe(true);
    // The agent writes meanwhile: the page stays under the finger.
    box.scrollHeight = 3024;
    keepAtEnd(follow, box);
    expect(box.scrollTop).toBe(2560);
    // Let go, it springs back to an end that has moved on: still following, and brought there.
    box.scrollTop = 2510;
    follow.atEnd = followsAfterScroll(follow.atEnd, box, 2560, false);
    expect(follow.atEnd).toBe(true);
    keepAtEnd(follow, box);
    expect(box.scrollTop).toBe(3024);
    // With the finger still on it, the way up is the user's.
    expect(followsAfterScroll(true, page(2400), 2560, false, true)).toBe(false);
  });

  it("moves nothing under a finger, and lets the way up go on while an agent writes", () => {
    const follow: PageFollow = { atEnd: true, touched: true };
    const box = page(2500, 3024);
    keepAtEnd(follow, box);
    expect(box.scrollTop).toBe(2500);
    // The page grew in the same moment: a few points up are the reader's all the same.
    follow.atEnd = followsAfterScroll(follow.atEnd, page(2495, 3024), 2500, true, true);
    expect(follow.atEnd).toBe(false);
    // Still at the end as the finger leaves: what came is followed.
    const rests: PageFollow = { atEnd: true, touched: false };
    keepAtEnd(rests, box);
    expect(box.scrollTop).toBe(3024);
  });

  it("lets the system alone spring it back: no slide and no scroll of its own on the way", () => {
    const follow: PageFollow = { atEnd: true };
    let writes = 0;
    let top = 2560;
    const box: ScrollBox = { get scrollTop() { return top; }, set scrollTop(to) { writes += 1; top = to; }, scrollHeight: 3000, clientHeight: 500 };
    for (top of [2633, 2566, 2537, 2510, 2502]) {
      expect(glidesToEnd(follow, box)).toBe(false);
      keepAtEnd(follow, box);
    }
    for (top of [2501, 2500]) keepAtEnd(follow, box);
    expect(writes).toBe(0);
    // Back at its end, what comes glides in as before; not with a finger on the page.
    expect(glidesToEnd(follow, box)).toBe(true);
    expect(glidesToEnd({ atEnd: true, touched: true }, box)).toBe(false);
  });

  it("brings a page read higher up to its end when the user sends, and keeps following it", () => {
    const follow: PageFollow = { atEnd: true };
    let box = page(2500);
    // Read higher up: following is off, and what grows leaves the page where it is.
    box.scrollTop = 800;
    follow.atEnd = followsAfterScroll(follow.atEnd, box, 2500, false);
    expect(follow.atEnd).toBe(false);
    keepAtEnd(follow, box);
    expect(box.scrollTop).toBe(800);
    // Sent from there: at the end at once.
    followSent(follow, box);
    expect(follow.atEnd).toBe(true);
    expect(box.scrollTop).toBe(box.scrollHeight);
    // The scroll that jump makes (clamped to the end) keeps following.
    box = page(2500);
    follow.atEnd = followsAfterScroll(follow.atEnd, box, 800, false);
    expect(follow.atEnd).toBe(true);
    // The message and the reply grow the page: it stays at its end.
    box = page(2500, 3400);
    keepAtEnd(follow, box);
    expect(box.scrollTop).toBe(3400);
  });

  it("holds a long post at its first line instead of sweeping to its end", () => {
    // At the end of a page 3000 high; a post 2000 high arrives at 2900 (the page is now 4900).
    const follow: PageFollow = { atEnd: true };
    const box = page(2500, 4900);
    keepAtEnd(follow, box, 2900);
    expect(box.scrollTop).toBe(2900 - 16);
    expect(follow.atEnd).toBe(false);
    // What comes after it leaves the page where the reader is.
    box.scrollHeight = 5200;
    keepAtEnd(follow, box, 2900);
    expect(box.scrollTop).toBe(2884);
    // Read down to the very end: following again, and the post above no longer holds it.
    box.scrollTop = 4700;
    follow.atEnd = followsAfterScroll(follow.atEnd, box, 4600, false);
    expect(follow.atEnd).toBe(true);
    box.scrollHeight = 5400;
    keepAtEnd(follow, box, 2900);
    expect(box.scrollTop).toBe(5400);
  });

  it("follows a post that fits the page to the end", () => {
    const follow: PageFollow = { atEnd: true };
    const box = page(2500, 3300);
    keepAtEnd(follow, box, 2900);
    expect(box.scrollTop).toBe(3300);
    expect(follow.atEnd).toBe(true);
  });

  it("sends with no page drawn yet without failing, and follows once one is", () => {
    const follow: PageFollow = { atEnd: false };
    followSent(follow, null);
    expect(follow.atEnd).toBe(true);
  });
});

describe("the arrow to the latest message", () => {
  it("shows once the end is more than a third of a page away", () => {
    expect(wayDown(page(2500), null).shows).toBe(false);
    expect(wayDown(page(2340), null).shows).toBe(false);
    expect(wayDown(page(2330), null)).toEqual({ shows: true, question: false });
    // A page that fits, and one pulled past its end.
    expect(wayDown(page(0, 400), null).shows).toBe(false);
    expect(wayDown(page(2560), null).shows).toBe(false);
  });

  it("tells of a question below, and stops at its first line", () => {
    expect(wayDown(page(1000), 1900)).toEqual({ shows: true, question: true });
    expect(wayDown(page(2400), 2950).question).toBe(false);
    expect(wayDownTo(page(1000), 1900)).toBe(1884);
    expect(wayDownTo(page(1000), 1900, 100)).toBe(1784);
    // One near the end: the page goes no further than its end.
    expect(wayDownTo(page(1000), 2900)).toBe(2500);
    expect(wayDownTo(page(1000), null)).toBe(2500);
  });
});
