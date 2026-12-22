import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startAcpHost, type AcpHost } from "./acp-host.js";
import { parseSessionLog, sessionLogPath } from "./session-log.js";
import { ENVELOPE_CLOSE, envelopeOpening } from "./agent-envelope.js";
import { markTurnQuiet } from "./app-control/conversation.js";
import { appendEntry, appendRun, readRecord } from "./app-control/record.js";

// A stand-in agent with one session: a prompt streams two chunks and ends the turn.
const AGENT = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake-1" } });
  else if (msg.method === "session/prompt") {
    for (const text of ["Hel", "lo"]) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

describe("the ACP host's session log", () => {
  let dir: string;
  let host: AcpHost | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "acp-log-host-"));
    mkdirSync(join(dir, "web"), { recursive: true });
    writeFileSync(join(dir, "web", "index.html"), "<!doctype html>");
  });
  afterEach(async () => {
    await host?.close();
    host = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const start = () => startAcpHost({
    paneId: "%7",
    agent: { id: "test-acp", name: "Test" },
    runtimeTempDir: join(dir, "rt"),
    webRoot: join(dir, "web"),
    cwd: dir,
    agentCommand: { command: process.execPath, args: ["-e", AGENT], env: process.env },
    sessionLog: { harness: "test", root: join(dir, "sessions"), origin: () => ({ pane: "%7" }) },
  });
  const kinds = () => parseSessionLog(readFileSync(sessionLogPath("test", "fake-1", join(dir, "sessions")), "utf8")).map((line) => [line.kind, line.text ?? null]);

  it("writes what a view's agent draws", async () => {
    host = await start();
    const ws = new WebSocket(`${host.url.replace("http", "ws")}/acp?token=${encodeURIComponent(host.token)}`, { headers: { Origin: host.url } });
    const answers = new Map<number, unknown>();
    ws.on("message", (data) => { const m = JSON.parse(String(data)); if (m.id !== undefined && m.method === undefined) answers.set(m.id, m.result); });
    await new Promise((resolve) => ws.once("open", resolve));
    const ask = async (id: number, method: string, params: Record<string, unknown>) => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      for (let i = 0; i < 100 && !answers.has(id); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      return answers.get(id);
    };
    await ask(1, "initialize", { protocolVersion: 1 });
    await ask(2, "session/new", { cwd: dir, mcpServers: [] });
    await ask(3, "session/prompt", { sessionId: "fake-1", prompt: [{ type: "text", text: "Hi" }] });
    ws.close();
    expect(kinds()).toEqual([["start", null], ["user", "Hi"], ["agent", "Hello"], ["turnEnd", null]]);
  });

  it("tells a thread's own page its title and brief, and nothing on another pane", async () => {
    const program = join(dir, "program");
    mkdirSync(join(program, "tasks", "fix"), { recursive: true });
    writeFileSync(join(program, "tasks", "fix", "task.json"), JSON.stringify({ title: "Fixa inloggningen" }));
    writeFileSync(join(program, "tasks", "fix", "brief.md"), "# Task: fix\n\n## Brief\n\nROLE: worker\n\n## Goal\n\nThe login works again.\n\n## How to work here\n\nRead WORKER.md.\n");
    let own: { program: string; task: string } | undefined = { program, task: "fix" };
    host = await startAcpHost({
      paneId: "%7", agent: { id: "test-acp", name: "Test" }, runtimeTempDir: join(dir, "rt"), webRoot: join(dir, "web"), cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", AGENT], env: process.env },
      ownThread: () => own,
    });
    const auth = { headers: { Authorization: `Bearer ${host.token}` } };
    const read = async () => (await (await fetch(`${host!.url}/api/thread`, auth)).json()) as { thread: unknown };
    expect(await read()).toEqual({ thread: { task: "fix", program, title: "Fixa inloggningen", brief: "## Goal\n\nThe login works again." } });
    own = undefined;
    expect(await read()).toEqual({ thread: null });
  });

  it("stops the turn of the session it holds when the app asks, and says so when it holds none", async () => {
    host = await start();
    const post = () => fetch(`${host!.url}/api/cancel`, { method: "POST", headers: { Authorization: `Bearer ${host!.token}` } });
    expect((await post()).status).toBe(409);
    await host.startHostedSession();
    expect((await post()).status).toBe(200);
  });

  it("writes the host's own session, its prompts included", async () => {
    host = await start();
    expect(await host.startHostedSession()).toBe("fake-1");
    await host.hostedPrompt("The brief");
    expect(kinds()).toEqual([["start", null], ["user", "The brief"], ["agent", "Hello"], ["turnEnd", null]]);
  });
});

