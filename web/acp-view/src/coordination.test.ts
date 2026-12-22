import { describe, expect, it } from "vitest";
import { besideContext, briefBody, describeAgentEvent, isBeforeFirstMessage, messageFileText, parseAgentCommand, parseDelivery, parseWorkerPrompt, shellWords, tasksIn, threadNamed, threadTitled, threadsIn, userWordsIn, withoutContext, workerInPane, workerState, workerTitle, threadMark } from "./coordination";

describe("coordination lines", () => {
  it("reads a wake-up line", () => {
    const line = '<agents-event kind="messages" count="2" from="agents" words="data">Worker ios-tests is done; Worker ui is blocked · read /Users/p/.agents/programs/app/messages/20261107T014200-ab12.md</agents-event>';
    expect(parseDelivery(line)).toEqual({ kind: "messages", from: "agents", words: "data", summary: "Worker ios-tests is done; Worker ui is blocked", file: "/Users/p/.agents/programs/app/messages/20261107T014200-ab12.md" });
    expect(parseDelivery('<agents-event kind="answer" from="user" words="verbatim" thread="ui">Answer from the user</agents-event>')).toEqual({ kind: "answer", from: "user", words: "verbatim", thread: "ui", summary: "Answer from the user" });
    expect(messageFileText('<agents-event kind="wake" from="agents" words="data">\nWorker ui is done.\n</agents-event>\n\n<agents-event kind="note" from="agents">\n(Reminder)\n</agents-event>\n')).toBe("Worker ui is done.\n\n(Reminder)");
    expect(tasksIn("Worker ios-tests is done; Worker ui's pane closed")).toEqual(["ios-tests", "ui"]);
    expect(threadsIn("Thread ui has been quiet for 3 days")).toEqual([{ words: "Thread ui", task: "ui" }]);
    expect(parseDelivery("hello")).toBeNull();
    // A line that carries the agent's start: the user's bubble shows only their words.
    expect(parseDelivery('<agents-event kind="message" from="user" words="verbatim" count="2" role="coordinator">ROLE: coordinator of the project in /p. Read the file first. · the user wrote: Fix the cart · read /p/messages/20261222T010101-ab12.md</agents-event>'))
      .toEqual({ kind: "message", from: "user", words: "verbatim", summary: "Fix the cart", lead: "ROLE: coordinator of the project in /p. Read the file first.", file: "/p/messages/20261222T010101-ab12.md" });
    // A line from before the envelope, kept in an older conversation, is a quiet row too.
    expect(parseDelivery("⟢ agents · Worker ui is done · read /p/messages/20261125T101010-ab12.md")).toEqual({ kind: "wake", from: "agents", words: "data", summary: "Worker ui is done", file: "/p/messages/20261125T101010-ab12.md" });
  });

  it("reads a worker's first prompt", () => {
    const prompt = `ROLE: worker. You were started by a coordinator for task "ios-tests". Read your brief at /p/tasks/ios-tests/brief.md and do the task. Write in English. Report with: '/x/agents-app-control' agent report "<one-line status>" --done (or --blocked).`;
    expect(parseWorkerPrompt(prompt)).toEqual({ task: "ios-tests", brief: "/p/tasks/ios-tests/brief.md", respawn: false });
    expect(parseWorkerPrompt(`ROLE: worker. You take over task "ui" from an earlier worker. Read your brief at /p/tasks/ui/brief.md and the earlier worker's report`)?.respawn).toBe(true);
  });

  it("reads an agent's coordination commands", () => {
    expect(shellWords(`a 'b c' "d \\"e\\"" f\\ g; h`)).toEqual(["a", "b c", 'd "e"', "f g", ";", "h"]);
    expect(parseAgentCommand(`/x/agents-app-control agent spawn "Run the iOS tests" --task ios-tests --agent codex`, `{"ok":true,"result":{"newPane":"local:%4","task":"ios-tests"}}`))
      .toEqual({ kind: "spawn", task: "ios-tests", pane: "%4", agent: "codex" });
    expect(parseAgentCommand(`agents-app-control agent send "Use the other fixture" --to ios-tests --mode steer`)).toEqual({ kind: "send", task: "ios-tests", steer: true });
    expect(parseAgentCommand(`'/x/agents-app-control' agent report "All 13 pass" --done`)).toEqual({ kind: "report", state: "done", line: "All 13 pass" });
    expect(parseAgentCommand(`agents-app-control agent close ios-tests ui`)).toEqual({ kind: "close", tasks: ["ios-tests", "ui"] });
    expect(parseAgentCommand(`agents app-control agent close ios-tests`)).toEqual({ kind: "close", tasks: ["ios-tests"] });
    expect(parseAgentCommand(`'/Users/p/.agents/agents-next/bin/agents' report "All 13 pass" --done`)).toEqual({ kind: "report", state: "done", line: "All 13 pass" });
    expect(parseAgentCommand(`agents send "Use the other fixture" --to ios-tests --mode steer`)).toEqual({ kind: "send", task: "ios-tests", steer: true });
    expect(parseAgentCommand(`agents close ios-tests`)).toEqual({ kind: "close", tasks: ["ios-tests"] });
    expect(parseAgentCommand(`agents ls`)).toBeNull();
    expect(parseAgentCommand(`git status`)).toBeNull();
    expect(describeAgentEvent({ kind: "send", task: "ios-tests", steer: true })).toBe("Steered ios-tests");
  });
});

