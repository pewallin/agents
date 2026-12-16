import { describe, expect, it } from "vitest";
import { followSent, followsAfterScroll, keepAtEnd, type PageFollow, type ScrollBox } from "./page-follow";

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

  it("sends with no page drawn yet without failing, and follows once one is", () => {
    const follow: PageFollow = { atEnd: false };
    followSent(follow, null);
    expect(follow.atEnd).toBe(true);
  });
});
