import { describe, expect, it } from "vitest";
import { durationMs } from "./soft-moves";

describe("Soft moves", () => {
  it("reads the duration token whether the style sheet writes it in ms or in s", () => {
    expect(durationMs("120ms")).toBe(120);
    expect(durationMs(" .12s")).toBe(120);
    expect(durationMs("")).toBeUndefined();
  });
});
