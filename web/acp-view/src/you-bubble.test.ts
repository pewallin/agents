import { describe, expect, it } from "vitest";
import { foldScroll, youFold } from "./you-bubble";

describe("a long message of yours", () => {
  it("folds to six lines, once it is more than a line or two longer", () => {
    expect(youFold(6 * 20, 20)).toEqual({ folds: false, limit: 120 });
    expect(youFold(7 * 20, 20)).toEqual({ folds: false, limit: 120 });
    expect(youFold(8 * 20, 20)).toEqual({ folds: true, limit: 120 });
  });

  it("never stands taller than 400px folded", () => {
    expect(youFold(2000, 80)).toEqual({ folds: true, limit: 400 });
  });

  it("keeps its top where it is while the top is in view", () => {
    expect(foldScroll({ top: 200, toggle: 340 }, { top: 200, toggle: 900 }, 50)).toBe(0);
    expect(foldScroll({ top: 200, toggle: 900 }, { top: 200, toggle: 340 }, 50)).toBe(0);
  });

  it("keeps the toggle and what follows where they are when it is folded from below its top", () => {
    expect(foldScroll({ top: -500, toggle: 300 }, { top: -500, toggle: -360 }, 50)).toBe(-660);
  });
});
