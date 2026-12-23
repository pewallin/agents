// What wakes a coordinator, and how soon its lines go in (Peter's work Mac, 2026-12-19).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { deliveryHold, pruneMessageRecords } from "./delivery.js";
import { keptReminded, REMINDED_KEEP } from "./home.js";
import { paneTask } from "./program.js";

test("a coordinator in the agents' home has no task, though its window is tagged coordinator", () => {
  expect(paneTask("coordinator", "coordinator")).toBe("");
  expect(paneTask("fix-cart", "worker")).toBe("fix-cart");
  // A thread that started threads of its own coordinates them and keeps its task.
  expect(paneTask("fix-cart", "coordinator")).toBe("fix-cart");
  expect(paneTask("", "")).toBe("");
});

test("a pane whose host holds the session takes its line without waiting for its screen", () => {
  const record = { paneID: "%5", currentCommand: "node", inMode: false };
  const changing = { stableTicks: 0, deliveredAt: 0 };
  const now = 100_000;
  expect(deliveryHold(record, "idle", changing, now)).toMatch(/still changing/);
  expect(deliveryHold(record, "idle", changing, now, { hosted: true })).toBeUndefined();
  // It still waits for its agent's turn to end, and a moment after a line went in.
  expect(deliveryHold(record, "working", changing, now, { hosted: true })).toMatch(/not waiting at its prompt/);
  expect(deliveryHold(record, "idle", { stableTicks: 0, deliveredAt: now - 2_000 }, now, { hosted: true })).toMatch(/moments ago/);
  // Seen to begin in this very look: its state may be from before that. In the next it holds.
  expect(deliveryHold(record, "idle", { deliveredAt: now - 4_000, begunAt: now }, now, { hosted: true, users: true })).toMatch(/moments ago/);
  expect(deliveryHold(record, "idle", { deliveredAt: now - 4_000, begunAt: now - 2_000 }, now, { hosted: true, users: true })).toBeUndefined();
  // Begun on the line before this one says nothing of this one.
  expect(deliveryHold(record, "idle", { deliveredAt: now - 2_000, begunAt: now - 4_000 }, now, { hosted: true, users: true })).toMatch(/moments ago/);
  // What agents send waits for more to come, and shares a turn with it.
  expect(deliveryHold(record, "idle", { deliveredAt: now - 4_000, begunAt: now - 2_000 }, now, { hosted: true })).toMatch(/moments ago/);
  expect(deliveryHold(record, "idle", { deliveredAt: now - 11_000 }, now, { hosted: true })).toBeUndefined();
});

test("the looked-at turns keep only the newest", () => {
  const many = Object.fromEntries(Array.from({ length: REMINDED_KEEP + 50 }, (_, index) => [`t-${index}`, "checked"]));
  const kept = keptReminded(many);
  expect(Object.keys(kept)).toHaveLength(REMINDED_KEEP);
  expect(Object.keys(kept)[0]).toBe("t-50");
  expect(Object.keys(kept).at(-1)).toBe(`t-${REMINDED_KEEP + 49}`);
  const few = { "t-1": "checked" };
  expect(keptReminded(few)).toBe(few);
});

test("lines that never reached their agent go once they are as old as message records", () => {
  const program = fs.mkdtempSync(path.join(os.tmpdir(), "undelivered-"));
  try {
    const dir = path.join(program, ".queue", ".undelivered");
    fs.mkdirSync(dir, { recursive: true });
    const old = path.join(dir, "a-1-m-old.txt");
    const fresh = path.join(dir, "a-2-m-new.txt");
    fs.writeFileSync(old, "old");
    fs.writeFileSync(fresh, "new");
    const month = (Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(old, month, month);
    pruneMessageRecords(program);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  } finally {
    fs.rmSync(program, { recursive: true, force: true });
  }
});

test("a status row names its thread by its title first, and keeps the task for commands", async () => {
  const { statusRow } = await import("./report.js");
  const row = statusRow("map-suppliers", "/nonexistent", undefined, { title: "Map suppliers in the vendor list", agent: "working" });
  expect(Object.keys(row).slice(0, 2)).toEqual(["title", "task"]);
  expect(row).toMatchObject({ title: "Map suppliers in the vendor list", task: "map-suppliers" });
});

test("workers are told to remove the copies they made only to look", async () => {
  const { workerGuideLines } = await import("./briefs.js");
  const text = workerGuideLines("/nonexistent", "agents").join("\n");
  expect(text).toMatch(/## Cleaning up/);
  expect(text).toMatch(/git worktree remove <path>/);
  expect(text).toMatch(/steps --done <n>`\s+alone/);
});
