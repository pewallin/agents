import { describe, expect, it } from "vitest";
import { activityTime, readActivity } from "./activity";

describe("the Agent Activity page", () => {
  it("reads the groups the app hands, and leaves out what is no row", () => {
    const groups = readActivity({
      groups: [
        { agent: "Codex · beryl", rows: [
          { id: "ask-1", at: "2026-12-09T11:02:00Z", line: "Close Pane → vim · beryl", mark: "Denied" },
          { id: "cli-3", at: "2026-12-09T11:01:00Z", line: "Split Right", state: "failed", mark: "Failed", why: "No pane to split." },
          { id: 4, line: "x" },
        ] },
        { agent: "Claude · product-hub", rows: [{ id: "ask-2", at: "2026-12-09T11:00:00Z", line: "Show → vim", mark: "Waiting for you", state: "waits" }] },
        { agent: "empty", rows: [] },
      ],
    });
    expect(groups.map((group) => [group.agent, group.rows.map((row) => row.id)])).toEqual([["Codex · beryl", ["ask-1", "cli-3"]], ["Claude · product-hub", ["ask-2"]]]);
    expect(groups[0].rows[1]).toMatchObject({ state: "failed", why: "No pane to split." });
    expect(readActivity(null)).toEqual([]);
  });

  it("says a row's time by the clock today and with its day before", () => {
    const now = new Date(2026, 11, 9, 14, 0);
    expect(activityTime(new Date(2026, 11, 9, 12, 4).toISOString(), now)).not.toMatch(/Dec/);
    expect(activityTime(new Date(2026, 11, 2, 12, 4).toISOString(), now)).toMatch(/2/);
    expect(activityTime("nonsense", now)).toBe("");
  });
});
