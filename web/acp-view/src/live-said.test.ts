import { describe, expect, it } from "vitest";
import { blocksBeforePosts, placeSaid, saidIn, type LiveSaid } from "./live-said";

const empty: LiveSaid = { texts: [], ended: false };
const turn = "2026-12-18T09:00:00.000Z";
const post = "2026-12-18T09:01:00.000Z";

describe("what a worker writes while its turn runs", () => {
  it("adds each new text under the ones before it instead of in their place", () => {
    let state = placeSaid(empty, turn, [{ id: "a", text: "First long text." }], "", false, false);
    state = placeSaid(state, turn, [{ id: "a", text: "First long text." }, { id: "b", text: "Second, shorter." }], "", false, false);
    expect(saidIn(state, turn, "").map((text) => text.id)).toEqual(["a", "b"]);
  });

  it("keeps what came before a post in the block that ended at it", () => {
    let state = placeSaid(empty, turn, [{ id: "a", text: "Before the post." }], "", false, false);
    state = placeSaid(state, turn, [{ id: "a", text: "Before the post." }, { id: "b", text: "After it." }], post, false, false);
    expect(saidIn(state, turn, "").map((text) => text.id)).toEqual(["a"]);
    expect(saidIn(state, turn, post).map((text) => text.id)).toEqual(["b"]);
  });

  it("shows only the newest text when the page opens mid-turn", () => {
    const state = placeSaid(empty, turn, [{ id: "a", text: "Old." }, { id: "b", text: "Newest." }], post, true, false);
    expect(saidIn(state, turn, post).map((text) => text.id)).toEqual(["b"]);
  });

  it("starts again with a new turn, shows nothing once the turn ended, and is the same state when nothing changed", () => {
    const state = placeSaid(empty, turn, [{ id: "a", text: "Text." }], "", false, false);
    expect(placeSaid(state, turn, [{ id: "a", text: "Text." }], "", false, false)).toBe(state);
    expect(saidIn(placeSaid(state, "2026-12-18T10:00:00.000Z", [], "", false, false), "2026-12-18T10:00:00.000Z", "")).toEqual([]);
    expect(saidIn(placeSaid(state, turn, [{ id: "a", text: "Text." }], "", false, true), turn, "")).toEqual([]);
  });

  it("puts a post's earlier texts above it: the block since the post before it in the turn", () => {
    const items = [
      { kind: "post", id: "old", at: "2026-12-18T08:00:00.000Z" },
      { kind: "post", id: "p1", at: post },
      { kind: "post", id: "p2", at: "2026-12-18T09:02:00.000Z" },
      { kind: "work", id: "w" },
    ];
    expect([...blocksBeforePosts(items, { id: "w" }, turn)]).toEqual([["p1", ""], ["p2", post]]);
  });
});