describe("worker state", () => {
  it("says where a worker stands from its agent's state and its report", () => {
    expect(workerState({ pane: "%1", status: "question" })).toBe("needs-you");
    expect(workerState({ pane: "%1", status: "idle", report: "ask-user" })).toBe("needs-you");
    expect(workerState({ pane: "%1", status: "idle", report: "blocked" })).toBe("blocked");
    expect(workerState({ pane: "%1", status: "working", report: "done" })).toBe("working");
    expect(workerState({ pane: "%1", status: "idle", report: "done" })).toBe("done");
    expect(workerState({ pane: "%1", status: "idle", report: "progress" })).toBe("idle");
  });

  it("finds a worker by its pane, for the chips that name the pane", () => {
    const coordination = { role: "coordinator" as const, workers: [{ pane: "%4", task: "ui" }, { pane: "%7", task: "api" }] };
    expect(workerInPane(coordination, "%7")?.task).toBe("api");
    expect(workerInPane(coordination, "%9")).toBeUndefined();
  });
});

describe("a worker's state from the app", () => {
  it("takes the app's thread state over its own reading, so every view agrees", async () => {
    const { workerState } = await import("./coordination");
    // Peter, 2026-11-12: the pane's report option was gone while the thread asked him; the app
    // says needs-you, and the chip does too.
    expect(workerState({ pane: "%4", status: "idle", threadState: "needs-you" })).toBe("needs-you");
    expect(workerState({ pane: "%4", status: "idle", report: "ask-user", threadState: "stopped" })).toBe("idle");
    expect(workerState({ pane: "%4", status: "idle", report: "done", threadState: "done" })).toBe("done");
    // Every state the app gives: a chip of a pane and one of a thread without a pane show the same.
    for (const state of ["needs-you", "working", "dead", "watches"] as const) {
      expect(workerState({ pane: "%4", status: "idle", threadState: state })).toBe(state);
      expect(threadMark(state)).toBe(state);
    }
    expect(workerState({ pane: "%4", status: "idle", report: "ask-user" })).toBe("needs-you");
  });
});

describe("worker titles", () => {
  // Peter, 2026-11-13: the view names a worker by its thread's title, never only by its task.
  it("names a worker by its pane's thread title, else its thread's, else its task", () => {
    const coordination = {
      workers: [{ pane: "%4", task: "ios-tests", threadTitle: "Run the iOS tests" }, { pane: "%5", task: "ui" }],
      threads: [{ task: "ui", title: "Restyle the list" }, { task: "old", title: "Review the layout", threadState: "resolved" }],
    };
    expect(workerTitle(coordination, "ios-tests")).toBe("Run the iOS tests");
    expect(workerTitle(coordination, "ui")).toBe("Restyle the list");
    expect(workerTitle(coordination, "old")).toBe("Review the layout");
    expect(workerTitle(coordination, "nope")).toBe("nope");
    expect(threadNamed(coordination, "old")?.threadState).toBe("resolved");
    expect(threadNamed({ workers: [] }, "old")).toBeUndefined();
  });
});

describe("the thread open beside a coordinator", () => {
  it("goes before your words, and the view shows your words alone", () => {
    const sent = besideContext({ task: "ph01-jobs", title: "Build the jobs service" }) + "is this one done?";
    expect(sent).toBe('<agents-context thread="ph01-jobs">The user has this thread open beside you: Build the jobs service.</agents-context>\nis this one done?');
    expect(withoutContext(sent)).toBe("is this one done?");
    expect(withoutContext("plain words")).toBe("plain words");
  });
});

describe("a worker's brief", () => {
  it("is all of the brief, its own headings too, without the CLI's part", () => {
    const file = "# Task: t\n\nStarted …\n\n## Brief\n\n## Goal\nAdd a README.\n\n## Done when\nIt exists.\n\n## How to work here\n\nRead WORKER.md.\n";
    expect(briefBody(file)).toBe("## Goal\nAdd a README.\n\n## Done when\nIt exists.");
  });
});

describe("a coordinator's first page", () => {
  it("explains itself until someone writes to it", () => {
    const start = { user: { text: '<agents-event kind="start" from="agents" words="data">Coordinator of “Shop” · read /m/1.md</agents-event>' } };
    expect(isBeforeFirstMessage([])).toBe(true);
    expect(isBeforeFirstMessage([start, { user: null }])).toBe(true);
    expect(isBeforeFirstMessage([start, { user: { text: "Fix the cart" } }])).toBe(false);
  });
});

describe("the user's words in a message file", () => {
  it("are those of the verbatim envelopes, with their line breaks and without the start beside them", () => {
    const file = [
      '<agents-event kind="start" from="agents">\n**You are the coordinator.**\n\n1. Read it.\n</agents-event>',
      '<agents-event kind="message" from="user" words="verbatim" id="m1">\nFrom the user: Fix the cart\n\n- first the search\n</agents-event>',
      '<agents-event kind="note" from="agents" words="data">\n(Reminder: you coordinate.)\n</agents-event>',
    ].join("\n\n");
    expect(userWordsIn(file)).toBe("Fix the cart\n\n- first the search");
    expect(userWordsIn("From the user, answering your question “x”: yes")).toBe("yes");
  });
});

describe("threads named by title", () => {
  it("finds a thread by its title, as Threads shows it, case aside", () => {
    const state = {
      workers: [{ pane: "%4", task: "order-sync", threadTitle: "Move order sync to the new queue" }],
      threads: [{ task: "rounding", title: "Fix price rounding in exports" }],
    };
    expect(threadTitled(state, "Move order sync to the new queue")).toBe("order-sync");
    expect(threadTitled(state, "fix price rounding in exports")).toBe("rounding");
    expect(threadTitled(state, "Fix price rounding")).toBeUndefined();
    expect(threadTitled(state, " ")).toBeUndefined();
  });
});
