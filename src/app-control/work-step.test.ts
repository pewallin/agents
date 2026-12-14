import { describe, expect, it } from "vitest";
import { agentsCommandKind, WorkSteps } from "./work-step.js";

const call = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({ sessionUpdate: "tool_call", toolCallId: id, kind, status: "pending", title: "x", ...extra });

describe("work steps", () => {
  it("says a step by its kind and counts steps of one kind in a row", () => {
    const steps = new WorkSteps();
    expect(steps.next(call("a", "read"))).toBe("Reading a file");
    expect(steps.next(call("b", "read"))).toBe("Reading 2 files");
    expect(steps.next({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "in_progress" })).toBe("Reading 2 files");
    expect(steps.next(call("c", "read"))).toBe("Reading 3 files");
    expect(steps.next(call("d", "execute", { rawInput: { command: "npm test" } }))).toBe("Running a command");
    expect(steps.next({ sessionUpdate: "tool_call_update", toolCallId: "d", status: "completed" })).toBeUndefined();
    expect(steps.next(call("e", "search"))).toBe("Searching");
    steps.reset();
    expect(steps.next(call("f", "search"))).toBe("Searching");
  });

  it("says what an agents command does, never the command", () => {
    const steps = new WorkSteps();
    const cli = "B=/Users/peter/.agents/agents-next/bin/agents-app-control; $B agent post \"Klart\"";
    expect(steps.next(call("a", "execute", { rawInput: { command: "/Users/p/.agents/agents-next/bin/agents-app-control agent post \"Klart\"" } }))).toBe("Posting");
    expect(steps.next(call("b", "execute", { rawInput: { command: ["/bin/zsh", "-lc", "agents-app-control agent report x --done"] } }))).toBe("Reporting to the coordinator");
    expect(agentsCommandKind(cli)).toBe("agents:post");
    expect(agentsCommandKind("agents-app-control agent send t hi")).toBe("agents:send");
    expect(agentsCommandKind("'/Users/p/.agents/agents-next/bin/agents' post \"Klart\" --json")).toBe("agents:post");
    expect(agentsCommandKind("agents send hi --to t")).toBe("agents:send");
    expect(agentsCommandKind("ls -la")).toBeUndefined();
  });

  it("thinking and writing do not break a run of one kind", () => {
    const steps = new WorkSteps();
    steps.next(call("a", "edit"));
    expect(steps.next({ sessionUpdate: "agent_thought_chunk" })).toBe("Thinking");
    expect(steps.next(call("b", "edit"))).toBe("Editing 2 files");
  });

  it("says it waits on the user while a permission is asked, and the step it was on after", () => {
    const steps = new WorkSteps();
    steps.next(call("a", "execute", { rawInput: { command: "ls" } }));
    steps.next(call("b", "execute", { rawInput: { command: "git status" } }));
    expect(steps.waiting()).toBe("Waiting for you to allow a step");
    expect(steps.resumed()).toBe("Running 2 commands");
    steps.reset();
    expect(steps.resumed()).toBeUndefined();
  });
});
