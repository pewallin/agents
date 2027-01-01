import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAcpHost } from "./acp-host.js";
import { HostedSession } from "./acp-hosted-session.js";
import { readSessionLog } from "./session-log.js";

// A small ACP agent: one session; a prompt answers "echo: <text>", and a prompt "ask" first asks
// for a permission and ends its turn with the answer it got. It takes a steer, except one that
// says "late"; "die" ends it; "slow" is a prompt it begins on a while after it came. A load replays two messages, the
// second a moment after the first, and answers a while later, as Claude does while Claude Code
// starts; a load of "broken" fails.
// (STEERED_AGENT also says that it takes steers.)
const FAKE_AGENT = `
const readline = require("node:readline");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let asked;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (message.method === "session/new") send({ id: message.id, result: { sessionId: "s1", modes: { currentModeId: "default", availableModes: [] } } });
  else if (message.method === "session/load") {
    const sessionId = message.params.sessionId;
    if (sessionId === "broken") { setTimeout(() => send({ id: message.id, error: { code: -32603, message: "no such session" } }), 200); return; }
    const said = (text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    said("earlier");
    setTimeout(() => said("and then"), 50);
    setTimeout(() => send({ id: message.id, result: { modes: { currentModeId: "default", availableModes: [] } } }), 300);
  }
  else if (message.method === "_session/steering") send({ id: message.id, result: { outcome: message.params.prompt[0].text === "late" ? "promptRequired" : "injected" } });
  else if (message.method === "session/prompt") {
    const text = message.params.prompt.map((block) => block.text ?? "").join("");
    if (text === "die") { setTimeout(() => process.exit(1), 100); return; }
    if (text === "slow") {
      const thinks = (text) => send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } } } });
      setTimeout(() => thinks("begun"), 200);
      setTimeout(() => thinks("of the step broken off"), 300);
      setTimeout(() => thinks("begun again"), 900);
      setTimeout(() => send({ id: message.id, result: { stopReason: "end_turn" } }), 1100);
      return;
    }
    if (text === "form" || text === "other form") {
      asked = message.id;
      const properties = text === "form" ? { question_0: { type: "string", oneOf: [{ const: "Blue", title: "Blue" }, { const: "Green", title: "Green" }] }, question_0_custom: { type: "string" } } : { name: { type: "string" } };
      send({ id: "form-1", method: "elicitation/create", params: { mode: "form", sessionId: "s1", toolCallId: "call-2", message: "Which colour?", requestedSchema: { type: "object", properties } } });
      return;
    }
    if (text === "ask") {
      asked = message.id;
      send({ id: "perm-1", method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "call-1" }, options: [{ optionId: "ok" }] } });
      return;
    }
    send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo: " + text } } } });
    send({ id: message.id, result: { stopReason: "end_turn" } });
  } else if (message.method === "session/cancel") {
    send({ method: "$/cancel_request", params: { requestId: "form-1" } });
    send({ id: asked, result: { stopReason: "cancelled" } });
  } else if (message.id === "form-1" && message.method === undefined) {
    send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "form " + JSON.stringify(message.result) } } } });
    send({ id: asked, result: { stopReason: "end_turn" } });
  } else if (message.id === "perm-1" && message.method === undefined) {
    send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answered " + message.result.outcome.optionId } } } });
    send({ id: asked, result: { stopReason: "end_turn" } });
  }
});
`;

const STEERED_AGENT = FAKE_AGENT.replace("protocolVersion: 1,", "protocolVersion: 1, _meta: { steering: { supported: true } },");

