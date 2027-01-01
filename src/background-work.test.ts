import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseProcessTable } from "./app-control/processes.js";
import { backgroundWaitMs, ClaudeBackground, commandsUnder, elapsedSeconds, readBackground, stoppedLine, taskWords, waitWords, writeBackground, type BackgroundTask } from "./background-work.js";

describe("the commands an agent's processes show", () => {
  // pid ppid pgid tpgid tty stat ucomm args
  const table = parseProcessTable(`
  10     1    10    10 ttys001  Ss   zsh              /bin/zsh -c agents acp-session --agent codex-acp
  11    10    10    10 ttys001  S+   agents           agents acp-session --agent codex-acp
  12    11    10    10 ttys001  S+   node             node /x/codex/vendor/codex app-server
  13    12    10    10 ttys001  S+   codex            /x/codex app-server --listen ws://127.0.0.1:1
  20    13    20     0 ??       Ss   zsh              /bin/zsh -lc npm test && npm run build
  21    20    20     0 ??       S    node             node npm test
  22    21    20     0 ??       S    sh               sh -c vitest run
  30    13    10     0 ??       S    sh               sh -c my-mcp-server
  40    13    40     0 ??       Ss   zsh              /bin/zsh -i
  50     1    50     0 ??       Ss   zsh              /bin/zsh -c sleep 100
  60     1    60    60 ttys002  S+   2.1.358          claude --model opus
  61    60    61     0 ??       Ss   zsh              /bin/zsh -c source /x/snapshot.sh 2>/dev/null || true && eval 'npm test; echo done' < /dev/null && pwd -P >| /tmp/cwd`);
  const elapsed = () => new Map([[13, 600], [20, 120], [30, 599]]);

  it("finds the shell that runs a command right under the agent, and nothing else", () => {
    expect(commandsUnder(10, { table, elapsed, now: 1_000_000 })).toEqual([{ id: "20", what: "npm test && npm run build", since: 880_000, pid: 20 }]);
  });
  it("names the command Claude Code was given, not the shell setup around it", () => {
    expect(commandsUnder(60, { table, elapsed: () => new Map([[60, 900], [61, 30]]) }).map((task) => task.what)).toEqual(["npm test; echo done"]);
  });
  it("finds none once the command has ended", () => {
    expect(commandsUnder(10, { table, elapsed: () => new Map([[13, 600]]) })).toEqual([]);
  });
  it("reads how long a process has run", () => {
    expect(["00:07", "12:03", "1:00:00", "2-01:00:01"].map(elapsedSeconds)).toEqual([7, 723, 3600, 176_401]);
  });
});

