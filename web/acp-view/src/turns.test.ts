import { describe, expect, it } from "vitest";
import type { ToolKind } from "@agentclientprotocol/sdk";
import { emptySession, reduce, type SessionAction, type ToolCall, type ToolStatus } from "./session-state";
import { buildTurns, liveTurnIsSince, stepsSince, latestSaid, changesOf, isQuietCall, keepUnchanged, ranQuiet, withoutQuietMark, saidBelow, withoutSteeringNotes, withTurnTimes, type FileChange, conversationChanges, countLines, describeCall, duration, groupSteps, groupSummary, oneLine, pageName, shortPath, thoughtSummary } from "./turns";
import { changedWords, commentsMessage, diffRows, linePieces, splitPath } from "./review";

const text = (t: string) => ({ type: "text" as const, text: t });

describe("the activity trail", () => {
  it("leaves out blank thinking and keeps one blank line between paragraphs", () => {
    const actions: SessionAction[] = [
      { type: "update", update: { sessionUpdate: "user_message_chunk", content: text("Count rows"), messageId: "u1" } },
      { type: "update", update: { sessionUpdate: "agent_thought_chunk", content: text("**Checking row counts**\n\n\n\nThen sum them.") } },
      { type: "update", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "ls", kind: "execute", status: "completed", rawInput: { command: "ls" } } },
      { type: "update", update: { sessionUpdate: "agent_thought_chunk", content: text("   \n ") } },
      { type: "update", update: { sessionUpdate: "tool_call", toolCallId: "t2", title: "wc", kind: "execute", status: "completed", rawInput: { command: "wc -l" } } },
      { type: "update", update: { sessionUpdate: "agent_message_chunk", content: text("12 rows.") } },
    ];
    const state = actions.reduce(reduce, emptySession());
    const [turn] = buildTurns(state);
    expect(turn.steps.map((step) => step.type)).toEqual(["thought", "tool", "tool"]);
    expect(turn.steps[0]).toMatchObject({ text: "**Checking row counts**\n\nThen sum them." });
  });

  it("times thinking from its start to the next thing the agent does", () => {
    const actions: SessionAction[] = [
      { type: "update", update: { sessionUpdate: "user_message_chunk", content: text("Go"), messageId: "u1" }, at: 1000 },
      { type: "update", update: { sessionUpdate: "agent_thought_chunk", content: text("Plan it.") }, at: 2000 },
      { type: "update", update: { sessionUpdate: "agent_thought_chunk", content: text(" More.") }, at: 3000 },
      { type: "update", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "ls", kind: "execute", status: "in_progress", rawInput: { command: "ls" } }, at: 6500 },
      { type: "update", update: { sessionUpdate: "agent_thought_chunk", content: text("Still thinking") }, at: 7000 },
    ];
    const [turn] = buildTurns(actions.reduce(reduce, emptySession()));
    expect(turn.steps[0]).toMatchObject({ type: "thought", text: "Plan it. More.", startedAt: 2000, endedAt: 6500 });
    expect(turn.steps[2]).toMatchObject({ type: "thought", startedAt: 7000 });
    expect((turn.steps[2] as { endedAt?: number }).endedAt).toBeUndefined();
  });

  it("sums thinking up in one line: Codex's header, else its first words", () => {
    expect(thoughtSummary("**Checking row counts**\n\nThen sum them.")).toEqual({ title: "Checking row counts", body: "Then sum them." });
    expect(thoughtSummary("**Done**")).toEqual({ title: "Done", body: "" });
    expect(thoughtSummary("- I should read `a.ts` first.\nThen b.")).toEqual({ title: "I should read a.ts first.", body: "- I should read `a.ts` first.\nThen b." });
  });

  it("takes a diff's file:// path as the file's path, so a Kiro edit names one file", () => {
    const actions: SessionAction[] = [
      { type: "update", update: { sessionUpdate: "user_message_chunk", content: text("Write"), messageId: "u1" } },
      { type: "update", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Write File", kind: "edit", status: "completed",
        locations: [{ path: "/repo/tmp/my notes.md" }],
        content: [{ type: "diff", path: "file:///repo/tmp/my%20notes.md", oldText: "", newText: "a\nb\n" }] } },
    ];
    const state = actions.reduce(reduce, emptySession());
    expect(state.toolCalls.t1.content[0]).toMatchObject({ path: "/repo/tmp/my notes.md" });
    const [turn] = buildTurns(state);
    expect(turn.changes).toEqual([expect.objectContaining({ path: "/repo/tmp/my notes.md", added: 2, removed: 0 })]);
    expect(describeCall(state.toolCalls.t1, "/repo")).toEqual({ verb: "Edited", target: "tmp/my notes.md" });
  });

  it("folds three or more looking steps in a row into one line, with the thinking between them; an edit ends the run", () => {
    const tool = (id: string, kind: string) => ({ type: "tool" as const, id, call: { id, title: id, kind, status: "completed", content: [], locations: [] } as never });
    const steps = [tool("a", "execute"), tool("b", "read"), tool("c", "execute"), tool("d", "edit"), tool("e", "execute"), tool("f", "execute"),
      { type: "thought" as const, id: "t", text: "hm" }, tool("g", "search"), tool("h", "execute"), tool("i", "execute"), tool("j", "execute")];
    const shown = groupSteps(steps, (call) => call.kind !== "edit");
    expect(shown.map((step) => step.type === "group" ? `group:${step.calls.length}` : step.id)).toEqual(["group:3", "d", "group:6"]);
    const last = shown.at(-1)!;
    expect(last.type === "group" && groupSummary(last.calls)).toBe("Ran 5 commands · searched 1 time");
    expect(last.type === "group" && last.steps.map((step) => step.id)).toEqual(["e", "f", "t", "g", "h", "i", "j"]);
    expect(last.id).toBe("group-e");
    // Thinking after a run's last call stays outside it.
    const tail = groupSteps([tool("a", "execute"), tool("b", "execute"), tool("c", "execute"), { type: "thought" as const, id: "t2", text: "so" }], () => true);
    expect(tail.map((step) => step.type === "group" ? "group" : step.id)).toEqual(["group", "t2"]);
    // Under way, it waits in the run for the next call.
    const live = groupSteps([tool("a", "execute"), tool("b", "execute"), tool("c", "execute"), { type: "thought" as const, id: "t2", text: "so" }], () => true, true);
    expect(live.map((step) => step.type === "group" ? `group:${step.steps.length}` : step.id)).toEqual(["group:4"]);
  });

  it("shows a long command on one line, cut at a character with an ellipsis", () => {
    const command = "python3 - <<'PY'\nimport os\nprint('👩‍👩‍👧‍👦' * 3)\nPY";
    expect(oneLine(command, 400)).toBe("python3 - <<'PY' import os print('👩‍👩‍👧‍👦' * 3) PY");
    const cut = oneLine("x".repeat(20) + "👩‍👩‍👧‍👦" + "y".repeat(20), 21);
    expect(cut).toBe(`${"x".repeat(20)}👩‍👩‍👧‍👦…`);
  });
});

