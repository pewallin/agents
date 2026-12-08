import { describe, expect, it } from "vitest";
import type { PlanEntry } from "@agentclientprotocol/sdk";
import { isPlanTool, planEntries, planFromToolInput, planShown, shownPlan, planSummary } from "./plan";

const entry = (content: string, status: PlanEntry["status"]): PlanEntry => ({ content, status, priority: "medium" });

describe("planSummary", () => {
  it("names the step under way and counts the done ones", () => {
    const summary = planSummary([entry("Read", "completed"), entry("Fix", "in_progress"), entry("Test", "pending")]);
    expect(summary).toEqual({ done: 1, total: 3, current: entry("Fix", "in_progress") });
  });

  it("names the next step when none is under way", () => {
    expect(planSummary([entry("Read", "completed"), entry("Test", "pending")]).current?.content).toBe("Test");
  });

  it("names none when every step is done", () => {
    expect(planSummary([entry("Read", "completed")]).current).toBeUndefined();
  });
});

describe("planShown", () => {
  it("hides an empty plan", () => {
    expect(planShown(planSummary([]), true)).toBe(false);
  });

  it("shows a plan with steps left, also between turns", () => {
    expect(planShown(planSummary([entry("Test", "pending")]), false)).toBe(true);
  });

  it("shows a finished plan until the turn ends", () => {
    const finished = planSummary([entry("Read", "completed")]);
    expect(planShown(finished, true)).toBe(true);
    expect(planShown(finished, false)).toBe(false);
  });
});

describe("planFromToolInput", () => {
  it("reads a Markdown checklist, as Copilot's update_todo sends it", () => {
    expect(planFromToolInput({ todos: "# Tasks\n- [x] Read the code\n- [ ] Fix the bug\n* [~] Test\nNotes" })).toEqual([
      entry("Read the code", "completed"), entry("Fix the bug", "pending"), entry("Test", "in_progress"),
    ]);
  });

  it("reads OpenCode's todowrite list, leaving cancelled steps out", () => {
    expect(planFromToolInput({ todos: [
      { content: "Read", status: "completed", priority: "low" }, { content: "Skip", status: "cancelled", priority: "low" },
      { content: "Fix", status: "in_progress", priority: "high" }, { content: " ", status: "pending" }, { content: "Test", status: "pending" },
    ] })).toEqual([entry("Read", "completed"), entry("Fix", "in_progress"), entry("Test", "pending")]);
    expect(planFromToolInput({ todos: [] })).toEqual([]);
  });

  it("reads nothing from other input", () => {
    expect(planFromToolInput({ command: "ls" })).toBeUndefined();
    expect(planFromToolInput({ todos: "no checklist here" })).toBeUndefined();
    expect(planFromToolInput(undefined)).toBeUndefined();
  });
});

describe("isPlanTool", () => {
  it("knows the todo tools by name and by a checklist in the input", () => {
    expect(isPlanTool({ title: "todowrite", rawInput: {} })).toBe(true);
    expect(isPlanTool({ title: "Update todo", rawInput: { todos: "- [ ] Fix" } })).toBe(true);
    expect(isPlanTool({ title: "Run tests", rawInput: { command: "npm test" } })).toBe(false);
    expect(isPlanTool({ title: "Fix the todo list view" })).toBe(false);
  });
});

describe("shownPlan", () => {
  it("is the session's list, else the one the thread keeps", () => {
    const own = [{ content: "Own", status: "pending" as const, priority: "medium" as const }];
    const kept = [{ text: "Kept", status: "in_progress" as const }];
    expect(shownPlan(own, kept)).toBe(own);
    expect(shownPlan([], kept)).toEqual([{ content: "Kept", status: "in_progress", priority: "medium" }]);
    expect(shownPlan([], undefined)).toEqual([]);
  });
});

describe("an agent's plan statuses", () => {
  it("are read as the agent means them, so a plan is never all done with none done", () => {
    const entries = [
      { content: "Läs", status: "done" }, { content: "Fixa", status: "complete" }, { content: "Testa", status: "in-progress" },
      { content: "PR", status: "todo" }, { content: "Gammalt", status: "cancelled" },
    ] as unknown as PlanEntry[];
    const plan = planEntries(entries);
    expect(plan.map((entry) => entry.status)).toEqual(["completed", "completed", "in_progress", "pending"]);
    expect(planSummary(plan)).toMatchObject({ done: 2, total: 4, current: { content: "Testa" } });
  });
});
