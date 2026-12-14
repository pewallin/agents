import { describe, expect, it } from "vitest";
import { drawnFrom, earlierFrom, trimmedFrom } from "./drawn-turns";

describe("drawn turns", () => {
  it("draws the latest batch of a long conversation and all of a short one", () => {
    expect(drawnFrom(600, null, 40)).toBe(560);
    expect(drawnFrom(12, null, 40)).toBe(0);
  });

  it("holds where the reader took it while turns arrive", () => {
    expect(drawnFrom(601, 560, 40)).toBe(560);
    expect(drawnFrom(700, 520, 40)).toBe(520);
  });

  it("starts from the latest turns again in a conversation that got shorter", () => {
    expect(drawnFrom(30, 560, 40)).toBe(0);
    expect(drawnFrom(100, 560, 40)).toBe(60);
  });

  it("steps up a batch at a time, down to the first turn", () => {
    expect(earlierFrom(560, 40)).toBe(520);
    expect(earlierFrom(25, 40)).toBe(0);
  });

  it("goes back to the latest batch at the end only once a batch and a half are drawn", () => {
    expect(trimmedFrom(600, 560, 40)).toBeNull();
    expect(trimmedFrom(600, 540, 40)).toBeNull();
    expect(trimmedFrom(600, 539, 40)).toBe(560);
    expect(trimmedFrom(600, 0, 40)).toBe(560);
  });
});
