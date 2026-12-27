import { describe, expect, it } from "vitest";
import { firstRows, foldIdle, heldSections, pageOf, placedSections, rowsFromListing, shortAge, splitRows, threadSections, timeGroups, type RowMark, type ThreadRow } from "./threads-list";

describe("the Threads tab's rows", () => {
  it("reads the host's listing in the rows' words when the app does not feed the page", () => {
    const list = rowsFromListing({ name: "Shop", threads: [
      { task: "a", title: "A", state: "needs-you", updatedAt: "2026-11-28T10:00:00Z", line: "Which bucket?", pane: "%1" },
      { task: "b", title: "", state: "done", updatedAt: "2026-11-28T10:00:00Z", pane: "%2" },
      { task: "c", title: "C", state: "resolved", resolvedAt: "2026-11-28T11:00:00Z", createdAt: "2026-11-27T09:00:00Z", pane: "%3" },
    ] }, "/p");
    expect(list.threads[2].startedAt).toBe("2026-11-27T09:00:00Z");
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
    // The agent of its latest turn, and the run that opens it.
    const agents = rowsFromListing({ name: "Shop", threads: [
      { task: "f", title: "F", state: "working", turnAgent: "codex", turnRun: "run-1" },
      { task: "g", title: "G", state: "stopped", turnAgent: "claude" },
      { task: "h", title: "H", state: "stopped" },
    ] }, "/p").threads;
    expect(agents.map((row) => [row.agent, row.run])).toEqual([["codex", "run-1"], ["claude", undefined], [undefined, undefined]]);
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

  it("orders Needs you and Idle by the age their rows show, newest first, and leaves Working in the listing's order without start times", () => {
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

describe("Threads in a fixed place and newest first", () => {
  const row = (task: string, mark: RowMark, at?: string, startedAt?: string): ThreadRow => ({ task, title: task, mark, ...(at ? { at } : {}), ...(startedAt ? { startedAt } : {}) });

  it("keeps Working in the order its threads started, whatever order the rows came in", () => {
    // The app's rows come by task name: b started first, a last, c without a start goes last.
    const working = threadSections([
      row("a", "working", "2026-12-13T13:00:00Z", "2026-12-13T12:00:00Z"),
      row("b", "working", "2026-12-13T13:05:00Z", "2026-12-13T09:00:00Z"),
      row("c", "working", "2026-12-13T13:06:00Z"),
      row("d", "working", "2026-12-13T12:59:00Z", "2026-12-13T10:00:00Z"),
    ])[0];
    expect(working.rows.map((r) => r.task)).toEqual(["b", "d", "a", "c"]);
  });

  it("folds Resolved newest first by its last change, not in the rows' order", () => {
    const { open, resolved } = splitRows([
      row("fa-firefox", "resolved", "2026-12-06T11:56:25Z"),
      row("gor-inloggning", "resolved", "2026-12-13T12:06:26Z"),
      row("open", "idle", "2026-12-13T13:00:00Z"),
      row("kartlagg", "resolved", "2026-12-05T13:54:14Z"),
      row("no-age", "resolved"),
      row("ratta-buggar", "resolved", "2026-12-13T12:05:58Z"),
    ]);
    expect(open.map((r) => r.task)).toEqual(["open"]);
    expect(resolved.map((r) => r.task)).toEqual(["gor-inloggning", "ratta-buggar", "fa-firefox", "kartlagg", "no-age"]);
  });
});

describe("Threads held under the pointer", () => {
  const row = (task: string, mark: RowMark, at?: string): ThreadRow => ({ task, title: task, mark, ...(at ? { at } : {}) });
  const names = (sections: Array<{ name: string; rows: ThreadRow[] }>) => sections.map((section) => [section.name, section.rows.map((r) => r.task)]);

  it("keeps every row where it was drawn, with its new mark, while the pointer is over the list", () => {
    const before = threadSections([row("a", "working"), row("b", "working"), row("c", "idle", "2026-12-11T10:00:00Z")]);
    const now = [row("a", "waits", "2026-12-11T15:00:00Z"), row("b", "working"), row("c", "idle", "2026-12-11T10:00:00Z")];
    const held = heldSections(placedSections(before), now);
    expect(names(held)).toEqual([["Working", ["a", "b"]], ["Idle", ["c"]]]);
    expect(held[0].rows[0].mark).toBe("waits");
    // Once the pointer leaves, the row goes to its section.
    expect(names(threadSections(now))).toEqual([["Needs you", ["a"]], ["Working", ["b"]], ["Idle", ["c"]]]);
  });

  it("keeps a thread resolved under the pointer where it stood until the pointer leaves", () => {
    const now = [row("a", "idle"), row("b", "resolved"), row("c", "idle"), row("z", "resolved")];
    const held = heldSections([{ name: "Idle", tasks: ["a", "b", "c"] }], now);
    expect(names(held)).toEqual([["Idle", ["a", "b", "c"]]]);
    expect(held[0].rows[1].mark).toBe("resolved");
    expect(names(threadSections(now))).toEqual([["Idle", ["a", "c"]]]);
  });

  it("drops a row that went and puts a new one last in its own section, sections in their order", () => {
    const held = heldSections([{ name: "Working", tasks: ["a", "b"] }, { name: "Idle", tasks: ["c"] }], [row("b", "working"), row("c", "idle"), row("d", "waits"), row("e", "idle")]);
    expect(names(held)).toEqual([["Needs you", ["d"]], ["Working", ["b"]], ["Idle", ["c", "e"]]]);
  });
});

describe("Idle folds all but its newest", () => {
  const rows = (count: number, mark: RowMark = "idle"): ThreadRow[] => Array.from({ length: count }, (_, index) => ({ task: `t${index}`, title: `T${index}`, mark }));
  const names = (fold: { shown: ThreadRow[]; rest: ThreadRow[] }) => [fold.shown.map((row) => row.task), fold.rest.map((row) => row.task)];
  const drawn = (fold: { shown: ThreadRow[]; rest: ThreadRow[] }) => ({ folded: fold.rest.length > 0, shown: new Set(fold.shown.map((row) => row.task)) });

  it("shows the newest five, and all of them when only one or two would fold", () => {
    expect(names(foldIdle(rows(8)))).toEqual([["t0", "t1", "t2", "t3", "t4"], ["t5", "t6", "t7"]]);
    expect(foldIdle(rows(7)).rest).toEqual([]);
    expect(names(foldIdle([]))).toEqual([[], []]);
  });

  it("never folds away a thread whose session died", () => {
    const list = rows(10);
    list[8] = { ...list[8], mark: "dead" };
    expect(names(foldIdle(list))).toEqual([["t0", "t1", "t2", "t3", "t4", "t8"], ["t5", "t6", "t7", "t9"]]);
  });

  it("lets no row cross the fold while the pointer is over the list, and no fold come", () => {
    const list = rows(9);
    const before = drawn(foldIdle(list));
    const fresh: ThreadRow = { task: "new", title: "New", mark: "idle" };
    expect(names(foldIdle([fresh, ...list], before))).toEqual([["t0", "t1", "t2", "t3", "t4"], ["new", "t5", "t6", "t7", "t8"]]);
    // Deleted above the fold: nothing under it moves up until the pointer leaves.
    expect(foldIdle(list.slice(1), before).shown.map((row) => row.task)).toEqual(["t1", "t2", "t3", "t4"]);
    expect(foldIdle([...rows(7), fresh], drawn(foldIdle(rows(7)))).rest).toEqual([]);
  });
});

describe("Resolved under when", () => {
  const at = (task: string, ...date: [number, number, number, number?, number?]): ThreadRow => ({ task, title: task, mark: "resolved", at: new Date(...(date as [number, number, number])).toISOString() });
  const names = (groups: Array<{ name: string; rows: ThreadRow[] }>) => groups.map((group) => [group.name, group.rows.map((row) => row.task)]);
  const now = new Date(2026, 11, 22, 0, 10);

  it("goes by calendar day in local time: today, yesterday, 7 days, 30 days, then months", () => {
    expect(names(timeGroups([
      at("just", 2026, 11, 22, 0, 5),
      at("last-night", 2026, 11, 21, 23, 50),
      at("sunday", 2026, 11, 20, 23, 59),
      at("day-7", 2026, 11, 15, 0, 0),
      at("day-8", 2026, 11, 14, 23, 59),
      at("day-30", 2026, 10, 22, 0, 0),
      at("day-31", 2026, 10, 21, 23, 59),
      at("october", 2026, 9, 3),
      at("last-year", 2025, 11, 30),
      { task: "no-time", title: "no-time", mark: "resolved" },
    ], now))).toEqual([
      ["Today", ["just"]], ["Yesterday", ["last-night"]], ["Previous 7 days", ["sunday", "day-7"]], ["Previous 30 days", ["day-8", "day-30"]],
      ["November", ["day-31"]], ["October", ["october"]], ["December 2025", ["last-year"]], ["Older", ["no-time"]],
    ]);
  });

  it("counts back over a new year, and leaves out empty groups", () => {
    expect(names(timeGroups([at("eve", 2026, 11, 31, 20), at("before", 2026, 10, 2)], new Date(2027, 0, 1, 9)))).toEqual([["Yesterday", ["eve"]], ["November 2026", ["before"]]]);
    expect(timeGroups([], now)).toEqual([]);
    // A computer whose clock is ahead.
    expect(names(timeGroups([at("ahead", 2026, 11, 23)], now))).toEqual([["Today", ["ahead"]]]);
  });

  it("shows ten, then fifty more with each press, and never leaves one or two for a press", () => {
    expect(pageOf(12, 10)).toEqual({ shown: 12, more: 0, next: Infinity, less: false });
    expect(pageOf(18, 10)).toEqual({ shown: 10, more: 8, next: Infinity, less: false });
    expect(pageOf(18, Infinity)).toEqual({ shown: 18, more: 0, next: Infinity, less: true });
    expect(pageOf(390, 10)).toEqual({ shown: 10, more: 50, next: 60, less: false });
    expect(pageOf(390, 60)).toEqual({ shown: 60, more: 50, next: 110, less: true });
    expect(pageOf(62, 10)).toEqual({ shown: 10, more: 52, next: Infinity, less: false });
    expect(pageOf(63, 10)).toEqual({ shown: 10, more: 50, next: 60, less: false });
    expect(pageOf(0, 10)).toEqual({ shown: 0, more: 0, next: Infinity, less: false });
  });

  it("draws as far as the count, cutting the group it ends in", () => {
    const groups = [{ name: "Today", rows: [at("a", 2026, 11, 22), at("b", 2026, 11, 22)] }, { name: "Yesterday", rows: [at("c", 2026, 11, 21), at("d", 2026, 11, 21)] }];
    expect(names(firstRows(groups, 3))).toEqual([["Today", ["a", "b"]], ["Yesterday", ["c"]]]);
    expect(names(firstRows(groups, 2))).toEqual([["Today", ["a", "b"]]]);
    expect(firstRows(groups, 9)).toEqual(groups);
  });
});
