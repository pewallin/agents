import { describe, expect, it } from "vitest";
import { failureText, pageItems, subagentsLabel, working, type RecordEntry } from "./record-page";

const e = (kind: RecordEntry["kind"], fields: Partial<RecordEntry> = {}, at = "2026-12-02T10:00:00.000Z"): RecordEntry => ({ id: `${kind}-${Math.random().toString(36).slice(2, 7)}`, at, kind, ...fields });

describe("a page from the record", () => {
  it("draws messages, posts with their edits, one work line per turn, and nothing of a quiet turn", () => {
    const post = e("post", { text: "Fel." });
    const items = pageItems([
      e("message", { text: "Bygg det" }),
      e("turn", { run: "r1", phase: "start" }, "2026-12-02T10:00:01.000Z"),
      post,
      e("turn", { run: "r1", phase: "end", outcome: "ok" }, "2026-12-02T10:03:01.000Z"),
      e("edit", { post: post.id, text: "Rätt." }),
      e("turn", { run: "r1", phase: "start" }),
      e("report", { text: "for the coordinator" }),
      e("turn", { run: "r1", phase: "end", outcome: "quiet" }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["you", "work", "post"]);
    expect(items[1]).toMatchObject({ working: false, endedAt: "2026-12-02T10:03:01.000Z" });
    expect(items[2]).toMatchObject({ text: "Rätt.", edited: expect.any(String) });
  });

  it("shows the one open card, and the answer as the user's words", () => {
    const entries = [
      e("card", { card: "q1", ask: "question", text: "Postgres?" }),
      e("answer", { card: "q1", text: "Ja" }),
      e("card", { card: "q2", ask: "question", text: "Och index?" }),
    ];
    const items = pageItems(entries);
    expect(items.map((item) => item.kind)).toEqual(["you", "card"]);
    expect(items[0]).toMatchObject({ text: "Ja", answers: "Postgres?" });
    expect(items[1]).toMatchObject({ card: "q2" });
  });

  it("says a failure in place until anything new happens", () => {
    const entries = [
      e("turn", { run: "r1", phase: "start" }, "2026-12-02T10:00:00.000Z"),
      e("turn", { run: "r1", phase: "end", outcome: "interrupted", why: "Claude ended" }, "2026-12-02T10:04:00.000Z"),
    ];
    const items = pageItems(entries, [{ id: "r1", agent: "claude", startedAt: "2026-12-02T10:00:00.000Z" }]);
    const failure = items.at(-1);
    expect(failure).toMatchObject({ kind: "failure", outcome: "interrupted", agent: "claude" });
    expect(failureText(failure as never)).toBe("Stopped unexpectedly after 4m (Claude ended)");
    expect(pageItems([...entries, e("message", { text: "Fortsätt" })]).some((item) => item.kind === "failure")).toBe(false);
  });

  it("knows a turn under way and names the subagents", () => {
    expect(working([e("turn", { run: "r1", phase: "start" })])).toBe(true);
    expect(working([e("turn", { run: "r1", phase: "start" }), e("turn", { run: "r1", phase: "end", outcome: "ok" })])).toBe(false);
    expect(subagentsLabel([{ id: "a", agent: "claude", startedAt: "x" }, { id: "b", agent: "kiro", startedAt: "y", endedAt: "z" }])).toEqual({ count: 2, title: "2 subagents · Claude running" });
  });
});
