import { describe, expect, it } from "vitest";
import { leavesWithFade } from "./said-leaving";

describe("what the agent said while it worked, leaving the page", () => {
  it("fades away when the turn ends and the page draws none of its texts", () => {
    expect(leavesWithFade(["a", "b"], () => false)).toBe(true);
  });

  it("does not fade when a text only moves, above the post that came in", () => {
    expect(leavesWithFade(["a", "b"], (id) => id === "b")).toBe(false);
  });

  it("leaves a row without said texts to go as it does", () => {
    expect(leavesWithFade([], () => false)).toBe(false);
  });
});
