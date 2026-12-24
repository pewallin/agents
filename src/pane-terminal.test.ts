import { closeSync, openSync } from "node:fs";
import { devNull } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { END_WITHIN_MS, endWithin, terminalGone, watchTerminal } from "./pane-terminal.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("the end of a pane's process", () => {
  it("comes in time, whatever its clean-up still waits for", () => {
    vi.useFakeTimers();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const late = vi.fn();
    endWithin(129, undefined, late);
    vi.advanceTimersByTime(END_WITHIN_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(late).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(129);
  });

  it("knows a descriptor that is gone, and watches nothing that is no terminal", () => {
    const fd = openSync(devNull, "w");
    vi.useFakeTimers();
    const gone = vi.fn();
    watchTerminal(gone, 10, fd);
    closeSync(fd);
    expect(terminalGone(fd)).toBe(true);
    vi.advanceTimersByTime(100);
    expect(gone).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
