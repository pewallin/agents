import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startAcpHost, type AcpHost } from "./acp-host.js";
import { parseSessionLog, sessionLogPath } from "./session-log.js";

// A stand-in agent that keeps its sessions in a file, so another process of it loads them:
// a load replays the turns, a prompt answers "Hello", and each start and request is noted.
const AGENT = (dir: string, permissions = false) => `
const fs = require("node:fs");
const store = ${JSON.stringify(join(dir, "store.json"))};
const notes = ${JSON.stringify(join(dir, "agent-notes.txt"))};
fs.appendFileSync(notes, "start\\n");
const read = () => { try { return JSON.parse(fs.readFileSync(store, "utf8")); } catch { return {}; } };
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
let allowAll = "off";
const options = (mode) => [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode, options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] }]
  .concat(${permissions} ? [{ id: "allow_all", name: "Permissions", type: "select", currentValue: allowAll, options: [{ value: "off", name: "Manual" }, { value: "auto", name: "Assisted" }, { value: "on", name: "Allow All" }] }] : []);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method) fs.appendFileSync(notes, m.method + (m.params && m.params.value ? " " + m.params.value : "") + "\\n");
  const sessions = read();
  const claude = (message) => send({ jsonrpc: "2.0", method: "_claude/sdkMessage", params: { sessionId: m.params.sessionId, message } });
  if (m.params && m.params._meta && m.params._meta.claudeCode && m.params._meta.claudeCode.emitRawSDKMessages) fs.appendFileSync(notes, "raw messages asked for\\n");
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (m.method === "session/new") {
    const id = "fake-" + fs.readFileSync(notes, "utf8").split("\\n").filter((note) => note === "session/new").length;
    sessions[id] = []; fs.writeFileSync(store, JSON.stringify(sessions)); send({ jsonrpc: "2.0", id: m.id, result: { sessionId: id, configOptions: options("default") } });
  } else if (m.method === "session/load" && !sessions[m.params.sessionId]) send({ jsonrpc: "2.0", id: m.id, error: { code: -32002, message: "Session " + m.params.sessionId + " not found." } });
  else if (m.method === "session/load") {
    for (const [user, agent] of sessions[m.params.sessionId] || []) {
      update(m.params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: user } });
      update(m.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: agent } });
    }
    send({ jsonrpc: "2.0", id: m.id, result: { configOptions: options("default") } });
  } else if (m.method === "session/set_config_option" && m.params.configId === "allow_all") { allowAll = m.params.value; send({ jsonrpc: "2.0", id: m.id, result: { configOptions: options("default") } }); }
  else if (m.method === "session/set_config_option") send({ jsonrpc: "2.0", id: m.id, result: { configOptions: options(m.params.value) } });
  else if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text;
    if (text === "Die") process.exit(1);
    (sessions[m.params.sessionId] = sessions[m.params.sessionId] || []).push([text, "Hello"]);
    fs.writeFileSync(store, JSON.stringify(sessions));
    update(m.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
    if (text === "Build") claude({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", description: "npm test" }] });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    if (text === "Goes on") setTimeout(() => {
      claude({ type: "system", subtype: "session_state_changed", state: "running" });
      update(m.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It ended" } });
      setTimeout(() => claude({ type: "system", subtype: "session_state_changed", state: "idle" }), 400);
    }, 100);
  } else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
});
`;