describe("a session the host holds", () => {
  const sessions: HostedSession[] = [];
  afterEach(async () => {
    for (const session of sessions.splice(0)) await session.stop();
  });

  function hosted(taps: ConstructorParameters<typeof HostedSession>[1] = {}) {
    const child = spawn(process.execPath, ["-e", FAKE_AGENT], { stdio: ["pipe", "pipe", "pipe"] });
    const session = new HostedSession(child, taps);
    sessions.push(session);
    return session;
  }

  function viewOf(session: HostedSession) {
    const received: Array<Record<string, unknown>> = [];
    const view = session.attach((line) => received.push(JSON.parse(line) as Record<string, unknown>));
    const next = async (match: (message: Record<string, unknown>) => boolean) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const found = received.find(match);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`no such message in ${JSON.stringify(received)}`);
    };
    return { view, received, next };
  }

  it("says a prompt is taken once the agent works on it, or asks", async () => {
    const session = hosted();
    await session.start("/tmp");
    const taken: string[] = [];
    await session.prompt("hello", () => taken.push("words"));
    expect(taken[0]).toBe("words");
    const asks = session.prompt("ask", () => taken.push("question"));
    for (let attempt = 0; attempt < 100 && !taken.includes("question"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(taken).toContain("question");
    const [ask] = session.pendingAsks();
    session.answerAsk(ask.id, "ok");
    await asks;
    // A hung agent has it on its input and says nothing.
    const child = spawn(process.execPath, ["-e", FAKE_AGENT.replace('message.method === "session/prompt"', 'message.method === "session/prompt" && false')], { stdio: ["pipe", "pipe", "pipe"] });
    const hung = new HostedSession(child);
    sessions.push(hung);
    await hung.start("/tmp");
    let reached = false;
    void hung.prompt("hello", () => { reached = true; }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(reached).toBe(false);
  });

  it("hands on what the agent asks with a form, and gives it the answer from a thread's page, a view or a stop", async () => {
    const asks: string[] = [];
    const settled: unknown[] = [];
    const lines: string[] = [];
    const session = hosted({ asksWithForms: true, onQuestion: (id) => asks.push(id), onAskSettled: (...how) => settled.push(how), onAgentLine: (line) => lines.push(line) });
    await session.start("/tmp");
    const waits = async () => { for (let attempt = 0; attempt < 200 && !asks.length; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10)); return asks.pop()!; };
    let turn = session.prompt("form");
    expect(session.answerQuestion(await waits(), { action: "accept", content: { question_0: "Green" } })).toBe(true);
    await turn;
    expect(lines.join("")).toContain("Green");
    expect(settled).toEqual([]);
    // Answered in a view.
    const { view, next } = viewOf(session);
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s1", cwd: "/tmp", mcpServers: [] } }));
    await next((message) => message.id === 1);
    turn = session.prompt("form");
    const id = await waits();
    await next((message) => message.method === "elicitation/create");
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id, result: { action: "accept", content: { question_0: "Blue" } } }));
    await turn;
    expect(settled.splice(0)).toEqual([[id, "answered", { action: "accept", content: { question_0: "Blue" } }]]);
    // Stopped: the question goes from the view too, once.
    turn = session.prompt("form");
    await waits();
    session.cancel();
    await turn;
    expect(settled.splice(0)).toEqual([["form-1", "stopped"]]);
    expect(await next((message) => message.method === "_agents/ask_settled")).toMatchObject({ params: { toolCallId: "call-2" } });
    // Taken back by the agent alone (Stop in a view).
    turn = session.prompt("form");
    await waits();
    view.fromView(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }));
    await turn;
    expect(settled.splice(0)).toEqual([["form-1", "stopped"]]);
    // A form of another kind is refused at once, and asks nobody.
    await session.prompt("other form");
    expect(lines.join("")).toContain("decline");
    expect([asks, settled]).toEqual([[], []]);
  });

  it("runs a brief before any view, and a view that loads the session later sees it", async () => {
    const session = hosted();
    expect(await session.start("/tmp")).toBe("s1");
    expect(await session.prompt("the brief")).toBe("end_turn");

    const { view, received, next } = viewOf(session);
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }));
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s1", cwd: "/tmp" } }));
    const loaded = await next((message) => message.id === 1);
    expect(loaded.result).toEqual({ modes: { currentModeId: "default", availableModes: [] } });
    expect(received[0]).toMatchObject({ id: 0, result: { agentCapabilities: { loadSession: true } } });
    const texts = received
      .filter((message) => message.method === "session/update")
      .map((message) => (message.params as { update: { sessionUpdate: string; content: { text: string } } }).update);
    expect(texts.map((update) => [update.sessionUpdate, update.content.text])).toEqual([
      ["user_message_chunk", "the brief"],
      ["agent_message_chunk", "echo: the brief"],
    ]);
  });

  it("gives a view the usage the pane's header has, for an agent that reports none", async () => {
    let spend = 0.2;
    const session = hosted({ sessionUsage: () => ({ contextTokens: 9_000, contextMax: 1_000_000, spend, spendUnit: "credits" }) });
    await session.start("/tmp");
    spend = 0.5;
    await session.prompt("the brief");
    const { view, next } = viewOf(session);
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s1", cwd: "/tmp" } }));
    await next((message) => message.id === 1);
    // In the session's history, or sent to the view as the host reads it just after the turn.
    const usage = (message: Record<string, unknown>) => (message.params as { update?: { sessionUpdate?: string; cost?: { amount?: number } } } | undefined)?.update;
    const latest = await next((message) => usage(message)?.sessionUpdate === "usage_update" && usage(message)?.cost?.amount === 0.5);
    expect(usage(latest)).toMatchObject({ used: 9_000, size: 1_000_000, cost: { amount: 0.5, currency: "credits" } });
  });

  it("passes a view's prompt through with an id of its own and answers it with the view's id", async () => {
    const session = hosted();
    await session.start("/tmp");
    const { view, next } = viewOf(session);
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "hi" }] } }));
    expect((await next((message) => message.id === 7)).result).toEqual({ stopReason: "end_turn" });
    // The host's own prompt meanwhile is answered to the host, not to the view.
    expect(await session.prompt("from the host")).toBe("end_turn");
  });

  it("gives a view that loads the session later the images and files of another view's messages", async () => {
    const session = hosted();
    await session.start("/tmp");
    const first = viewOf(session);
    first.view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "session/load", params: { sessionId: "s1", cwd: "/tmp" } }));
    await first.next((message) => message.id === 0);
    const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
    const file = { type: "resource_link", uri: "file:///tmp/notes.pdf", name: "notes.pdf" };
    first.view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "look" }, image, file] } }));
    await first.next((message) => message.id === 1);
    first.view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "_session/steering", params: { sessionId: "s1", prompt: [{ type: "text", text: "and this" }, image] } }));
    first.view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "_session/steering", params: { sessionId: "s1", prompt: [{ type: "text", text: "late" }] } }));
    await first.next((message) => message.id === 3);
    // The view's own messages are not sent back to it.
    expect(first.received.filter((message) => message.method === "session/update").map((message) => (message.params as { update: { sessionUpdate: string } }).update.sessionUpdate)).toEqual(["agent_message_chunk"]);

    const later = viewOf(session);
    later.view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s1", cwd: "/tmp" } }));
    await later.next((message) => message.id === 1);
    const updates = later.received
      .filter((message) => message.method === "session/update")
      .map((message) => (message.params as { update: { sessionUpdate: string; content: unknown } }).update);
    expect(updates).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "look" } },
      { sessionUpdate: "user_message_chunk", content: image },
      { sessionUpdate: "user_message_chunk", content: file },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo: look" } },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "and this" } },
      { sessionUpdate: "user_message_chunk", content: image },
    ]);
  });

  it("holds a steer until the agent has begun on the prompt before it", async () => {
    const session = hosted();
    await session.start("/tmp");
    const { view, received, next } = viewOf(session);
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "session/load", params: { sessionId: "s1", cwd: "/tmp" } }));
    await next((message) => message.id === 0);
    const steer = (id: number) => view.fromView(JSON.stringify({ jsonrpc: "2.0", id, method: "_session/steering", params: { sessionId: "s1", prompt: [{ type: "text", text: `steer ${id}` }] } }));
    const order = () => received.map((message) => message.id ?? (message.params as { update: { content: { text: string } } }).update.content.text);
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "slow" }] } }));
    steer(2);
    steer(3);
    await next((message) => message.id === 1);
    // The second waits for the agent to begin on the first, not on what it still said before.
    expect(order()).toEqual([0, "begun", 2, "of the step broken off", "begun again", 3, 1]);
    // The same behind a prompt of the host's own, as a project's message is; a steer the turn ended
    // before waits no longer than that.
    const turn = session.prompt("slow");
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const id of [4, 5, 6]) steer(id);
    await turn;
    await next((message) => message.id === 6);
    expect(order().slice(7)).toEqual([expect.any(String), "begun", 4, "of the step broken off", "begun again", 5, 6]);
  });

  it("keeps the agent's question for a view that attaches later, and says when the view answered it", async () => {
    const asked: string[] = [];
    const settled: string[] = [];
    const session = hosted({ onAsk: (id) => asked.push(id), onAskSettled: (id) => settled.push(id) });
    await session.start("/tmp");
    const turn = session.prompt("ask");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const { view, next } = viewOf(session);
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s1" } }));
    const ask = await next((message) => message.method === "session/request_permission");
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: "ok" } } }));
    expect(await turn).toBe("end_turn");
    expect(asked.length).toBe(1);
    expect(settled).toEqual(asked);
  });

  it("tells the view a question it shows was answered from outside, and takes no late answer to it", async () => {
    const session = hosted();
    await session.start("/tmp");
    const { view, received, next } = viewOf(session);
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s1" } }));
    await next((message) => message.id === 1);
    const turn = session.prompt("ask");
    const ask = await next((message) => message.method === "session/request_permission");
    expect(session.answerAsk(String(ask.id), "ok")).toBe(true);
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: "late" } } }));
    expect(await turn).toBe("end_turn");
    expect(received.filter((message) => message.method === "_agents/ask_settled")).toEqual([
      { jsonrpc: "2.0", method: "_agents/ask_settled", params: { toolCallId: "call-1" } },
    ]);
    await session.prompt("more");
    expect(JSON.stringify(received)).toContain("answered ok");
    expect(JSON.stringify(received)).not.toContain("answered late");
  });

  it("says a question no longer waits when the agent goes, and not for one answered from outside", async () => {
    const settled: string[] = [];
    let askId = "";
    const session = hosted({ onAsk: (id) => { askId = id; }, onAskSettled: (id) => settled.push(id) });
    await session.start("/tmp");
    void session.prompt("ask").catch(() => undefined);
    for (let attempt = 0; attempt < 100 && !askId; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(session.answerAsk(askId, "ok")).toBe(true);
    expect(settled).toEqual([]);
    void session.prompt("ask").catch(() => undefined);
    const first = askId;
    for (let attempt = 0; attempt < 100 && askId === first; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await session.stop();
    expect(settled).toEqual([askId]);
  });
});