describe("turns", () => {
  it("splits the session at what you wrote; remarks before more work join the steps, the last words are the answer", () => {
    const actions: SessionAction[] = [
      { type: "update", update: { sessionUpdate: "user_message_chunk", content: text("Lägg till --json"), messageId: "u1" } },
      { type: "update", update: { sessionUpdate: "agent_message_chunk", content: text("Jag tittar."), messageId: "a1" } },
      { type: "update", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit", kind: "edit", status: "completed",
        content: [{ type: "diff", path: "/repo/src/status.ts", oldText: "a\nb\n", newText: "a\nB\nc\n" }] } },
      { type: "update", update: { sessionUpdate: "agent_message_chunk", content: text("Klart."), messageId: "a2" } },
      { type: "update", update: { sessionUpdate: "user_message_chunk", content: text("Tack"), messageId: "u2" } },
    ];
    const turns = buildTurns(actions.reduce(reduce, emptySession()));
    expect(turns).toHaveLength(2);
    expect(turns[0].steps.map((step) => step.type)).toEqual(["remark", "tool"]);
    expect(turns[0].answer.map((item) => item.text)).toEqual(["Klart."]);
    expect(turns[0].changes).toEqual([expect.objectContaining({ path: "/repo/src/status.ts", added: 2, removed: 1 })]);
    expect(turns[1].user?.text).toBe("Tack");
  });

  it("keeps each change to a file and adds up its lines", () => {
    const call = (id: string, oldText: string | null, newText: string) => ({ id, title: "Edit", kind: "edit" as const, status: "completed" as const, locations: [],
      content: [{ type: "diff" as const, path: "/r/fib.py", oldText, newText }] });
    const [change] = changesOf([call("a", null, "x\n"), call("b", "x\n", "x\ny\n")]);
    expect(change).toMatchObject({ added: 2, removed: 0 });
    expect(change.edits).toHaveLength(2);
  });

  it("names a call by verb and what it acted on", () => {
    expect(describeCall({ id: "t", title: "Run", kind: "execute", status: "completed", content: [], locations: [], rawInput: { command: ["bun", "test"] } }))
      .toEqual({ verb: "Ran", target: "bun test" });
    expect(describeCall({ id: "t", title: "Read file", kind: "read", status: "completed", content: [], locations: [{ path: "/repo/src/a.ts" }] }, "/repo"))
      .toEqual({ verb: "Read", target: "src/a.ts" });
  });

  it("names the page a web step read and what a web search looked for, for every agent", () => {
    const call = (title: string, kind: ToolKind | undefined, rawInput: unknown, status: ToolStatus = "completed"): ToolCall => ({ id: "w", title, kind, status, content: [], locations: [], rawInput });
    const page = { verb: "Fetched", target: "https://learn.microsoft.com/en-us/dotnet/api/system.string" };
    const url = page.target;
    // Kiro (a fetch is a read titled "Fetching web content"), Kiro 3, Claude, OpenCode (its
    // title ends as the address and type), and a failed fetch.
    expect(describeCall(call("Fetching web content", "read", { url, __tool_use_purpose: "Read the docs" }))).toEqual(page);
    expect(describeCall(call("Fetch URL", "fetch", { url, mode: "truncated" }))).toEqual(page);
    expect(describeCall(call(`Fetch ${url}`, "fetch", { url, prompt: "What does it say?" }))).toEqual(page);
    expect(describeCall(call(`${url} (text/html; charset=utf-8)`, "fetch", { url, format: "markdown" }))).toEqual(page);
    expect(describeCall(call("Fetching web content", "read", { url }, "failed"))).toEqual(page);
    // Codex opens a page in a web search item.
    expect(describeCall(call(`Open page: ${url}`, "search", { query: "", action: { type: "openPage", url } }))).toEqual(page);
    // Web searches: Kiro, Kiro 3, Claude's (a fetch), OpenCode's, Codex's live and replayed.
    const search = { verb: "Searched", target: "the web for tmux control mode" };
    expect(describeCall(call("Searching the web", "search", { query: "tmux control mode" }))).toEqual(search);
    expect(describeCall(call("web_search", "other", { query: "tmux control mode" }))).toEqual(search);
    expect(describeCall(call('Search "tmux control mode"', "fetch", { query: "tmux control mode", mode: "standard" }))).toEqual(search);
    expect(describeCall(call("Exa Web Search: tmux control mode", "other", { query: "tmux control mode", numResults: 1 }))).toEqual(search);
    expect(describeCall(call("Web search: tmux control mode", "search", { type: "webSearch", id: "ws", query: "tmux control mode", action: { type: "search", query: "tmux control mode" } }))).toEqual(search);
    expect(describeCall(call("Web search: tmux, control mode", "search", { query: "", action: { type: "search", queries: ["tmux", "control mode"] } }))).toEqual({ verb: "Searched", target: "the web for tmux, control mode" });
    expect(describeCall(call("Web search", "fetch", {}, "pending"))).toEqual({ verb: "Searched", target: "the web" });
    // What is not a web step keeps its title: Claude's tool search, a command that names a URL.
    expect(describeCall(call("ToolSearch", "other", { query: "select:WebSearch" }))).toEqual({ verb: "", target: "ToolSearch" });
    expect(describeCall(call("curl", "execute", { command: `curl ${url}`, url }))).toEqual({ verb: "Ran", target: `curl ${url}` });
    // A group counts web pages and searches as such, not as files read.
    expect(groupSummary([call("Fetching web content", "read", { url }), call("Fetch URL", "fetch", { url }), call("Searching the web", "search", { query: "q" }), call('Search "q"', "fetch", { query: "q" })]))
      .toBe("Searched 2 times · fetched 2 pages");
  });

  it("writes a page's address as its site and path, cut in the middle where it is long", () => {
    expect(pageName("https://www.example.com/")).toBe("example.com");
    expect(pageName("https://example.com/docs/a?x=1#top")).toBe("example.com/docs/a?x=1");
    expect(pageName("https://learn.microsoft.com/en-us/azure/app-service/configure-language-dotnetcore?pivots=platform-linux"))
      .toBe("learn.microsoft.com/…/configure-language-dotnetcore?…");
    expect(pageName("https://learn.microsoft.com/en-us/dotnet/api/system.string.format", 48)).toBe("learn.microsoft.com/…/api/system.string.format");
    expect(pageName(`https://example.com/${"a".repeat(80)}`, 40)).toBe(`example.com/…${"a".repeat(27)}`);
  });

  it("names a compaction's step the same for every agent, with Claude's token counts", () => {
    const compaction = { id: "t", title: "Compact conversation", kind: "think" as const, status: "completed" as const, content: [], locations: [] };
    expect(describeCall(compaction)).toEqual({ verb: "Compacted", target: "the conversation" });
    expect(describeCall({ ...compaction, rawOutput: { trigger: "manual", preTokens: 39_986, postTokens: 8_631 } }))
      .toEqual({ verb: "Compacted", target: "the conversation · 40k → 9k tokens" });
  });

  it("counts lines and writes durations and paths as people read them", () => {
    expect(countLines(null, "x\ny\n")).toEqual({ added: 2, removed: 0 });
    expect(duration(134_000)).toBe("2m 14s");
    expect(duration(12_400)).toBe("12s");
    expect(shortPath("/repo/src/a.ts", "/repo")).toBe("src/a.ts");
  });
});

