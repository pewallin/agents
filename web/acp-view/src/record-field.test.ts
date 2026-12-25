import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Field } from "./record-view";
import type { RecordPageData } from "./record-page";

// The line over the field that says what the keys do keeps its room whatever the page's state, or
// what the user reads moves by a line. It went away when a question came: the page scrolled to the
// question, and a frame later everything dropped by 26 px (2026-12-22).
describe("the keys line over a page's field", () => {
  beforeEach(() => { vi.stubGlobal("window", {}); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const at = "2026-12-01T10:00:00.000Z";
  const field = (state: string, busy: boolean, card = false) => renderToStaticMarkup(createElement(Field, {
    busy, scroller: { current: null },
    data: { task: "legend", state, runs: [], agents: [], entries: [
      { id: "t1", at, kind: "turn", run: "r1", phase: "start" },
      ...(card ? [{ id: "c1", at, kind: "card", card: "q1", ask: "question", text: "Which font?" }] : []),
    ] } as unknown as RecordPageData,
  }));

  it("shows while the agent works", () => {
    expect(field("working", true)).toContain('class="status keys-line" aria-hidden="false"');
  });

  it("keeps its room, unseen, at rest and while a question waits", () => {
    const hidden = 'class="status keys-line at-rest" aria-hidden="true"';
    expect(field("idle", false)).toContain(hidden);
    expect(field("needs-you", false, true)).toContain(hidden);
    expect(field("needs-you", false, true)).toContain("Answer the question");
    expect(field("needs-you", false, true)).not.toContain("Still working");
  });

  it("says that the agent works on after its question, in the room of the keys, which stay unseen", () => {
    const asked = field("needs-you", true, true);
    expect(asked).toContain('class="status keys-line" aria-hidden="false"');
    expect(asked).toContain("Still working");
    expect(asked).toContain('<span class="unseen" aria-hidden="true">');
    expect(field("working", true)).not.toContain("Still working");
  });
});
