import { describe, expect, it } from "vitest";
import { compactAt, makePageSize, PAGE_HEIGHT, RESIZE_REST } from "./fold";

function page(height: number) {
  let current = height;
  let busy = false;
  let resized = () => {};
  let pending: (() => void) | null = null;
  const size = makePageSize({
    height: () => current,
    onResize: (listener) => { resized = listener; },
    busy: () => busy,
    after: (ms, run) => { expect(ms).toBe(RESIZE_REST); pending = run; return run; },
    cancel: () => { pending = null; },
  });
  return {
    size,
    resize: (value: number) => { current = value; resized(); },
    rest: () => { const run = pending; pending = null; run?.(); },
    write: (value: boolean) => { busy = value; },
    waits: () => pending !== null,
  };
}

describe("what a page shows by its pane's height", () => {
  it("is compact in a low pane and whole in a tall one, from the first frame", () => {
    expect(page(700).size.getState().compact).toBe(false);
    expect(page(300).size.getState().compact).toBe(true);
    // No size yet is no reason to be compact.
    expect(page(0).size.getState().compact).toBe(false);
  });

  it("keeps what it shows between the two heights", () => {
    const between = (PAGE_HEIGHT.low + PAGE_HEIGHT.tall) / 2;
    expect(compactAt(between, true)).toBe(true);
    expect(compactAt(between, false)).toBe(false);
  });

  it("changes nothing while the pane is dragged, and once when it rests", () => {
    const pane = page(700);
    for (const height of [600, 450, 330, 250]) {
      pane.resize(height);
      expect(pane.size.getState().compact).toBe(false);
    }
    pane.rest();
    expect(pane.size.getState().compact).toBe(true);
  });

  it("waits with the change while something is being written", () => {
    const pane = page(700);
    pane.write(true);
    pane.resize(250);
    pane.rest();
    expect(pane.size.getState().compact).toBe(false);
    expect(pane.waits()).toBe(true);
    pane.write(false);
    pane.rest();
    expect(pane.size.getState().compact).toBe(true);
  });

  it("does not change for a pane that came back to its size meanwhile", () => {
    const pane = page(700);
    pane.resize(250);
    pane.resize(700);
    pane.rest();
    expect(pane.size.getState().compact).toBe(false);
  });
});