// A stand-in agent whose session holds an earlier turn: loading it replays a long paragraph to the
// user and a tool after it, as a real agent's session/load does. A prompt answers in a word, or
// (REPLY=long) with such a paragraph and a tool after it.
const REPLAYING_AGENT = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const said = "Det här är ett gammalt svar till användaren, skrivet i en tidigare omgång. ".repeat(4);
const tool = (sessionId, id) => update(sessionId, { sessionUpdate: "tool_call", toolCallId: id, title: "Read", status: "completed" });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake-1" } });
  else if (msg.method === "session/load") {
    update(msg.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: said } });
    tool(msg.params.sessionId, "t1");
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const long = JSON.stringify(msg.params.prompt).includes("long");
    update(msg.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: long ? said : "Klart." } });
    if (long) tool(msg.params.sessionId, "t2");
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

// A stand-in agent that answers every prompt with a paragraph to the user and nothing else.
const PARAGRAPH_AGENT = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake-1" } });
  else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Jag stannar här.\\n\\nInget mer görs i den här tråden förrän du säger till." } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

// A stand-in agent that posts (a tool), reads something (another tool, a second later) and ends its
// turn restating its post in a paragraph, as a Kiro did.
const POSTS_THEN_RESTATES_AGENT = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake-1" } });
  else if (msg.method === "session/prompt") {
    const id = msg.params.sessionId;
    update(id, { sessionUpdate: "tool_call", toolCallId: "t1", title: "post", status: "completed" });
    setTimeout(() => {
      update(id, { sessionUpdate: "tool_call", toolCallId: "t2", title: "Read", status: "completed" });
      update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Svaret i korthet: det fungerar.\\n\\nJag har postat detaljerna till dig." } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 1200);
  } else if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

// A stand-in Claude: each turn says its session's running cost (COSTS, one per prompt); /compact
// compacts, fails in a step of its own, or answers that its limit is reached and compacts nothing.
const COSTED_AGENT = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const costs = JSON.parse(process.env.COSTS);
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake-1" } });
  else if (msg.method === "session/prompt") {
    const id = msg.params.sessionId;
    const text = msg.params.prompt[0].text;
    const step = (status, content) => { update(id, { sessionUpdate: "tool_call", toolCallId: "c1", title: "Compact conversation", kind: "think", status: "in_progress" }); update(id, { sessionUpdate: "tool_call_update", toolCallId: "c1", status, ...(content ? { content: [{ type: "content", content: { type: "text", text: content } }] } : {}) }); };
    if (text === "/compact" && process.env.COMPACT === "limit") update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "You've hit your session limit" } });
    else if (text === "/compact" && process.env.COMPACT === "failed") step("failed", "Compaction failed: the API is overloaded");
    else if (text === "/compact" && process.env.COMPACT === "silent") step("completed");
    else if (text === "/compact") { step("completed"); update(id, { sessionUpdate: "usage_update", used: 14000, size: 1000000 }); }
    else { update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "·" } }); update(id, { sessionUpdate: "usage_update", used: 200000, size: 1000000, cost: { amount: costs.shift(), currency: "USD" } }); }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

