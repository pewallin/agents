import { describe, expect, it } from "vitest";
import { askPlaces, PointerMoves, type AskPlace } from "./ask-hold.js";

describe("a resting pointer", () => {
  it("has not moved by the moves a layout makes the browser send", () => {
    const moves = new PointerMoves();
    expect(moves.note({ x: 10, y: 10 })).toBe(false);
    expect(moves.note({ x: 10, y: 10 })).toBe(false);
    expect(moves.count).toBe(0);
    expect(moves.note({ x: 10, y: 11 })).toBe(true);
    expect(moves.count).toBe(1);
  });

  it("is a finger's each time it comes down, also in the same place", () => {
    const moves = new PointerMoves();
    expect(moves.note({ x: 10, y: 10 }, true)).toBe(true);
    expect(moves.note({ x: 10, y: 10 }, true)).toBe(true);
    expect(moves.count).toBe(2);
  });
});

describe("a permission card's place", () => {
  const heights = new Map([["a", 219], ["b", 205]]);
  const both: AskPlace[] = [{ id: "a" }, { id: "b" }];

  it("is kept when the card is answered under the pointer, so the next card stays where it is", () => {
    const places = askPlaces(both, ["b"], true, heights);
    expect(places).toEqual([{ id: "a", held: 219 }, { id: "b" }]);
    expect(askPlaces(places, ["b", "c"], true, heights)).toEqual([{ id: "a", held: 219 }, { id: "b" }, { id: "c" }]);
  });

  it("is given up at once when the pointer is elsewhere", () => {
    expect(askPlaces(both, ["b"], false, heights)).toEqual([{ id: "b" }]);
  });

  it("is given up when the pointer leaves the cards", () => {
    const held = askPlaces(both, ["b"], true, heights);
    expect(askPlaces(held, ["b"], false, heights)).toEqual([{ id: "b" }]);
  });

  it("takes a new card above the one the pointer rests in, where there is space", () => {
    const heldAll = askPlaces(both, [], true, heights);
    const places = askPlaces(heldAll, ["c"], true, heights, "b");
    expect(places).toEqual([{ id: "c", room: 219 }, { id: "b", held: 205 }]);
    // Under the pointer is never a place for one.
    expect(askPlaces([{ id: "a", held: 219 }], ["c"], true, heights, "a")).toEqual([{ id: "a", held: 219 }, { id: "c" }]);
    expect(askPlaces(places, ["c"], false, heights)).toEqual([{ id: "c" }]);
  });

  it("stays the same list when nothing changed", () => {
    expect(askPlaces(both, ["a", "b"], true, heights)).toBe(both);
  });
});