describe("a view that attaches while the host opens the session", () => {
  const sessions: HostedSession[] = [];
  afterEach(async () => {
    for (const session of sessions.splice(0)) await session.stop();
  });

  function attachedEarly(existing: string) {
    const child = spawn(process.execPath, ["-e", FAKE_AGENT], { stdio: ["pipe", "pipe", "pipe"] });
    const session = new HostedSession(child);
    sessions.push(session);
    const started = session.start("/tmp", existing);
    started.catch(() => {});
    const received: Array<{ at: number; message: Record<string, unknown> }> = [];
    const view = session.attach((line) => received.push({ at: Date.now(), message: JSON.parse(line) as Record<string, unknown> }));
    const next = async (match: (message: Record<string, unknown>) => boolean) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const found = received.find((entry) => match(entry.message));
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`no such message in ${JSON.stringify(received)}`);
    };
    return { session, started, view, received, next };
  }

  it("waits for the host's initialize and load, and gets the history before the answer, once", async () => {
    const { started, view, received, next } = attachedEarly("s2");
    // Sent at once, before the host's own initialize has been answered.
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }));
    expect((await next((message) => message.id === 0)).message.result).toMatchObject({ agentCapabilities: { loadSession: true } });
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s2", cwd: "/tmp" } }));
    const answer = await next((message) => message.id === 1);
    expect(answer.message.result).toEqual({ modes: { currentModeId: "default", availableModes: [] } });
    expect(await started).toBe("s2");
    const updates = received.filter((entry) => entry.message.method === "session/update");
    expect(updates.map((entry) => (entry.message.params as { update: { content: { text: string } } }).update.content.text)).toEqual(["earlier", "and then"]);
    // The history came while the agent was still opening the session.
    expect(updates.every((entry) => entry.at < answer.at)).toBe(true);
    // The agent got one initialize and one load: the host's own.
    expect(received.filter((entry) => entry.message.id === 1)).toHaveLength(1);
  });

  it("gets nothing of the history before it asks for the session", async () => {
    const { view, received, next } = attachedEarly("s3");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(received.filter((entry) => entry.message.method === "session/update")).toEqual([]);
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s3", cwd: "/tmp" } }));
    await next((message) => message.id === 1);
    expect(received.filter((entry) => entry.message.method === "session/update")).toHaveLength(2);
  });

  it("gets the history, once, when it asks before the agent has answered anything", async () => {
    const { started, view, received, next } = attachedEarly("s4");
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s4", cwd: "/tmp" } }));
    await next((message) => message.id === 1);
    expect(await started).toBe("s4");
    expect(received.filter((entry) => entry.message.method === "session/update")).toHaveLength(2);
  });

  it("is told when the session did not open", async () => {
    const { started, view, next } = attachedEarly("broken");
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }));
    await next((message) => message.id === 0);
    view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "broken", cwd: "/tmp" } }));
    const answer = await next((message) => message.id === 1);
    expect(answer.message.error).toMatchObject({ message: "The session did not open: no such session" });
    await expect(started).rejects.toThrow("no such session");
  });
});