describe("review", () => {
  it("keeps a few lines of context around changes and numbers both sides", () => {
    const old = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n") + "\n";
    const next = old.replace("l10\n", "L10\n");
    const rows = diffRows(old, next);
    expect(rows.filter((row) => row.kind === "del").map((row) => [row.oldLine, row.text])).toEqual([[10, "l10"]]);
    expect(rows.filter((row) => row.kind === "add").map((row) => [row.newLine, row.text])).toEqual([[10, "L10"]]);
    expect(rows.filter((row) => row.kind === "same")).toHaveLength(6);
    // The lines before and after fold into gaps that hold them.
    expect(rows.at(0)?.kind).toBe("gap");
    expect(rows.at(0)?.hidden?.map((row) => row.text)).toEqual(["l1", "l2", "l3", "l4", "l5", "l6"]);
    expect(rows.at(-1)?.hidden).toHaveLength(7);
  });

  it("shows a run of unchanged lines too short to fold", () => {
    const old = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n";
    const rows = diffRows(old, old.replace("b\n", "B\n").replace("i\n", "I\n"));
    expect(rows.some((row) => row.kind === "gap")).toBe(false);
  });

  it("marks the words that changed in a line paired with its old version", () => {
    const rows = diffRows("let total = count + 1;\n", "let total = count + 2;\n");
    expect(rows.find((row) => row.kind === "del")?.marks).toEqual([[20, 21]]);
    expect(rows.find((row) => row.kind === "add")?.marks).toEqual([[20, 21]]);
    expect(changedWords("return a;", "throw new Error(message);")).toBeNull();
  });

  it("names a file by its name and its folder, whole for git's paths", () => {
    expect(splitPath("web/acp-view/src/main.tsx", "/repo")).toEqual({ name: "main.tsx", dir: "web/acp-view/src" });
    expect(splitPath("/repo/src/a.ts", "/repo")).toEqual({ name: "a.ts", dir: "src" });
    expect(splitPath("README.md", "/repo")).toEqual({ name: "README.md", dir: "" });
  });

  it("splits a line's colours where its changed words start and end", () => {
    const pieces = linePieces("let x = 2;", [{ content: "let", color: "k" }, { content: " x = 2;", color: "t" }], [[2, 5]]);
    expect(pieces.map((piece) => [piece.content, piece.color, !!piece.marked])).toEqual([
      ["le", "k", false], ["t", "k", true], [" x", "t", true], [" = 2;", "t", false],
    ]);
  });

  it("turns line comments into one message for the agent", () => {
    expect(commentsMessage([{ path: "/repo/src/a.ts", line: 4, code: "  return rows;", text: "Använd formatJson" }], "/repo"))
      .toBe("Comments on the changes:\n- src/a.ts, at `return rows;`: Använd formatJson");
  });
});

