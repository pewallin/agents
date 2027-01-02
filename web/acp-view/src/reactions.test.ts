import { describe, expect, it } from "vitest";
import { cardPlace } from "./reactions";

describe("the card of a held message", () => {
  const card = { width: 300, height: 160 };
  const page = { width: 375, top: 100, bottom: 667 };
  it("stands over the finger, clear of it, and whole within the page's sides", () => {
    expect(cardPlace({ x: 190, y: 400 }, card, page)).toEqual({ left: 40, top: 220 });
    expect(cardPlace({ x: 30, y: 400 }, card, page).left).toBe(8);
    expect(cardPlace({ x: 360, y: 400 }, card, page).left).toBe(67);
  });
  it("stands under a message whose reaction was pressed, over it where the page ends", () => {
    expect(cardPlace({ x: 190, y: 400, byButton: true }, card, page).top).toBe(420);
    expect(cardPlace({ x: 190, y: 600, byButton: true }, card, page).top).toBe(420);
  });
  it("stands under a finger near the top, and never outside the page", () => {
    expect(cardPlace({ x: 190, y: 150 }, card, page).top).toBe(170);
    expect(cardPlace({ x: 190, y: 250 }, card, { ...page, bottom: 300 }).top).toBe(132);
  });
});
