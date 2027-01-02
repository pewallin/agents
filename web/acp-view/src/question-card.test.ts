import { describe, expect, it } from "vitest";
import { marksAfter, thumbPicks } from "./question-card";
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

describe("a press on a choice", () => {
  const two = [ask(["A", "B"]), ask(["C", "D"])];
  it("answers one question at once", () => {
    expect(marksAfter([two[0]], [[]], 0, 1)).toEqual({ marked: [[1]], answers: true });
  });
  it("answers several with the last of them, in any order, and changes one until then", () => {
    const first = marksAfter(two, [[], []], 1, 0);
    expect(first).toEqual({ marked: [[], [0]], answers: false });
    const changed = marksAfter(two, first.marked, 1, 1);
    expect(changed).toEqual({ marked: [[], [1]], answers: false });
    expect(marksAfter(two, changed.marked, 0, 0)).toEqual({ marked: [[0], [1]], answers: true });
  });
  it("never answers by itself where a question takes several answers", () => {
    const many = [{ ...two[0], multi: true as const }, two[1]];
    const marked = marksAfter(many, [[0], [1]], 0, 1);
    expect(marked).toEqual({ marked: [[0, 1], [1]], answers: false });
    expect(marksAfter(many, marked.marked, 0, 0).marked).toEqual([[1], [1]]);
  });
});