describe("mergeChanges", () => {
  it("takes git's counts for files it saw and adds the files only git saw", async () => {
    const { mergeChanges } = await import("./turns");
    const agent = [{ path: "/r/a.ts", added: 9, removed: 9, edits: [{ oldText: "a", newText: "b" }] }, { path: "/tmp/x", added: 1, removed: 0, edits: [] }];
    const merged = mergeChanges(agent, [{ path: "/r/a.ts", added: 2, removed: 1 }, { path: "/r/run.sh", added: 3, removed: 0 }], { from: "a", to: "b" });
    expect(merged).toEqual([
      { path: "/r/a.ts", added: 2, removed: 1, edits: [{ oldText: "a", newText: "b" }], snapshot: { from: "a", to: "b" } },
      { path: "/tmp/x", added: 1, removed: 0, edits: [] },
      { path: "/r/run.sh", added: 3, removed: 0, edits: [], snapshot: { from: "a", to: "b" } },
    ]);
    expect(mergeChanges(agent, undefined)).toBe(agent);
  });
});

describe("changedLines", () => {
  it("does not show a last line without its newline as changed", async () => {
    const { changedLines } = await import("./chips");
    const shown = changedLines({ path: "/r/notes.md", added: 1, removed: 0, edits: [{ oldText: "one\ntwo", newText: "one\ntwo\nthree" }] });
    expect(shown).toEqual({ lines: [{ sign: "+", text: "three" }], more: 0 });
  });
});