// A private tmux server: never the user's (whose $TMUX the host's tmux calls would otherwise reach).
describe.skipIf(!hasTmux)("a home subagent's host loading its session again", () => {
  let dir: string;
  let host: AcpHost | undefined;
  let socket: string;
  const savedTMUX = process.env.TMUX;
  const savedEntry = process.argv[1];
  const tmux = (...args: string[]) => execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf-8" }).trim();
  beforeEach(() => {
    dir = mkdtempSync(join("/tmp", "acp-replay-"));
    mkdirSync(join(dir, "web"), { recursive: true });
    writeFileSync(join(dir, "web", "index.html"), "<!doctype html>");
    socket = join(dir, "s");
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "t", "sh");
    process.env.TMUX = `${socket},0,0`;
    // What the host would start as the program's supervisor exits at once (a test starts none).
    writeFileSync(join(dir, "exits.js"), "");
    process.argv[1] = join(dir, "exits.js");
  });
  afterEach(async () => {
    await host?.close();
    host = undefined;
    process.argv[1] = savedEntry;
    if (savedTMUX === undefined) delete process.env.TMUX; else process.env.TMUX = savedTMUX;
    spawnSync("tmux", ["-S", socket, "kill-server"]);
    rmSync(dir, { recursive: true, force: true });
  });

  const queued = (program: string) => { try { return readdirSync(join(program, ".queue", "coordinator-uuid")).length; } catch { return 0; } };

  it("tells its coordinator what its agent writes in a turn, and nothing of what a replay says", async () => {
    const pane = tmux("display-message", "-p", "-t", "t", "#{pane_id}");
    tmux("set-option", "-p", "-t", pane, "@agents_run", "run-home-1");
    tmux("set-option", "-p", "-t", pane, "@agents_parent", "coordinator-uuid");
    const program = join(dir, "program");
    mkdirSync(join(program, "tasks", "fix"), { recursive: true });
    writeFileSync(join(program, "tasks", "fix", "task.json"), JSON.stringify({ title: "Fix" }));
    host = await startAcpHost({
      paneId: pane, agent: { id: "test-acp", name: "Test" }, runtimeTempDir: join(dir, "rt"), webRoot: join(dir, "web"), cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", REPLAYING_AGENT], env: process.env },
      sessionLog: { harness: "test", root: join(dir, "sessions"), origin: () => ({ pane }) },
      ownThread: () => ({ program, task: "fix" }),
    });
    expect(await host.startHostedSession()).toBe("fake-1");
    await host.hostedPrompt("Say it long");
    for (let i = 0; i < 50 && queued(program) === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(queued(program)).toBe(1);
    // Its agent opens the session again (it woke from a rest, as after the app started again)
    // and replays it: the old paragraph is no news to anybody.
    expect(await host.startHostedSession("fake-1")).toBe("fake-1");
    await host.hostedPrompt("Short now");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(queued(program)).toBe(1);
  });

  it("does not ask a thread to post what it wrote in a turn that posted (feedback 2026-12-11)", async () => {
    const pane = tmux("display-message", "-p", "-t", "t", "#{pane_id}");
    tmux("set-option", "-p", "-t", pane, "@agents_run", "run-home-1");
    tmux("set-option", "-p", "-t", pane, "@agents_parent", "coordinator-uuid");
    const program = join(dir, "program");
    const record = join(program, "tasks", "fix");
    mkdirSync(record, { recursive: true });
    writeFileSync(join(record, "task.json"), JSON.stringify({ title: "Fix" }));
    host = await startAcpHost({
      paneId: pane, agent: { id: "test-acp", name: "Test" }, runtimeTempDir: join(dir, "rt"), webRoot: join(dir, "web"), cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", POSTS_THEN_RESTATES_AGENT], env: process.env },
      sessionLog: { harness: "test", root: join(dir, "sessions"), origin: () => ({ pane }) },
      ownThread: () => ({ program, task: "fix" }),
    });
    expect(await host.startHostedSession()).toBe("fake-1");
    const ends = () => readRecord(record).filter((entry) => entry.kind === "turn" && entry.phase === "end").map((entry) => entry.outcome);
    // Its post tool records the post a moment into the turn.
    const posting = setTimeout(() => appendEntry(record, { kind: "post", text: "Det fungerar: detaljerna nedan." }), 200);
    await host.hostedPrompt(`${envelopeOpening({ kind: "message", from: "coordinator" })}\nFungerar det?\n${ENVELOPE_CLOSE}`);
    for (let i = 0; i < 150 && ends().length < 1; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    // An ask to post would start a turn of its own at once.
    await new Promise((resolve) => setTimeout(resolve, 600));
    clearTimeout(posting);
    expect(readRecord(record).filter((entry) => entry.kind === "turn" && entry.phase === "start")).toHaveLength(1);
    expect(ends()).toEqual(["ok"]);
  });

  it("does not ask a thread to post after a turn it ended quiet, unless the user's message began it (feedback 2026-12-08)", async () => {
    const pane = tmux("display-message", "-p", "-t", "t", "#{pane_id}");
    tmux("set-option", "-p", "-t", pane, "@agents_run", "run-home-1");
    tmux("set-option", "-p", "-t", pane, "@agents_parent", "coordinator-uuid");
    const program = join(dir, "program");
    const record = join(program, "tasks", "fix");
    mkdirSync(record, { recursive: true });
    writeFileSync(join(record, "task.json"), JSON.stringify({ title: "Fix" }));
    host = await startAcpHost({
      paneId: pane, agent: { id: "test-acp", name: "Test" }, runtimeTempDir: join(dir, "rt"), webRoot: join(dir, "web"), cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", PARAGRAPH_AGENT], env: process.env },
      sessionLog: { harness: "test", root: join(dir, "sessions"), origin: () => ({ pane }) },
      ownThread: () => ({ program, task: "fix" }),
    });
    expect(await host.startHostedSession()).toBe("fake-1");
    const ends = () => readRecord(record).filter((entry) => entry.kind === "turn" && entry.phase === "end").map((entry) => entry.outcome);
    const settle = async (count: number) => {
      for (let i = 0; i < 100 && ends().length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 300));
    };
    const line = (from: string, text: string) => `${envelopeOpening({ kind: "message", from })}\n${text}\n${ENVELOPE_CLOSE}`;

    // Its coordinator said stop and post nothing; it ends the turn quiet: no ask to post follows.
    markTurnQuiet(record);
    await host.hostedPrompt(line("coordinator", "Stanna och posta inget."));
    await settle(1);
    expect(ends()).toEqual(["quiet"]);

    // Without the mark the same turn is asked to post what it wrote: a second turn follows.
    await host.hostedPrompt(line("coordinator", "Stanna och posta inget."));
    await settle(3);
    expect(ends()).toEqual(["quiet", "ok", "ok"]);

    // A turn the user's own message began wants its answer, quiet or not.
    markTurnQuiet(record);
    await host.hostedPrompt(line("user", "Hur går det?"));
    await settle(5);
    expect(ends()).toEqual(["quiet", "ok", "ok", "ok", "ok"]);
  });

  const claudeHost = async (run: string, costs: number[], compact = "ok") => {
    const pane = tmux("display-message", "-p", "-t", "t", "#{pane_id}");
    tmux("set-option", "-p", "-t", pane, "@agents_run", run);
    const program = join(dir, "program");
    const record = join(program, "tasks", "fix");
    mkdirSync(record, { recursive: true });
    writeFileSync(join(record, "task.json"), JSON.stringify({ title: "Fix" }));
    host = await startAcpHost({
      paneId: pane, agent: { id: "claude-acp", name: "Claude" }, historyAgent: "claude", runtimeTempDir: join(dir, "rt"), webRoot: join(dir, "web"), cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", COSTED_AGENT], env: { ...process.env, COSTS: JSON.stringify(costs), COMPACT: compact } },
      sessionLog: { harness: "claude", root: join(dir, "sessions"), origin: () => ({ pane }) },
      ownThread: () => ({ program, task: "fix" }),
    });
    const ends = () => readRecord(record).filter((entry) => entry.kind === "turn" && entry.phase === "end");
    const prompt = async (text: string) => {
      const count = ends().length;
      await host!.hostedPrompt(text);
      for (let i = 0; i < 100 && ends().length <= count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      return ends().at(-1)!;
    };
    return { record, prompt };
  };
  const line = `${envelopeOpening({ kind: "message", from: "coordinator" })}\nFor your information.\n${ENVELOPE_CLOSE}`;

  it("gives a session's first turn after a rest its own cost, not all the session has cost (2026-12-22)", async () => {
    const first = await claudeHost("run-1", [2, 2.5]);
    appendRun(first.record, { id: "run-1", agent: "claude", session: "fake-1", start: "fresh", startedAt: new Date().toISOString() });
    expect(await host!.startHostedSession()).toBe("fake-1");
    expect((await first.prompt(line)).usage?.cost?.amount).toBe(2);
    expect((await first.prompt(line)).usage?.cost?.amount).toBe(0.5);
    await host!.close();
    // It rested; its next run resumes the session, whose total goes on.
    const next = await claudeHost("run-2", [3.4, 0.1]);
    appendRun(next.record, { id: "run-2", agent: "claude", session: "fake-1", start: "continued", startedAt: new Date().toISOString() });
    expect(await host!.startHostedSession("fake-1")).toBe("fake-1");
    expect((await next.prompt(line)).usage?.cost?.amount).toBe(0.9);
    // A total that began again is the turn's own.
    expect((await next.prompt(line)).usage?.cost?.amount).toBe(0.1);
    await host!.close();
    // One whose total before it nobody knows says no cost, rather than the session's.
    rmSync(join(next.record, "usage.json"));
    const lost = await claudeHost("run-3", [9]);
    appendRun(lost.record, { id: "run-3", agent: "claude", session: "fake-1", start: "continued", startedAt: new Date().toISOString() });
    expect(await host!.startHostedSession("fake-1")).toBe("fake-1");
    expect((await lost.prompt(line)).usage?.cost).toBeUndefined();
  });

  it("says a turn's cost holds the compaction before it, and a compaction that did nothing failed", async () => {
    const compact = async (run: string, how: string) => {
      const { record, prompt } = await claudeHost(run, [1, 1.3], how);
      expect(await host!.startHostedSession()).toBe("fake-1");
      await prompt(line);
      writeFileSync(join(record, "compacting.json"), JSON.stringify({ run, at: new Date().toISOString(), by: "rest" }));
      const end = await prompt("/compact");
      const after = await prompt(line);
      await host!.close();
      return { end, after };
    };
    const ok = await compact("run-ok", "ok");
    expect(ok.end).toMatchObject({ outcome: "compacted", usage: { read: false, why: expect.stringMatching(/next turn/) } });
    expect(ok.after.usage).toMatchObject({ cost: { amount: 0.3 }, costWith: "compaction" });
    // One that says nothing of its size afterwards leaves no size, and what the session had cost still counts.
    expect((await compact("run-silent", "silent")).after.usage).toMatchObject({ cost: { amount: 0.3 }, costWith: "compaction" });
    const limit = await compact("run-limit", "limit");
    expect(limit.end).toMatchObject({ outcome: "compact-failed", why: "You've hit your session limit" });
    expect(limit.after.usage?.costWith).toBeUndefined();
    expect((await compact("run-failed", "failed")).end).toMatchObject({ outcome: "compact-failed", why: "the API is overloaded" });
  });

  it("ends a turn as itself when Compact was pressed in it, and the compaction after it as that", async () => {
    const { record, prompt } = await claudeHost("run-busy", [1, 1.3]);
    expect(await host!.startHostedSession()).toBe("fake-1");
    const mark = join(record, "compacting.json");
    // Pressed a moment into the turn, before it ends.
    writeFileSync(mark, JSON.stringify({ run: "run-busy", at: new Date(Date.now() + 60_000).toISOString() }));
    expect(await prompt(line)).toMatchObject({ outcome: "quiet" });
    expect(existsSync(mark)).toBe(true);
    expect(await prompt("/compact")).toMatchObject({ outcome: "compacted" });
    expect(existsSync(mark)).toBe(false);
    // One that never came does not stand in the way of the next.
    writeFileSync(mark, JSON.stringify({ run: "run-busy", at: "2026-12-22T10:00:00.000Z" }));
    expect(await prompt(line)).toMatchObject({ outcome: "quiet" });
    expect(existsSync(mark)).toBe(false);
  });
});
