// A question's answers: what an agent may give, and how an answer's words name one.

import { describe, expect, it } from "vitest";
import { answerText, askedInFull, askedLine, choiceOf, picksOf, readAsked, type Asked } from "./asked.js";

const two = (extra: Record<string, unknown> = {}) => ({ question: "How should it be released?", choices: ["Now: everyone gets it", "Wait"], ...extra });
const errorOf = (given: unknown) => readAsked(given).error ?? "";

describe("what an agent asks", () => {
  it("reads a label and what it means, and only the first colon with a space parts them", () => {
    expect(choiceOf("Now: at 10:30: for all")).toEqual({ label: "Now", detail: "at 10:30: for all" });
    expect(choiceOf("At 10:30")).toEqual({ label: "At 10:30" });
  });

  it("takes the recommendation by number, from 1, or by label", () => {
    expect(readAsked([two({ recommended: 2 })]).questions?.[0].recommended).toBe(1);
    expect(readAsked([two({ recommended: "now" })]).questions?.[0].recommended).toBe(0);
    for (const recommended of [0, 3, "Later"]) expect(errorOf([two({ recommended })])).toContain("1 to 2");
  });

  it("refuses what the page has no room for, and says which and how long", () => {
    expect(errorOf([])).toContain("list");
    expect(errorOf(Array.from({ length: 5 }, () => two()))).toContain("you gave 5");
    expect(errorOf([{ question: "Ok?", choices: ["Yes"] }])).toContain("1 choices");
    expect(errorOf([two(), { choices: ["a", "b"] }])).toContain("Question 2 has no question");
    expect(errorOf([{ question: "x".repeat(201), choices: ["a", "b"] }])).toContain("201 characters");
    expect(errorOf([{ question: "Ok?", choices: ["x".repeat(61), "b"] }])).toContain("61 characters");
    expect(errorOf([{ question: "Ok?", choices: [{ label: "a", detail: "x".repeat(141) }, "b"] }])).toContain("141 characters");
    expect(errorOf([{ question: "Ok?", choices: ["Yes", "yes."] }])).toContain("twice");
    expect(errorOf("nonsense")).toContain("list");
  });
});

describe("what an answer's words name", () => {
  const one: Asked[] = [{ text: "Release?", choices: [{ label: "Now" }, { label: "Wait" }] }];
  const several: Asked[] = [...one, { text: "To whom?", choices: [{ label: "Team" }, { label: "All" }, { label: "Me" }], multi: true }];

  it("a label or its letter, in any case; anything else is the user's own words", () => {
    for (const said of ["Now", " now. ", "A", "a"]) expect(picksOf(one, said)).toEqual([[0]]);
    for (const said of ["c", "Now, but not on the phone", "", undefined]) expect(picksOf(one, said)).toBeUndefined();
    expect(picksOf(undefined, "Now")).toBeUndefined();
  });

  it("every pick comes back from the words it is sent as", () => {
    for (const picks of [[[0], [1]], [[1], [0, 2]]]) expect(picksOf(several, answerText(several, picks))).toEqual(picks);
    expect(answerText(one, [[1]])).toBe("Wait");
    expect(picksOf(several, "1. Now")).toBeUndefined();
    expect(picksOf(several, "2. Team\n1. Now")).toBeUndefined();
  });

  it("is said in one line where a row has one, and in full to its agent", () => {
    expect(askedLine(several)).toBe("Release? (+1)");
    expect(askedInFull(several)).toBe("1. Release? 2. To whom?");
  });
});
