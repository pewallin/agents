import { describe, expect, it } from "vitest";
import { afterRest, isSlim } from "./field-form";

const nothing = { text: false, files: false, dictating: false };

describe("the field's form", () => {
  it("is one row on a phone until it is written in, whatever the height", () => {
    const phone = { finger: true, lowPane: false, open: false, holds: nothing };
    expect(isSlim(phone)).toBe(true);
    expect(isSlim({ ...phone, open: true })).toBe(false);
    expect(isSlim({ ...phone, holds: { ...nothing, text: true } })).toBe(false);
    expect(isSlim({ ...phone, holds: { ...nothing, files: true } })).toBe(false);
    expect(isSlim({ ...phone, holds: { ...nothing, dictating: true } })).toBe(false);
  });

  it("follows the pane's height alone on a computer: neither a click nor text opens it", () => {
    const pane = { finger: false, lowPane: true, open: true, holds: { ...nothing, text: true } };
    expect(isSlim(pane)).toBe(true);
    expect(isSlim({ ...pane, lowPane: false, open: false, holds: nothing })).toBe(false);
  });

  it("closes on a phone only once nothing holds it: no focus, no finger, no open choice, nothing in it", () => {
    const rested = { focused: false, touched: false, choosing: false, holds: nothing };
    expect(afterRest(rested)).toBe("close");
    expect(afterRest({ ...rested, focused: true })).toBe("stay");
    expect(afterRest({ ...rested, touched: true })).toBe("wait");
    expect(afterRest({ ...rested, choosing: true })).toBe("wait");
    expect(afterRest({ ...rested, holds: { ...nothing, text: true } })).toBe("keep");
  });
});
