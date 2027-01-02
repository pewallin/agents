import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keyboardCame, keyboardComes, keyboardTakesLines, keyboardTold, waitsForKeyboard } from "./keyboard-wait";

describe("a page at its end as the phone's keyboard comes", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { keyboardCame(); vi.useRealTimers(); });

  it("goes there once, when it knows of the keyboard", () => {
    const went: string[] = [];
    keyboardComes();
    expect(waitsForKeyboard(() => went.push("the field grew"))).toBe(true);
    expect(waitsForKeyboard(() => went.push("the lines moved"))).toBe(true);
    expect(went).toEqual([]);
    expect(keyboardCame()).toBe(true);
    expect(went).toEqual(["the lines moved"]);
    expect(waitsForKeyboard(() => {})).toBe(false);
  });

  it("goes there without one when none comes", () => {
    const went: string[] = [];
    keyboardComes();
    waitsForKeyboard(() => went.push("the field grew"));
    vi.advanceTimersByTime(600);
    expect(went).toEqual(["the field grew"]);
  });

  it("leaves the lines to the app while the keyboard comes up, also when the field is measured after it", () => {
    vi.advanceTimersByTime(1000);
    keyboardComes();
    expect(keyboardTakesLines()).toBe(false);
    expect(keyboardTold(0, 262)).toBe(false);
    expect(keyboardTakesLines()).toBe(true);
    vi.advanceTimersByTime(450);
    expect(keyboardTakesLines()).toBe(false);
    keyboardTold(262, 0);
    expect(keyboardTakesLines()).toBe(false);
  });

  it("does not wait otherwise", () => {
    expect(waitsForKeyboard(() => {})).toBe(false);
    expect(keyboardCame()).toBe(false);
  });
});