describe("the limit and the words", () => {
  it("waits three hours, or what a test asks", () => {
    expect(backgroundWaitMs({})).toBe(3 * 3_600_000);
    expect(backgroundWaitMs({ AGENTS_BACKGROUND_WAIT_MS: "90000" })).toBe(90_000);
    expect([waitWords(3 * 3_600_000), waitWords(3_600_000), waitWords(90 * 60_000)]).toEqual(["3 hours", "1 hour", "90 minutes"]);
  });
  it("names what was stopped", () => {
    const task = (what: string) => ({ id: what, what, since: 0 });
    expect(taskWords([task("npm  test"), task("b"), task("c")])).toBe('"npm test" and 2 more');
    expect(stoppedLine([task("npm test")], "3 hours")).toMatch(/^Your background command "npm test" was stopped: you had been idle for 3 hours/);
  });
  it("tells an agent whose wake-up its rest took away how to set one that stays", () => {
    const wake = { id: "loop", what: "the tests", since: 0, wakesAt: 1 };
    const line = stoppedLine([wake], "3 hours");
    expect(line).toMatch(/^Your wake-up "the tests" was lost: you had been idle for 3 hours/);
    expect(line).toContain("agents remind");
    expect(line).not.toContain("agents watch");
    expect(stoppedLine([{ id: "b", what: "npm test", since: 0 }, wake])).toMatch(/^Your background command "npm test" was stopped, and wake-up "the tests" was lost:/);
  });
  it("keeps the list by its run", () => {
    const dir = mkdtempSync(join(tmpdir(), "background-"));
    try {
      const tasks = [{ id: "a", what: "npm test", since: 1 }];
      writeBackground(dir, "run-1", tasks);
      expect(readBackground(dir, "run-1")).toEqual({ tasks, at: expect.any(Number) });
      expect(readBackground(dir, "run-2")).toBeUndefined();
      writeBackground(dir, "run-1", undefined);
      expect(readBackground(dir, "run-1")).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("what Claude says beside ACP", () => {
  const S = "s1";
  const raw = (message: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", method: "_claude/sdkMessage", params: { sessionId: S, message } });
  const system = (subtype: string, more: Record<string, unknown> = {}) => raw({ type: "system", subtype, ...more });
  const update = (sessionUpdate: string, _meta?: unknown) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: S, update: { sessionUpdate, content: { type: "text", text: "Hi" }, _meta } } });
  const prompt = (id: string) => JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: S, prompt: [] } });
  const setup = () => {
    const heard: string[] = [];
    let tasks: BackgroundTask[] = [];
    const claude = new ClaudeBackground({
      onTasks: (_id, now) => { tasks = now; },
      onTurnStart: (_id, why) => heard.push(`start ${why}`),
      onTurnEnd: (_id, reason) => heard.push(`end ${reason}`),
    });
    return { claude, heard, tasks: () => tasks };
  };

  it("asks for it as a session opens, and keeps it from the views", () => {
    const { claude, tasks } = setup();
    const opened = JSON.parse(claude.clientLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: S, _meta: { other: 1 } } })));
    expect(opened.params._meta.other).toBe(1);
    expect(opened.params._meta.claudeCode.emitRawSDKMessages).toContainEqual({ type: "system", subtype: "background_tasks_changed" });
    expect(claude.agentLine(system("background_tasks_changed", { tasks: [{ task_id: "b1", description: "Run the tests", start_time: 5 }, { task_id: "w", description: "watch", ambient: true }] }))).toBeUndefined();
    expect(tasks()).toEqual([{ id: "b1", what: "Run the tests", since: 5 }]);
    claude.agentLine(system("background_tasks_changed", { tasks: [] }));
    expect(tasks()).toEqual([]);
  });

  it("keeps the wake-ups Claude sets for itself until they come or are taken back", () => {
    const { claude, tasks } = setup();
    // As claude-agent-acp 2027-01-01 sends them: what was asked, then the tool's own answer.
    const tool = (toolCallId: string, toolName: string, rawInput: unknown, toolResponse: unknown) => {
      for (const more of [{ rawInput, _meta: { claudeCode: { toolName } } }, { _meta: { claudeCode: { toolName, toolResponse } } }]) {
        claude.agentLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: S, update: { sessionUpdate: "tool_call_update", toolCallId, ...more } } }));
      }
    };
    const soon = Date.now() + 3_600_000;
    tool("t1", "CronCreate", { cron: "0 9 * * *", prompt: "look at CI" }, { id: "c1", recurring: true, nextFireAt: soon });
    tool("t2", "ScheduleWakeup", { delaySeconds: 60, reason: "the build", prompt: "go on" }, { scheduledFor: soon });
    tool("t3", "ScheduleWakeup", { delaySeconds: 90, reason: "the tests", prompt: "go on" }, { scheduledFor: soon + 1 });
    expect(tasks()).toEqual([{ id: "c1", what: "look at CI", since: expect.any(Number), wakesAt: soon }, { id: "loop", what: "the tests", since: expect.any(Number), wakesAt: soon + 1 }]);
    // Beside its commands, whose list comes whole.
    claude.agentLine(system("background_tasks_changed", { tasks: [{ task_id: "b1", description: "npm test", start_time: 5 }] }));
    expect(tasks().map((task) => task.id)).toEqual(["b1", "c1", "loop"]);
    claude.agentLine(system("background_tasks_changed", { tasks: [] }));
    tool("t4", "ScheduleWakeup", { stop: true }, { scheduledFor: 0, stopped: true });
    tool("t5", "CronDelete", { id: "c1" }, { id: "c1" });
    expect(tasks()).toEqual([]);
    // One that has come is over as the turn it starts begins; one that comes again stays.
    tool("t6", "CronCreate", { prompt: "once" }, { id: "c2", recurring: false, nextFireAt: Date.now() - 1 });
    tool("t7", "CronCreate", { prompt: "daily" }, { id: "c3", recurring: true, nextFireAt: Date.now() - 1 });
    claude.agentLine(system("session_state_changed", { state: "running" }));
    expect(tasks().map((task) => task.id)).toEqual(["c3"]);
  });

  it("says when Claude begins a turn by itself, why, and when it ends", () => {
    const { claude, heard } = setup();
    claude.clientLine(prompt("p1"));
    claude.agentLine(system("session_state_changed", { state: "running" }));
    claude.agentLine(update("agent_message_chunk"));
    claude.agentLine(JSON.stringify({ jsonrpc: "2.0", id: "p1", result: { stopReason: "end_turn" } }));
    claude.agentLine(system("session_state_changed", { state: "idle" }));
    // What still comes of the turn that ended begins none.
    claude.agentLine(update("agent_message_chunk"));
    expect(heard).toEqual([]);
    claude.agentLine(system("task_notification", { summary: 'Background command "Run the tests" completed (exit code 0)' }));
    claude.agentLine(system("session_state_changed", { state: "running" }));
    claude.agentLine(update("agent_thought_chunk"));
    claude.agentLine(update("agent_message_chunk"));
    claude.agentLine(raw({ type: "result" }));
    claude.agentLine(system("session_state_changed", { state: "idle" }));
    expect(heard).toEqual(['start A background command ended: Background command "Run the tests" completed (exit code 0)', "end end_turn"]);
  });

  it("ends its own turn where a prompt's begins, and says one that was stopped", () => {
    const { claude, heard } = setup();
    claude.agentLine(system("session_state_changed", { state: "running" }));
    claude.agentLine(update("tool_call", { claudeCode: { parentToolUseId: "sub" } }));
    expect(heard).toEqual([]);
    claude.agentLine(update("tool_call"));
    claude.clientLine(prompt("p2"));
    claude.agentLine(update("tool_call"));
    expect(heard).toEqual(["start It went on by itself", "end end_turn"]);
    claude.agentLine(JSON.stringify({ jsonrpc: "2.0", id: "p2", result: {} }));
    claude.agentLine(update("tool_call"));
    claude.clientLine(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: S } }));
    claude.agentLine(system("session_state_changed", { state: "idle" }));
    expect(heard.slice(2)).toEqual(["start It went on by itself", "end cancelled"]);
  });
});
