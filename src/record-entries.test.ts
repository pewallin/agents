import { describe, expect, it } from "vitest";
import { liveEntries, openNotice, undoableCut, type RecordEntry, type RecordEntryInput } from "./record-entries.js";

const at = (second: number) => new Date(Date.UTC(2026, 11, 22, 10, 0, second)).toISOString();
const record = (...entries: Array<[id: string, entry: RecordEntryInput]>) => entries.map(([id, entry], index) => ({ id, at: at(index), ...entry }) as RecordEntry);
const said = { messages: 1, relayed: 0, posts: 1 };
const ids = (entries: RecordEntry[]) => entries.map((entry) => entry.id);

describe("a page that has only the newest entries of a record", () => {
  const cut = record(
    ["m1", { kind: "message", from: "user", text: "Paint it" }],
    ["p1", { kind: "post", text: "Painted" }],
    ["d1", { kind: "deleted", from: "m1", how: "none", said }],
    ["m2", { kind: "message", from: "user", text: "Now the door" }],
  );

  it("leaves out all before a cut that began on an earlier page, and can take the cut back", () => {
    const page = cut.slice(1);
    expect(ids(liveEntries(page, true))).toEqual(["d1", "m2"]);
    expect(undoableCut(page.slice(0, 2), true)?.id).toBe("d1");
    expect(undoableCut(page, true)).toBeUndefined();
    // The whole record has every cut's first entry: one that names none takes nothing.
    expect(ids(liveEntries(page))).toEqual(["p1", "d1", "m2"]);
  });

  it("keeps what stands before a purged cut, and leaves out what it still has of the cut", () => {
    const before = record(["m0", { kind: "message", from: "user", text: "Hello" }]);
    const purged = record(["x1", { kind: "purged", deleted: "d1" }]);
    expect(ids(liveEntries([...before, ...cut.slice(2), ...purged], true))).toEqual(["m0", "m2"]);
    expect(ids(liveEntries([...before, ...cut, ...purged], true))).toEqual(["m0", "m2"]);
    expect(undoableCut([...before, ...cut.slice(0, 3), ...purged], true)).toBeUndefined();
  });
});

describe("the notice that stands", () => {
  const entries = record(["n1", { kind: "notice", notice: "w1", reason: "silent", text: "Said nothing for 10 minutes", run: "r1" }]);
  const run = { id: "r1", startedAt: at(0) };

  it("is about its run while that runs, and gone once the run ended or another turn began", () => {
    expect(openNotice(entries, [run])?.id).toBe("n1");
    expect(openNotice(entries, [{ ...run, endedAt: at(5) }])).toBeUndefined();
    expect(openNotice([...entries, ...record(["t1", { kind: "turn", run: "r2", phase: "start" }])], [run])).toBeUndefined();
  });
});
