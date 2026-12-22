import { describe, expect, it } from "vitest";
import { endRoom } from "./end-room";

const box = new Set(["f"]);

describe("the room a failure's box had, once it is a line", () => {
  it("stays at the page's end until what comes next has filled it", () => {
    const held = endRoom(undefined, { was: 900, boxes: box, past: ["f"], filled: 827 });
    expect(held).toBe(900);
    // The turn's Working row comes into it; then its post reaches past it.
    expect(endRoom(held, { was: 900, boxes: new Set(), past: ["f"], filled: 865 })).toBe(900);
    expect(endRoom(held, { was: 900, boxes: new Set(), past: ["f"], filled: 940 })).toBeUndefined();
  });

  it("is not kept for a failure that was a line when the page opened", () => {
    expect(endRoom(undefined, { was: 0, boxes: new Set(), past: ["f"], filled: 827 })).toBeUndefined();
  });

  it("is not kept while the failure stands", () => {
    expect(endRoom(undefined, { was: 900, boxes: box, past: [], filled: 900 })).toBeUndefined();
  });
});
