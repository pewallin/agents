import { describe, expect, it, vi } from "vitest";
import { fingerDown } from "./scroll-hand";

describe("a finger on the page", () => {
  const touch = (type: string, touches: number) => Object.assign(new Event(type), { touches: { length: touches } });

  it("is heard of as it leaves, also from a line that is gone from the page, a frame later", () => {
    const frames: (() => void)[] = [];
    vi.stubGlobal("requestAnimationFrame", (done: () => void) => frames.push(done));
    const told: boolean[] = [];
    const line = new EventTarget();
    const other = new EventTarget();
    fingerDown({ target: line }, (down) => told.push(down));
    fingerDown({ target: other }, (down) => told.push(down));
    other.dispatchEvent(touch("touchend", 1));
    expect(frames).toHaveLength(0);
    line.dispatchEvent(touch("touchend", 0));
    expect(told).toEqual([true, true]);
    frames.splice(0).forEach((done) => done());
    expect(told).toEqual([true, true, false]);
    // Down again before that frame: it never left.
    fingerDown({ target: line }, (down) => told.push(down));
    line.dispatchEvent(touch("touchcancel", 0));
    fingerDown({ target: line }, (down) => told.push(down));
    frames.splice(0).forEach((done) => done());
    expect(told).toEqual([true, true, false, true, true]);
    vi.unstubAllGlobals();
  });
});
