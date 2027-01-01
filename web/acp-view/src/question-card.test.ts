import { describe, expect, it } from "vitest";
import { thumbPicks } from "./question-card";
import { lastEmoji } from "./reactions";

const ask = (labels: string[], recommended?: number) => ({ text: "Which?", choices: labels.map((label) => ({ label })), ...(recommended !== undefined ? { recommended } : {}) });

describe("a thumb on a question", () => {
  it("is yes or no where those are the choices, in any order", () => {
    expect(thumbPicks([ask(["Yes", "No"])], true)).toEqual([[0]]);
    expect(thumbPicks([ask(["Nej, vänta", "Ja, nu"], 0)], true)).toEqual([[1]]);
    expect(thumbPicks([ask(["Yes", "No"])], false)).toEqual([[1]]);
  });
  it("takes what is recommended when every question has that, and nothing else", () => {
    expect(thumbPicks([ask(["A", "B"], 1), ask(["C", "D"], 0)], true)).toEqual([[1], [0]]);
    expect(thumbPicks([ask(["A", "B"], 1), ask(["C", "D"])], true)).toBeUndefined();
    expect(thumbPicks([ask(["A", "B"], 1)], false)).toBeUndefined();
  });
  it("never answers what cannot be undone", () => {
    expect(thumbPicks([ask(["Yes", "No"], 0)], true, true)).toBeUndefined();
  });
});

describe("an emoji from a keyboard", () => {
  it("is its last sign, and never words", () => {
    expect([lastEmoji("👍"), lastEmoji("a🎉"), lastEmoji("👩‍💻"), lastEmoji("hej"), lastEmoji("")]).toEqual(["👍", "🎉", "👩‍💻", undefined, undefined]);
  });
});