describe("countLines at the end of a file", () => {
  it("counts a line appended after a last line without its newline as one added line", () => {
    expect(countLines("one\ntwo", "one\ntwo\nthree")).toEqual({ added: 1, removed: 0 });
  });
});

describe("the conversation's changes", () => {
  it("joins a file changed in several turns, spanning git's snapshots when the first and last have one", () => {
    const edit = (newText: string) => ({ oldText: null, newText });
    const turns = [
      { changes: [{ path: "a.ts", added: 2, removed: 0, edits: [edit("x")], snapshot: { from: "t0", to: "t1" } }, { path: "b.ts", added: 1, removed: 0, edits: [edit("b")] }] },
      { changes: [] },
      { changes: [{ path: "a.ts", added: 1, removed: 1, edits: [edit("y")], snapshot: { from: "t2", to: "t3" } }, { path: "b.ts", added: 3, removed: 1, edits: [edit("c")] }] },
    ];
    expect(conversationChanges(turns)).toEqual([
      { path: "a.ts", added: 3, removed: 1, edits: [], snapshot: { from: "t0", to: "t3" } },
      { path: "b.ts", added: 4, removed: 1, edits: [edit("b"), edit("c")] },
    ]);
  });
});

describe("tool output", async () => {
  const { unfenced } = await import("./turns");
  it("drops one fence around the whole output, as Claude writes it", () => {
    expect(unfenced("```\nExit code 1\ncat: x: No such file\n```")).toBe("Exit code 1\ncat: x: No such file");
    expect(unfenced("```console\n$ ls\na\n```\n")).toBe("$ ls\na");
    expect(unfenced("plain\n```\nnot all\n```")).toBe("plain\n```\nnot all\n```");
    expect(unfenced("```\na\n```\ntext\n```\nb\n```")).toBe("```\na\n```\ntext\n```\nb\n```");
  });
});

describe("Kiro's steering notes", () => {
  it("shows what a steer note says without its brackets, drops a notice's, and hides one coming in", () => {
    expect(withoutSteeringNotes("BANANA\n\n[STEERING steer-6cb99d39: Stopped the list as asked.]")).toBe("BANANA\n\nStopped the list as asked.");
    expect(withoutSteeringNotes("Done.\n\n[STEERING notify-1: Workflow finished.]")).toBe("Done.");
    expect(withoutSteeringNotes("One [STEERING notify-2: x] two")).toBe("One two");
    expect(withoutSteeringNotes("Done.\n\n[STEERING steer-6cb9: Stopp")).toBe("Done.\n\n");
    expect(withoutSteeringNotes("No notes here")).toBe("No notes here");
  });

  it("applies to the agent's answer in a turn", () => {
    let state = reduce(emptySession(), { type: "promptSent", blocks: [text("Facts")], at: 1 });
    state = reduce(state, { type: "update", update: { sessionUpdate: "agent_message_chunk", content: text("BANANA\n[STEERING steer-1: Stopped early.]"), messageId: "m1" } });
    expect(buildTurns(state)[0].answer.map((item) => item.text)).toEqual(["BANANA\nStopped early."]);
  });
});

