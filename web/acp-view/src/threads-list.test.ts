import { describe, expect, it } from "vitest";
import { rowsFromListing, shortAge, splitRows, threadSections, type RowMark, type ThreadRow } from "./threads-list";

describe("the Threads tab's rows", () => {
  it("reads the host's listing in the rows' words when the app does not feed the page", () => {
    const list = rowsFromListing({ name: "Shop", threads: [
      { task: "a", title: "A", state: "needs-you", updatedAt: "2026-11-28T10:00:00Z", line: "Which bucket?", pane: "%1" },
      { task: "b", title: "", state: "done", updatedAt: "2026-11-28T10:00:00Z", pane: "%2" },
      { task: "c", title: "C", state: "resolved", resolvedAt: "2026-11-28T11:00:00Z", pane: "%3" },
    ] }, "/p");
    expect(list.threads.map((row) => row.mark)).toEqual(["waits", "idle", "resolved"]);
    expect(list.threads[1].title).toBe("b");
    const marks = rowsFromListing({ name: "Shop", threads: [
      { task: "d", title: "D", state: "working", dead: { text: "No sign of life for 25 minutes." }, line: "Half way" },
      { task: "e", title: "E", state: "stopped", waits: { text: "CI of the release" } },
    ] }, "/p").threads;
    expect(marks.map((row) => [row.mark, row.line])).toEqual([["dead", "No sign of life for 25 minutes."], ["watches", "Waits for: CI of the release"]]);
    // A resolved thread has no tab to go to.
    expect(list.threads[2].pane).toBeUndefined();
    expect(splitRows(list.threads).resolved.map((row) => row.task)).toEqual(["c"]);
  });

  it("says a row's age as the app's rows do", () => {
    const now = Date.parse("2026-11-28T12:00:00Z");
    expect(shortAge("2026-11-28T11:59:40Z", now)).toBe("now");
    expect(shortAge("2026-11-28T11:55:00Z", now)).toBe("5m");
    expect(shortAge("2026-11-28T09:00:00Z", now)).toBe("3h");
    expect(shortAge("2026-11-26T12:00:00Z", now)).toBe("2d");
    expect(shortAge(undefined, now)).toBe("");
  });
});

describe("Threads in sections", () => {
  it("puts waiting and failed threads under Needs you, then Working and Idle, keeping the listing's order", () => {
    const row = (task: string, mark: RowMark): ThreadRow => ({ task, title: task, mark });
    expect(threadSections([row("a", "idle"), row("b", "working"), row("c", "failed"), row("d", "waits"), row("e", "idle")]).map((section) => [section.name, section.rows.map((r) => r.task)]))
      .toEqual([["Needs you", ["c", "d"]], ["Working", ["b"]], ["Idle", ["a", "e"]]]);
    expect(threadSections([row("a", "idle")]).map((section) => section.name)).toEqual(["Idle"]);
  });

  it("orders Needs you and Idle by the age their rows show, newest first, and leaves Working in the listing's order", () => {
    const row = (task: string, mark: RowMark, at?: string): ThreadRow => ({ task, title: task, mark, ...(at ? { at } : {}) });
    const sections = threadSections([
      row("a", "idle", "2026-12-11T14:50:00Z"),
      row("b", "working", "2026-12-11T15:10:00Z"),
      row("c", "idle", "2026-12-10T21:00:00Z"),
      row("d", "waits", "2026-12-11T14:00:00Z"),
      row("e", "working", "2026-12-11T15:18:00Z"),
      row("f", "idle", "2026-12-11T15:13:00Z"),
      row("g", "failed", "2026-12-11T15:00:00Z"),
      row("h", "watches"),
      row("i", "dead", "2026-12-11T14:52:00Z"),
    ]);
    expect(sections.map((section) => [section.name, section.rows.map((r) => r.task)]))
      .toEqual([["Needs you", ["g", "d"]], ["Working", ["b", "e"]], ["Idle", ["f", "i", "a", "c", "h"]]]);
  });
});
