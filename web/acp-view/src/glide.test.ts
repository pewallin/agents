import { describe, expect, it } from "vitest";
import { awayFromPlace, firstStill, shownOf, sinksMost, slide, springAt } from "./glide";

describe("Gliding to a new place", () => {
  it("slides evenly, never past its place, and is there in well under a second", () => {
    const steps = slide(370, 0);
    expect(steps[0]).toBe(370);
    expect(steps.at(-1)).toBe(0);
    expect(steps.length).toBeLessThan(100);
    const moves = steps.slice(1).map((x, index) => steps[index] - x);
    expect(Math.min(...moves)).toBeGreaterThanOrEqual(0);
    // No step stands out from the one before it: that is what reads as choppy.
    expect(Math.max(...moves.slice(1).map((move, index) => Math.abs(move - moves[index])))).toBeLessThan(6);
  });

  it("cuts a text at the line it comes up from behind, and a ground to its own width with a round foot", () => {
    expect(shownOf(22, "")).toBe("inset(-100vmax -100vmax 22.00px)");
    expect(shownOf(22, "14px")).toBe("inset(-100vmax 0 22.00px round 0 0 14px 14px)");
  });

  it("keeps its speed when more comes on the way", () => {
    const { x, v } = springAt(100, 0, 120);
    expect(v).toBeLessThan(0);
    const onwards = slide(x + 22, v);
    const speed = (onwards[1] - onwards[0]) / (1000 / 120);
    expect(speed).toBeCloseTo(v, 1);
  });

  it("starts each row where it showed, and brings a new one along with the row above it", () => {
    const before = new Map([["a", 100], ["b", 300]]);
    const rows = [{ row: "a", top: 20 }, { row: "b", top: 220 }, { row: "new", top: 400 }];
    expect(awayFromPlace(rows, before, () => undefined)).toEqual([{ x: 80, v: 0 }, { x: 80, v: 0 }, { x: 80, v: 0 }]);
    // On its way already, 30 from the place it had.
    expect(awayFromPlace(rows, before, () => ({ x: 30, v: -1 }))?.[0]).toEqual({ x: 110, v: -1 });
  });

  it("leaves a line that stands still where it is, in front of what comes above it", () => {
    const before = new Map([["a", 100], ["working", 500]]);
    const away = awayFromPlace([{ row: "a", top: 20 }, { row: "new", top: 420 }, { row: "working", top: 500 }], before, () => undefined)!;
    expect(away.map(({ x }) => x)).toEqual([80, 80, 0]);
    expect(firstStill(away)).toBe(2);
    expect(firstStill([{ x: 80, v: 0 }, { x: 80, v: 0 }])).toBe(2);
  });

  it("shows what the user sends at its place at once, and moves what is above it up from behind it", () => {
    const before = new Map([["a", 100], ["b", 400]]);
    const away = awayFromPlace([{ row: "a", top: 40 }, { row: "b", top: 340 }, { row: "mine", top: 440, sent: true }, { row: "working", top: 500 }], before, () => undefined)!;
    expect(away.map(({ x }) => x)).toEqual([60, 60, 0, 0]);
    expect(firstStill(away)).toBe(2);
    // Once it is there it moves as every other row.
    expect(awayFromPlace([{ row: "mine", top: 400, sent: true }], new Map([["mine", 440]]), () => undefined)).toEqual([{ x: 40, v: 0 }]);
  });

  it("goes on with a slide as the field gets lower, and leaves what stood still at its new place", () => {
    const before = new Map([["a", 184], ["mine", 426]]);
    const inFlight = (row: string) => (row === "a" ? { x: 159, v: 0 } : undefined);
    expect(awayFromPlace([{ row: "a", top: 206 }, { row: "mine", top: 448 }], before, inFlight, true)!.map(({ x }) => x)).toEqual([137, 0]);
  });

  it("does not slide in another page", () => {
    expect(awayFromPlace([{ row: "x", top: 0 }], new Map([["a", 100]]), () => undefined)).toBeNull();
    expect(awayFromPlace([{ row: "x", top: 0, sent: true }], new Map([["a", 100]]), () => undefined)).toBeNull();
  });
});

describe("nothing sinks as the user sends", () => {
  const before = new Map([["post", 200], ["working", 500]]);
  it("says how far the field's shrinking would lower what was in sight, and nothing when the message takes more", () => {
    // The page's end comes 180 px lower: the message takes less room than the field gave back.
    expect(sinksMost([{ row: "post", top: 200 }, { row: "sent", top: 400 }], before, 180)).toBe(180);
    expect(sinksMost([{ row: "post", top: 200 }, { row: "sent", top: 400 }], before, -114)).toBe(0);
  });
  it("keeps the Working row under the message from sinking too", () => {
    expect(sinksMost([{ row: "post", top: 200 }, { row: "sent", top: 500 }, { row: "working", top: 722 }], before, -100)).toBe(122);
  });
});
