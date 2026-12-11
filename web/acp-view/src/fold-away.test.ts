import { afterEach, describe, expect, it, vi } from "vitest";
import { foldAway } from "./fold-away";

function fakeRow() {
  const classes = new Set<string>(["record-item"]);
  const listeners: Array<(event: { target: unknown }) => void> = [];
  const row = {
    style: {} as Record<string, string>,
    offsetHeight: 23,
    isConnected: true,
    parentElement: {},
    classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name), contains: (name: string) => classes.has(name) },
    addEventListener: (_: string, listener: (event: { target: unknown }) => void) => listeners.push(listener),
    end: () => listeners.forEach((listener) => listener({ target: row })),
    classes,
  };
  const button = { closest: () => row } as unknown as HTMLElement;
  return { row, button };
}

describe("a line that goes folds shut", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("folds its height and gap to nothing, then acts once, and opens again if it is still there", () => {
    vi.useFakeTimers();
    vi.stubGlobal("getComputedStyle", () => ({ rowGap: "14px" }));
    const { row, button } = fakeRow();
    const then = vi.fn();
    foldAway(button, then, { reduce: () => false });
    expect(row.classes.has("folding")).toBe(true);
    expect(row.style).toMatchObject({ height: "0px", marginTop: "-14px" });
    expect(then).not.toHaveBeenCalled();
    foldAway(button, then, { reduce: () => false });
    row.end();
    vi.advanceTimersByTime(200);
    expect(then).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(4000);
    expect(row.classes.has("folding")).toBe(false);
    expect(row.style).toMatchObject({ height: "", marginTop: "" });
  });

  it("acts at once when motion is reduced", () => {
    const { row, button } = fakeRow();
    const then = vi.fn();
    foldAway(button, then, { reduce: () => true });
    expect(then).toHaveBeenCalledTimes(1);
    expect(row.classes.has("folding")).toBe(false);
  });
});