describe("keepUnchanged", () => {
  const start: SessionAction[] = [
    { type: "update", update: { sessionUpdate: "user_message_chunk", content: text("Först"), messageId: "u1" } },
    { type: "update", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run", kind: "execute", status: "completed" } },
    { type: "update", update: { sessionUpdate: "agent_message_chunk", content: text("Klart."), messageId: "a1" } },
    { type: "update", update: { sessionUpdate: "user_message_chunk", content: text("Sedan"), messageId: "u2" } },
    { type: "update", update: { sessionUpdate: "agent_thought_chunk", content: text("Tänker"), messageId: "th1" }, at: 10 },
    { type: "update", update: { sessionUpdate: "agent_message_chunk", content: text("Svar"), messageId: "a2" }, at: 20 },
  ];
  const state = start.reduce(reduce, emptySession());
  const before = buildTurns(state);
  const after = (...more: SessionAction[]) => keepUnchanged(before, buildTurns(more.reduce(reduce, state)));

  it("keeps a turn the update did not touch, and gives the streaming one anew", () => {
    const turns = after({ type: "update", update: { sessionUpdate: "agent_message_chunk", content: text(" mer"), messageId: "a2" }, at: 30 });
    expect(turns[0]).toBe(before[0]);
    expect(turns[1]).not.toBe(before[1]);
    expect(turns[1].answer.map((item) => item.text)).toEqual(["Svar mer"]);
  });

  it("gives a turn anew when one of its tool calls changes", () => {
    const turns = after({ type: "update", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" } });
    expect(turns[0]).not.toBe(before[0]);
    expect(turns[1]).toBe(before[1]);
  });

  it("gives the same turns as building them anew", () => {
    const chunk: SessionAction = { type: "update", update: { sessionUpdate: "agent_message_chunk", content: text(" mer"), messageId: "a2" }, at: 30 };
    expect(after(chunk)).toEqual(buildTurns([chunk].reduce(reduce, state)));
    expect(keepUnchanged(before, buildTurns(state))).toEqual(before);
    expect(keepUnchanged(before, buildTurns(state))[1]).toBe(before[1]);
  });
});


describe("an answer its agent reports after writing it", () => {
  const turnOf = (...updates: Array<Record<string, unknown>>) => buildTurns(updates
    .map((update): SessionAction => ({ type: "update", update: update as never }))
    .reduce(reduce, emptySession()))[0];
  const run = (id: string, command: string, title = "Run") => ({ sessionUpdate: "tool_call", toolCallId: id, title, kind: "execute", status: "completed", rawInput: { command } });
  const says = (words: string) => ({ sessionUpdate: "agent_message_chunk", content: text(words) });
  const cli = "/u/.agents/agents-next/bin/agents-app-control";

  it("stays the answer when only notes to the project follow it", () => {
    const turn = turnOf(says("Looking."), run("a", "git diff"), says("The report is built, tests pass."),
      run("b", `${cli} agent resolve build-it --propose "It is built; all pass." 2>/dev/null`));
    expect(turn.answer.map((item) => item.text)).toEqual(["The report is built, tests pass."]);
    expect(turn.steps.map((step) => step.type)).toEqual(["remark", "tool", "tool"]);
  });

  it("knows the agents CLI's short forms as notes, by its launcher's path or a variable", () => {
    const launcher = "'/u/.agents/agents-next/bin/agents'";
    expect(turnOf(says("It is built."), run("a", `${launcher} resolve build-it 2>/dev/null`)).answer.map((item) => item.text)).toEqual(["It is built."]);
    expect(turnOf(says("It is built."), run("a", `C=${launcher}; $C report "built" --done`)).answer.map((item) => item.text)).toEqual(["It is built."]);
    expect(turnOf(says("It is built."), run("a", `agents steps "Export" --done 1`)).answer.map((item) => item.text)).toEqual(["It is built."]);
  });

  it("goes on with what the agent says after the note", () => {
    const turn = turnOf(says("Done. Here is what changed."), run("a", `C=${cli}; $C agent report "built & committed" --done`), says("Reported it."));
    expect(turn.answer.map((item) => item.text).join("\n")).toContain("Here is what changed.");
    expect(turn.answer.map((item) => item.text).join("\n")).toContain("Reported it.");
  });

  it("is a remark when work follows, also in the note's own command", () => {
    expect(turnOf(says("Next the export."), run("a", `${cli} agent steps "Export" --done 1`), run("b", "python3 -m x")).answer).toEqual([]);
    expect(turnOf(says("Committing."), run("a", `git commit -m x && ${cli} agent report "done" --done`)).answer).toEqual([]);
    expect(turnOf(says("Starting one."), run("a", `${cli} agent spawn "Do it" --title "Do it"`)).answer).toEqual([]);
    expect(turnOf(says("Reading."), run("a", "cat report")).answer).toEqual([]);
  });

  it("knows the MCP server's tools as notes", () => {
    expect(turnOf(says("All done."), { sessionUpdate: "tool_call", toolCallId: "m", title: "mcp__agents__report", kind: "other", status: "completed", rawInput: { line: "built", state: "done" } }).answer)
      .toHaveLength(1);
  });
});

describe("withTurnTimes", () => {
  it("says since when the turn under way runs, for a page opened meanwhile", () => {
    const user = { type: "user", id: "u", text: "Go" } as never;
    const turns = [{ id: "a", user, changes: [] as FileChange[] }, { id: "b", user, changes: [] as FileChange[], startedAt: 500, endedAt: 510 }];
    expect(withTurnTimes(turns, [{ startedAt: 1, endedAt: 2 }, { startedAt: 30 }])[1].startedAt).toBe(30);
    // One sent from this page has its own.
    const sent = [{ id: "b", user: { ...(user as object), at: 500 } as never, changes: [] as FileChange[], startedAt: 500 }];
    expect(withTurnTimes(sent, [{ startedAt: 30 }])[0].startedAt).toBe(500);
  });

  it("leaves out a turn that began after the log was read, so no other turn gets its neighbour's time", () => {
    const user = { type: "user", id: "u", text: "Go" } as never;
    const turns = [{ id: "a", user, changes: [] as FileChange[] }, { id: "b", user, changes: [] as FileChange[] }, { id: "c", user, changes: [] as FileChange[], startedAt: 90 }] as Array<{ id: string; user: never; changes: FileChange[]; startedAt?: number; endedAt?: number }>;
    expect(withTurnTimes(turns, [{ startedAt: 1, endedAt: 2 }, { startedAt: 3, endedAt: 9 }], 1).map((turn) => [turn.startedAt, turn.endedAt])).toEqual([[1, 2], [3, 9], [90, undefined]]);
  });

  it("gives replayed turns the times the log has, lined up from the end", () => {
    const turns = [{ id: "a", changes: [] }, { id: "b", changes: [] }, { id: "c", startedAt: 50, endedAt: 60, changes: [] }] as Array<{ id: string; startedAt?: number; endedAt?: number; changes: FileChange[] }>;
    const shown = withTurnTimes(turns, [{ startedAt: 30 }, { startedAt: 40, endedAt: 45 }]);
    // The first is older than the log; the second the log never saw end; the last keeps its own.
    expect(shown).toEqual(turns);
    const timed = withTurnTimes([{ id: "a", changes: [] }, { id: "b", changes: [] }] as Array<{ id: string; startedAt?: number; endedAt?: number; changes: FileChange[] }>,
      [{ startedAt: 1, endedAt: 2 }, { startedAt: 3, endedAt: 9, diffs: [{ path: "/a.md", oldText: "x\n", newText: "y\nz\n" }] }]);
    expect(timed[0]).toEqual({ id: "a", startedAt: 1, endedAt: 2, changes: [] });
    expect(timed[1].changes).toEqual([{ path: "/a.md", added: 2, removed: 1, edits: [{ oldText: "x\n", newText: "y\nz\n" }] }]);
  });
});

describe("a coordinator's quiet turn", () => {
  const call = (title: string, kind: ToolKind | undefined, rawInput: unknown, status: ToolStatus = "completed"): ToolCall => ({ id: "q", title, kind, status, content: [], locations: [], rawInput });
  it("is told by the call that ended it quiet", () => {
    expect(isQuietCall(call("Run", "execute", { command: "/Users/p/.agents/agents/bin/agents-app-control agent quiet" }))).toBe(true);
    expect(isQuietCall(call("Run", "execute", { command: "agents quiet" }))).toBe(true);
    expect(isQuietCall(call("Run", "execute", { command: "'/Users/p/.agents/agents-next/bin/agents' quiet --json" }))).toBe(true);
    expect(isQuietCall(call("Run", "execute", { command: ["agents", "app", "agent", "quiet", "--json"] }))).toBe(true);
    expect(isQuietCall(call("mcp__agents__quiet", "other", {}))).toBe(true);
    expect(isQuietCall(call("Run", "execute", { command: "agents-app-control agent status" }))).toBe(false);
    expect(isQuietCall(call("Run", "execute", { command: "echo quiet" }))).toBe(false);
    expect(isQuietCall(call("Run", "execute", { command: "agents quiet" }, "failed"))).toBe(false);
    expect(ranQuiet({ steps: [{ type: "remark", id: "r", text: "Nothing for Peter" }, { type: "tool", id: "t", call: call("Run", "execute", { command: "agents quiet" }) }] })).toBe(true);
  });
});

describe("a turn's text below its steps", () => {
  const agent = (id: string, text: string) => ({ type: "agent" as const, id, text });
  const read: ToolCall = { id: "t", title: "Read", kind: "read", status: "completed", content: [], locations: [] };
  const turn = { steps: [{ type: "remark" as const, id: "r", text: "I look first." }, { type: "tool" as const, id: "t", call: read }], answer: [agent("a", "Found it.")] };
  const at = { working: true, phone: false, results: false };
  it("is among the steps until the turn ends, and on a phone below them from its first word", () => {
    expect(saidBelow(turn, at)).toEqual([]);
    expect(saidBelow({ ...turn, steps: [] }, at)).toEqual(turn.answer);
    expect(saidBelow(turn, { ...at, working: false })).toEqual(turn.answer);
    expect(saidBelow(turn, { ...at, phone: true })).toEqual(turn.answer);
  });

  it("has all it said at Results on a phone while it works, as one text", () => {
    expect(saidBelow(turn, { working: true, phone: true, results: true })).toEqual([agent("r", "I look first."), ...turn.answer]);
    expect(saidBelow(turn, { working: false, phone: true, results: true })).toEqual(turn.answer);
  });

  it("is nothing before there is a word", () => {
    expect(saidBelow({ steps: [], answer: [agent("a", "\n")] }, { ...at, phone: true })).toEqual([]);
  });
});

describe("the mark a quiet turn ends on", () => {
  const agent = (id: string, text: string) => ({ type: "agent" as const, id, text });
  it("is no part of the answer, and an answer of only the mark is none", () => {
    expect(withoutQuietMark([agent("a", "·")])).toEqual([]);
    expect(withoutQuietMark([agent("a", "\n · \n")])).toEqual([]);
    expect(withoutQuietMark([agent("a", "Two files are done.\n\n·")])).toEqual([agent("a", "Two files are done.")]);
    expect(withoutQuietMark([agent("a", "Two files are done."), agent("b", "·"), agent("c", " ")])).toEqual([agent("a", "Two files are done.")]);
  });

  it("leaves a mark that ends no line of its own, or comes before more text", () => {
    for (const text of ["Waiting. ·", "·\nDone.", "Done."]) {
      const answer = [agent("a", text)];
      expect(withoutQuietMark(answer)).toBe(answer);
    }
  });

  it("does not show as the latest text under Working", () => {
    expect(latestSaid({ steps: [{ type: "remark", id: "r", text: "Now the logs." }], answer: [agent("a", "·")] })).toEqual({ id: "r", text: "Now the logs.", writing: false });
  });
});

describe("what an agent says to the user mid-turn", () => {
  const agent = (id: string, text: string) => ({ type: "agent" as const, id, text });
  const remark = (id: string, text: string) => ({ type: "remark" as const, id, text });
  it("is only its latest text: the answer it is writing, else its last remark", () => {
    expect(latestSaid({ steps: [], answer: [] })).toBeUndefined();
    expect(latestSaid({ steps: [], answer: [agent("a1", "Let me check.")] })).toEqual({ id: "a1", text: "Let me check.", writing: true });
    const later = { steps: [remark("r1", "First a long paragraph about the plan."), remark("r2", "Now the logs.")], answer: [] };
    expect(latestSaid(later)).toEqual({ id: "r2", text: "Now the logs.", writing: false });
    expect(latestSaid({ ...later, answer: [agent("a2", "Done.")] })).toEqual({ id: "a2", text: "Done.", writing: true });
  });

  it("after a post, only what came after it", () => {
    const tool = (id: string, startedAt: number) => ({ type: "tool" as const, id, call: { id, title: id, status: "completed" as const, content: [], locations: [], startedAt } });
    const post = "2026-12-19T09:00:05.000Z";
    const steps = [remark("r1", "Before the post."), tool("t1", Date.parse("2026-12-19T09:00:01.000Z"))];
    expect(latestSaid({ steps, answer: [] })).toEqual({ id: "r1", text: "Before the post.", writing: false });
    expect(latestSaid({ steps, answer: [] }, post)).toBeUndefined();
    const after = [...steps, tool("t2", Date.parse("2026-12-19T09:00:06.000Z"))];
    expect(latestSaid({ steps: after, answer: [] }, post)).toBeUndefined();
    expect(latestSaid({ steps: [...after, remark("r2", "After it.")], answer: [] }, post)).toEqual({ id: "r2", text: "After it.", writing: false });
  });
});

describe("the live text under a work row", () => {
  it("is only the turn that row stands for, never the one before it", () => {
    const since = "2026-12-04T15:00:10.000Z";
    expect(liveTurnIsSince({ startedAt: Date.parse("2026-12-04T15:00:11.000Z") }, since)).toBe(true);
    // The previous turn, still the session's newest while the new message has not reached it.
    expect(liveTurnIsSince({ startedAt: Date.parse("2026-12-04T14:58:00.000Z") }, since)).toBe(false);
    expect(liveTurnIsSince({}, since)).toBe(false);
    expect(liveTurnIsSince({ startedAt: 1 }, undefined)).toBe(true);
  });
});

describe("a Working block that began at a post", () => {
  const tool = (id: string, startedAt?: number) => ({ type: "tool" as const, id, call: { id, title: id, status: "completed" as const, content: [], locations: [], ...(startedAt !== undefined ? { startedAt } : {}) } });
  const at = (second: number) => Date.parse(`2026-12-07T09:00:${String(second).padStart(2, "0")}.000Z`);
  it("holds the steps after the last one that began before the post, a remark with the step before it", () => {
    const steps = [tool("read", at(1)), { type: "remark" as const, id: "r1", text: "Now the post." }, tool("post", at(10)), { type: "remark" as const, id: "r2", text: "Next, the tests." }, tool("test", at(13))];
    expect(stepsSince(steps, "2026-12-07T09:00:12.000Z").map((step) => step.id)).toEqual(["r2", "test"]);
    expect(stepsSince(steps, "2026-12-07T09:00:30.000Z")).toEqual([]);
    expect(stepsSince(steps, undefined)).toEqual(steps);
  });
});