describe("the host's own session", () => {
  it("refuses a steer that waited for an agent that died, so whoever sent it keeps it for the next", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-hosted-"));
    mkdirSync(join(dir, "web"));
    writeFileSync(join(dir, "web", "index.html"), "<!doctype html>");
    const host = await startAcpHost({
      paneId: "%9",
      agent: { id: "test-acp", name: "Test" },
      runtimeTempDir: join(dir, "rt"),
      webRoot: join(dir, "web"),
      cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", STEERED_AGENT], env: process.env },
    });
    try {
      const post = (text: string, steer = false) => fetch(`${host.url}/api/prompt`, {
        method: "POST",
        headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text, steer }),
        signal: AbortSignal.timeout(3_000),
      });
      await host.startHostedSession();
      expect((await post("die")).status).toBe(202);
      expect((await post("and this", true)).status).toBe(409);
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes prompts over HTTP only while it holds a session, and runs them as turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-hosted-"));
    mkdirSync(join(dir, "web"));
    writeFileSync(join(dir, "web", "index.html"), "<!doctype html>");
    const host = await startAcpHost({
      paneId: "%9",
      agent: { id: "test-acp", name: "Test" },
      runtimeTempDir: join(dir, "rt"),
      webRoot: join(dir, "web"),
      cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", FAKE_AGENT], env: process.env },
    });
    try {
      const post = (text: string, token = host.token) => fetch(`${host.url}/api/prompt`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      expect((await post("hi", "wrong")).status).toBe(401);
      expect((await post("hi")).status).toBe(409);
      expect(await host.startHostedSession()).toBe("s1");
      const accepted = await post("hi");
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toMatchObject({ sessionId: "s1", state: "prompted" });
      await host.hostedPrompt("again");
      expect(await host.viewAttached(10)).toBe(false);
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a spare that can open the host's session", () => {
  it("opens it in the process started ahead", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-hosted-"));
    mkdirSync(join(dir, "web"));
    writeFileSync(join(dir, "web", "index.html"), "<!doctype html>");
    const lines: string[] = [];
    const host = await startAcpHost({
      paneId: "%9",
      agent: { id: "test-acp", name: "Test" },
      runtimeTempDir: join(dir, "rt"),
      webRoot: join(dir, "web"),
      cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", FAKE_AGENT], env: process.env },
      warmSpare: true,
      spareCanHost: true,
      sessionLog: { harness: "claude", root: join(dir, "logs") },
      log: (line) => lines.push(line),
    });
    try {
      expect(await host.startHostedSession()).toBe("s1");
      expect(lines.some((line) => /starts a session of its own, agent \d+ \(started ahead\)/.test(line))).toBe(true);
      // Its log is there for the thread's page, as any session's.
      await host.hostedPrompt("hi");
      await vi.waitFor(() => expect(readSessionLog("s1", { root: join(dir, "logs") })?.lines.map((line) => line.kind)).toContain("turnEnd"));
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// An agent whose session offers a model and an effort as config options, as Claude's and Codex's do.
const CONFIG_AGENT = `
const readline = require("node:readline");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const options = (model, effort) => [
  { id: "model", category: "model", type: "select", currentValue: model, options: [{ value: "sonnet", name: "Sonnet" }, { value: "opus", name: "Opus" }] },
  { id: "effort", category: "thought_level", type: "select", currentValue: effort, options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
];
let model = "sonnet", effort = "low";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1 } });
  else if (message.method === "session/new") send({ id: message.id, result: { sessionId: "s1", configOptions: options(model, effort) } });
  else if (message.method === "session/set_config_option") {
    if (message.params.configId === "model") model = message.params.value; else effort = message.params.value;
    send({ id: message.id, result: { configOptions: options(model, effort) } });
  }
});
`;

describe("the project's settings on a session the host holds", () => {
  it("sets its model and effort from the next turn, and tells an attached view", async () => {
    const child = spawn(process.execPath, ["-e", CONFIG_AGENT], { stdio: ["pipe", "pipe", "pipe"] });
    const session = new HostedSession(child);
    try {
      await session.start("/tmp");
      const seen: string[] = [];
      session.attach((line) => seen.push(line), undefined, true);
      expect(await session.setSetting("model", "Opus")).toBe("set");
      expect(await session.setSetting("effort", "high")).toBe("set");
      expect(await session.setSetting("effort", "high")).toBe("same");
      expect(await session.setSetting("model", "gpt-5")).toMatch(/not one the agent offers/);
      const updates = seen.map((line) => JSON.parse(line)).filter((message) => message.params?.update?.sessionUpdate === "config_option_update");
      expect(updates.at(-1).params.update.configOptions.map((option: { currentValue: string }) => option.currentValue)).toEqual(["opus", "high"]);
    } finally {
      await session.stop();
    }
  });
});