const until = async (check: () => boolean | Promise<boolean>, ms = 8_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

describe("an ACP host whose agent rests", () => {
  let dir: string;
  let host: AcpHost | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "acp-rest-"));
    mkdirSync(join(dir, "web"), { recursive: true });
    writeFileSync(join(dir, "web", "index.html"), "<!doctype html>");
  });
  afterEach(async () => {
    await host?.close();
    host = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const start = (rested: string[] = [], sessionReplaced?: (lost: string, replacement: string) => Promise<string | undefined>, more: { permissions?: boolean; recordSettings?: () => { approvals?: string } | undefined; launchSettings?: { options?: Record<string, string> }; agentId?: string } = {}) => startAcpHost({
    paneId: "%9",
    agent: { id: more.agentId ?? "test-acp", name: "Test" },
    runtimeTempDir: join(dir, "rt"),
    webRoot: join(dir, "web"),
    cwd: dir,
    agentCommand: { command: process.execPath, args: ["-e", AGENT(dir, more.permissions)], env: process.env },
    sessionLog: { harness: "test", root: join(dir, "sessions") },
    rest: { idleMs: 1_000, onRest: (id) => () => { rested.push(id); } },
    sessionReplaced,
    recordSettings: more.recordSettings,
    launchSettings: more.launchSettings,
  });
  const settings = async (h: AcpHost, body: Record<string, unknown>) => {
    const answer = await fetch(`${h.url}/api/settings`, { method: "POST", headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: answer.status, ...(await answer.json()) as { applied?: boolean; why?: string } };
  };
  const notes = () => existsSync(join(dir, "agent-notes.txt")) ? readFileSync(join(dir, "agent-notes.txt"), "utf8").trim().split("\n") : [];
  const state = async (h: AcpHost) => (await (await fetch(`${h.url}/api/state`, { headers: { Authorization: `Bearer ${h.token}` } })).json()) as { resting?: boolean; state?: string };
  const view = async (h: AcpHost) => {
    const ws = new WebSocket(`${h.url.replace("http", "ws")}/acp?token=${encodeURIComponent(h.token)}`, { headers: { Origin: h.url } });
    const got: Array<Record<string, unknown>> = [];
    ws.on("message", (data) => got.push(JSON.parse(String(data))));
    await new Promise((resolve) => ws.once("open", resolve));
    const ask = async (id: number, method: string, params: Record<string, unknown>) => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      await until(() => got.some((m) => m.id === id && m.method === undefined));
      return got.find((m) => m.id === id && m.method === undefined) as { result?: Record<string, unknown>; error?: unknown };
    };
    const texts = () => got.filter((m) => m.method === "session/update").map((m) => ((m.params as { update: { content?: { text?: string } } }).update.content?.text) ?? null).filter(Boolean);
    return { ws, got, ask, texts };
  };

  it("goes on in a new session, told where things stand, when the session it rested on is gone as it wakes", async () => {
    const replaced: Array<[string, string]> = [];
    host = await start([], async (lost, replacement) => { replaced.push([lost, replacement]); return "Where things stand."; });
    const h = host;
    expect(await h.startHostedSession()).toBe("fake-1");
    await h.hostedPrompt("First");
    await until(async () => (await state(h)).resting === true, 6_000);
    // Its agent's store lost the session (deleted, or a store it cannot read).
    writeFileSync(join(dir, "store.json"), "{}");
    await h.hostedPrompt("Second");
    expect(replaced).toEqual([["fake-1", "fake-2"]]);
    expect(JSON.parse(readFileSync(join(dir, "store.json"), "utf8"))).toEqual({ "fake-2": [["Where things stand.\n\nSecond", "Hello"]] });
    expect((await state(h)).resting).toBeUndefined();
  }, 20_000);

  it("rests when idle, opens from its log without the agent, and wakes when the view writes", async () => {
    const rested: string[] = [];
    host = await start(rested);
    const h = host;
    // A worker's session: the host's own, prompted.
    expect(await h.startHostedSession()).toBe("fake-1");
    await h.hostedPrompt("First");
    const first = await view(h);
    await first.ask(1, "initialize", { protocolVersion: 1 });
    await first.ask(2, "session/load", { sessionId: "fake-1", cwd: dir, mcpServers: [] });
    await first.ask(3, "session/set_config_option", { sessionId: "fake-1", configId: "mode", value: "plan" });
    first.ws.close();
    // Idle with no view in front: the agent stops, the host keeps the session.
    await until(async () => (await state(h)).resting === true, 6_000);
    await until(() => rested.length > 0);
    expect(rested).toEqual(["fake-1"]);
    const starts = notes().filter((line) => line === "start").length;

    // A view opens from the log: no agent starts.
    const second = await view(h);
    const init = await second.ask(1, "initialize", { protocolVersion: 1 });
    expect(init.result).toMatchObject({ agentCapabilities: { loadSession: true } });
    const loaded = await second.ask(2, "session/load", { sessionId: "fake-1", cwd: dir, mcpServers: [] });
    expect((loaded.result?.configOptions as Array<{ currentValue: string }>)[0].currentValue).toBe("plan");
    expect(second.texts()).toEqual(["First", "Hello"]);
    expect(notes().filter((line) => line === "start").length).toBe(starts);

    // The first keystroke wakes it; the session's mode is set again; its replay is not shown twice.
    second.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "_agents/wake", params: {} }));
    await until(async () => (await state(h)).resting !== true);
    expect(notes()).toContain("session/set_config_option plan");
    const answer = await second.ask(3, "session/prompt", { sessionId: "fake-1", prompt: [{ type: "text", text: "Second" }] });
    expect(answer.result).toMatchObject({ stopReason: "end_turn" });
    expect(second.texts()).toEqual(["First", "Hello", "Hello"]);
    const log = parseSessionLog(readFileSync(sessionLogPath("test", "fake-1", join(dir, "sessions")), "utf8"));
    expect(log.filter((line) => line.kind === "user").map((line) => line.text)).toEqual(["First", "Second"]);
    second.ws.close();
  }, 20_000);

  it("does not rest while a command of the agent runs, nor when the app quits, and after the limit tells it with its next line", async () => {
    const before = process.env.AGENTS_BACKGROUND_WAIT_MS;
    process.env.AGENTS_BACKGROUND_WAIT_MS = "5000";
    try {
      host = await start([], undefined, { agentId: "claude-acp" });
      const h = host;
      await h.startHostedSession();
      expect(notes()).toContain("raw messages asked for");
      await h.hostedPrompt("Build");
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect((await state(h)).resting).toBeUndefined();
      const rest = await (await fetch(`${h.url}/api/rest`, { method: "POST", headers: { Authorization: `Bearer ${h.token}` } })).json() as { rested: boolean };
      expect(rest.rested).toBe(false);
      await until(async () => (await state(h)).resting === true, 6_000);
      await h.hostedPrompt("Next");
      const lines = (JSON.parse(readFileSync(join(dir, "store.json"), "utf8")) as Record<string, string[][]>)["fake-1"].map(([said]) => said);
      expect(lines.at(-1)).toMatch(/^Your background command "npm test" was stopped[\s\S]*\n\nNext$/);
    } finally {
      if (before === undefined) delete process.env.AGENTS_BACKGROUND_WAIT_MS; else process.env.AGENTS_BACKGROUND_WAIT_MS = before;
    }
  }, 20_000);

  it("writes the turn a command's end starts to the session's log, and works meanwhile", async () => {
    host = await start([], undefined, { agentId: "claude-acp" });
    const h = host;
    await h.startHostedSession();
    await h.hostedPrompt("Goes on");
    await until(async () => (await state(h)).state === "working");
    await until(async () => (await state(h)).state === "idle");
    const log = parseSessionLog(readFileSync(sessionLogPath("test", "fake-1", join(dir, "sessions")), "utf8"));
    expect(log.map((line) => line.kind).filter((kind) => kind !== "start")).toEqual(["user", "agent", "turnEnd", "agent", "turnEnd"]);
    expect(log.at(-1)).toMatchObject({ stopReason: "end_turn" });
  }, 20_000);

  it("a prompt sent while it rests waits for the agent and goes to it", async () => {
    host = await start();
    const h = host;
    await h.startHostedSession();
    await h.hostedPrompt("First");
    await until(async () => (await state(h)).resting === true, 6_000);
    const v = await view(h);
    await v.ask(1, "initialize", { protocolVersion: 1 });
    await v.ask(2, "session/load", { sessionId: "fake-1", cwd: dir, mcpServers: [] });
    const answer = await v.ask(3, "session/prompt", { sessionId: "fake-1", prompt: [{ type: "text", text: "Again" }] });
    expect(answer.result).toMatchObject({ stopReason: "end_turn" });
    expect(v.texts()).toEqual(["First", "Hello", "Hello"]);
    v.ws.close();
  }, 20_000);

  it("does not rest the agent of a view that has the focus, and rests on the app's word", async () => {
    host = await start();
    const h = host;
    await h.startHostedSession();
    await h.hostedPrompt("First");
    const v = await view(h);
    await v.ask(1, "initialize", { protocolVersion: 1 });
    await v.ask(2, "session/load", { sessionId: "fake-1", cwd: dir, mcpServers: [] });
    v.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "_agents/focus", params: { focused: true } }));
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect((await state(h)).resting).toBeUndefined();
    const rest = await (await fetch(`${h.url}/api/rest`, { method: "POST", headers: { Authorization: `Bearer ${h.token}` } })).json() as { rested: boolean };
    expect(rest.rested).toBe(true);
    expect((await state(h)).resting).toBe(true);
    v.ws.close();
  }, 20_000);

  it("says that its agent ended in its turn, until it runs again; one that rests has not ended", async () => {
    host = await start();
    const h = host;
    const ended = () => existsSync(h.metadataPath.replace(/\.json$/, ".ended.json"));
    await h.startHostedSession();
    await h.hostedPrompt("First");
    await until(async () => (await state(h)).resting === true, 6_000);
    expect(ended()).toBe(false);
    await h.hostedPrompt("Die").catch(() => undefined);
    await until(ended);
    await h.hostedPrompt("Again");
    expect(ended()).toBe(false);
  }, 20_000);

  it("a session the TUI had since opens through the agent again", async () => {
    host = await start();
    const h = host;
    await h.startHostedSession();
    await h.hostedPrompt("First");
    h.sessionInTui("fake-1");
    h.closeClients();
    const starts = notes().filter((line) => line === "start").length;
    await h.startHostedSession("fake-1");
    expect(notes().filter((line) => line === "start").length).toBe(starts + 1);
  }, 20_000);
  it("sets the approval level its project chose: live, on a session it opens, and over what a resting one had as it wakes", async () => {
    let chosen: { approvals?: string } | undefined;
    // The command allows all (Copilot's --allow-all-tools): a level chosen for its record stands over it.
    host = await start([], undefined, { permissions: true, recordSettings: () => chosen, launchSettings: { options: { approvals: "Allow All" } } });
    const h = host;
    expect(await h.startHostedSession()).toBe("fake-1");
    await until(() => notes().includes("session/set_config_option on"));
    // Chosen while it runs: its own Permissions option, not its mode.
    chosen = { approvals: "auto" };
    expect(await settings(h, { approvals: "auto" })).toMatchObject({ status: 200, applied: true });
    expect(notes().filter((line) => line.startsWith("session/set_config_option")).at(-1)).toBe("session/set_config_option auto");
    await h.hostedPrompt("First");
    await until(async () => (await state(h)).resting === true, 6_000);
    // Chosen while it rests: the host holds no session to set it on; its next turn has it.
    chosen = { approvals: "off" };
    expect(await settings(h, { approvals: "off" })).toMatchObject({ status: 409, applied: false });
    await h.hostedPrompt("Second");
    const sets = notes().slice(notes().lastIndexOf("session/load")).filter((line) => line.startsWith("session/set_config_option"));
    expect(sets.at(-1)).toBe("session/set_config_option off");
    expect(notes().lastIndexOf("session/set_config_option off")).toBeLessThan(notes().lastIndexOf("session/prompt"));
  }, 20_000);

  it("takes an approval level that is the agent's mode as its mode, over the command's mode", async () => {
    host = await start([], undefined, { recordSettings: () => ({ approvals: "plan" }), launchSettings: { options: { mode: "default" } } });
    const h = host;
    expect(await h.startHostedSession()).toBe("fake-1");
    await until(() => notes().includes("session/set_config_option plan"));
    expect(notes()).not.toContain("session/set_config_option default");
  }, 20_000);
});
