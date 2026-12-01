// Whether an unfinished thread's session is dead.
import assert from "node:assert/strict";
import { test } from "vitest";
import { deadState } from "./alive.js";

const now = Date.parse("2026-12-01T09:00:00.000Z");
const record = { paneID: "%9", uuid: "w", reportAt: now / 1000 - 600, dead: false };
const alive = { ended: () => undefined, hosted: () => false, runsAgent: () => ({ ok: true }), now, resolved: undefined, report: undefined, tracked: undefined };
const dead = (over: Record<string, unknown>) => deadState({ ...alive, state: "working", record, ...over } as never);

test("a thread at work, at its prompt or at rest is not dead", () => {
  assert.equal(dead({}), undefined);
  assert.equal(dead({ state: "stopped", tracked: { status: "idle", activityAt: 1 } }), undefined);
  assert.equal(dead({ tracked: { status: "working", activityAt: now - 9 * 60_000 } }), undefined);
});

test("an unfinished thread without a pane is dead, unless its coordinator closed it or it waits on the user", () => {
  const gone = (over = {}) => dead({ state: "stopped", record: undefined, ...over });
  assert.equal(gone({ report: { state: "closed", history: [{ at: "2026-12-01T08:00:00.000Z", by: "supervisor" }] } })?.kind, "gone");
  // Its tmux server went: nobody closed anything.
  assert.equal(gone({ report: { state: "progress", history: [] } })?.kind, "gone");
  assert.equal(gone({ report: { state: "closed", history: [{ by: "coordinator" }] } }), undefined);
  assert.equal(gone({ state: "done", report: { state: "done" } }), undefined);
  assert.equal(gone({ resolved: "2026-12-01T08:00:00.000Z" }), undefined);
  assert.equal(gone({ state: "needs-you" }), undefined);
  assert.equal(gone({ respawning: true }), undefined);
});

test("an agent that ended by itself: its host says so, its pane is dead, or a shell is in front", () => {
  assert.equal(dead({ state: "stopped", ended: () => ({ at: "2026-12-01T08:59:00.000Z" }) })?.kind, "ended");
  assert.equal(dead({ record: { ...record, dead: true } })?.kind, "ended");
  assert.equal(dead({ state: "stopped", runsAgent: () => ({ ok: false }) })?.kind, "ended");
  // Just started: the shell its agent is typed into.
  assert.equal(dead({ record: { ...record, reportAt: now / 1000 - 5 }, runsAgent: () => ({ ok: false }) }), undefined);
  // A view host holds its session: what runs in the terminal says nothing.
  assert.equal(dead({ hosted: () => true, runsAgent: () => ({ ok: false }) }), undefined);
});

test("a turn that shows no sign of life for ten minutes, and one that never began", () => {
  const silent = dead({ tracked: { status: "working", activityAt: now - 25 * 60_000 } });
  assert.deepEqual([silent?.kind, silent?.text], ["silent", "No sign of life for 25 minutes."]);
  assert.equal(dead({ tracked: { status: "working", activityAt: now - 3 * 3600_000 } })?.text, "No sign of life for 3 hours.");
  assert.equal(dead({ tracked: { status: "idle", notBegunAt: now - 1000 } })?.kind, "not-begun");
  assert.equal(dead({ state: "stopped", tracked: { status: "idle", notTakenAt: now - 1000 } })?.text, "It has not begun on a message.");
  assert.equal(dead({ tracked: { status: "working", notTakenAt: now - 1000, activityAt: now } }), undefined);
});
