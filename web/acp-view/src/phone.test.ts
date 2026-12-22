import { describe, expect, it } from "vitest";
import { pageBar } from "./phone";
import type { RecordPageData } from "./record-page";

const run = (id: string, agent: string, endedAt?: string) => ({ id, agent, startedAt: "2026-12-22T10:00:00Z", ...(endedAt ? { endedAt } : {}) });
const page = (more: Partial<RecordPageData>): RecordPageData => ({
  project: "Recipe app", state: "idle", entries: [], runs: [], ...more,
} as unknown as RecordPageData);

describe("the app's bar over a page", () => {
  it("says the project on the coordinator's page, with its open threads and those that wait", () => {
    const bar = pageBar(page({ threads: [
      { task: "a", title: "A", state: "needs-you" }, { task: "b", title: "B", state: "failed" },
      { task: "c", title: "C", state: "working" }, { task: "d", title: "D", state: "resolved" },
    ] as unknown as RecordPageData["threads"] }));
    expect(bar).toMatchObject({ project: "Recipe app", threads: 3, waiting: 2, agents: 0, brief: false, report: false });
    expect(bar.title).toBeUndefined();
    expect(bar.agent).toBeUndefined();
  });

  it("says a thread's title and what its menu has to open", () => {
    expect(pageBar(page({ task: "menu", title: "Plan the menu", brief: "Do it" }))).toMatchObject({ title: "Plan the menu", brief: true, report: false });
    expect(pageBar(page({ task: "menu" })).title).toBe("menu");
  });

  it("names the latest turn's agent, and its run when a tap opens that at once", () => {
    const bar = pageBar(page({ task: "menu", runs: [run("r1", "claude")] as unknown as RecordPageData["runs"] }));
    expect(bar.agent).toMatchObject({ mark: "claude", run: "r1" });
    expect(bar.agents).toBe(1);
  });
});
