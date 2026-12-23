import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { CannotLoadSession, OpenElsewhere, connectSession, type FirstTurnChoices } from "./acp-connection";
import { emptySession, reduce } from "./session-state";

describe("connectSession", () => {
  let server: WebSocketServer | undefined;
  afterEach(() => server?.close());

  async function agent(loadSession: boolean, takeOver = false, openElsewhere = false): Promise<{ url: string; methods: string[]; urls: string[] }> {
    const methods: string[] = [];
    const urls: string[] = [];
    server = new WebSocketServer({ port: 0 });
    server.on("connection", (ws, request) => { urls.push(request.url ?? ""); ws.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      methods.push(message.method);
      if (message.method === "initialize") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession } } }));
      } else if (message.method === "session/load" && openElsewhere && !request.url?.includes("takeover=1")) {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32050, message: "The session is open in another view" } }));
      } else if (message.method === "session/load") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
        if (takeOver) ws.send(JSON.stringify({ jsonrpc: "2.0", method: "_agents/taken_over", params: {} }));
      }
    }); });
    await new Promise((resolve) => server!.once("listening", resolve));
    return { url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/acp?token=t`, methods, urls };
  }

  it("says so when the agent cannot load a session, and asks it nothing more", async () => {
    const { url, methods } = await agent(false);
    const session = connectSession({ url, sessionId: "s", cwd: "/", agentId: "old", dispatch: () => {} });
    await expect(session.load()).rejects.toBeInstanceOf(CannotLoadSession);
    expect(methods).toEqual(["initialize"]);
  });

  it("loads the session when the agent can", async () => {
    const { url, methods } = await agent(true);
    const actions: string[] = [];
    const session = connectSession({ url, sessionId: "s", cwd: "/", agentId: "codex-acp", dispatch: (action) => actions.push(action.type) });
    await session.load();
    expect(methods).toEqual(["initialize", "session/load"]);
    expect(actions).toEqual(["loading", "loaded"]);
  });

  it("takes away a permission answered from elsewhere, and keeps the others", async () => {
    server = new WebSocketServer({ port: 0 });
    const answered: unknown[] = [];
    server.on("connection", (ws) => ws.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.method === "initialize") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
      } else if (message.method === "session/load") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
        for (const call of ["one", "two"]) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: `ask-${call}`, method: "session/request_permission", params: { sessionId: "s", toolCall: { toolCallId: call, title: call }, options: [{ optionId: "ok", name: "Yes", kind: "allow_once" }] } }));
        }
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "_agents/ask_settled", params: { toolCallId: "one" } }));
      } else if (message.method === undefined) answered.push(message.id);
    }));
    await new Promise((resolve) => server!.once("listening", resolve));
    const waiting = new Set<string>();
    const session = connectSession({ url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/acp?token=t`, sessionId: "s", cwd: "/", agentId: "claude", dispatch: (action) => {
      if (action.type === "permissionRequested") waiting.add(action.request.id);
      if (action.type === "permissionAnswered") waiting.delete(action.id);
    } });
    await session.load();
    await expect.poll(() => [...waiting]).toEqual(["permission-2"]);
    expect(answered).toEqual([]);
    session.answerPermission("permission-2", "ok");
    await expect.poll(() => answered).toEqual(["ask-two"]);
  });

  it("says a steer the agent refuses (Kiro, a message with an image) was not sent, and shows nothing of it", async () => {
    server = new WebSocketServer({ port: 0 });
    server.on("connection", (ws) => ws.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.method === "initialize") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, _meta: { steering: { supported: true } } } }));
      } else if (message.method === "session/load") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
      } else if (message.method === "_session/steering") {
        const image = message.params.prompt.some((block: { type: string }) => block.type === "image");
        ws.send(JSON.stringify(image
          ? { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Kiro takes text into a running turn, not images" } }
          : { jsonrpc: "2.0", id: message.id, result: { outcome: "steered" } }));
      }
    }));
    await new Promise((resolve) => server!.once("listening", resolve));
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/acp?token=t`;
    let state = emptySession();
    const shown: string[][] = [];
    const session = connectSession({ url, sessionId: "s", cwd: "/", agentId: "kiro", dispatch: (action) => {
      state = reduce(state, action);
      if (action.type.startsWith("steer")) shown.push(state.items.map((item) => (item.type === "user" ? `${item.text}${item.steering ? " (on its way)" : ""}` : item.type)));
    } });
    await session.load();
    expect(await session.steer([{ type: "text", text: "and this" }, { type: "image", mimeType: "image/png", data: "AQID" }])).toBe("refused");
    expect(state.items).toEqual([]);
    expect(await session.steer([{ type: "text", text: "and this" }])).toBe("steered");
    // Shown from the moment it is sent, once, as what it was steered with (Peter, 2026-12-18).
    expect(shown.slice(2)).toEqual([["and this (on its way)"], ["and this"]]);
    expect(state.items).toEqual([expect.objectContaining({ text: "and this", steered: true })]);
  });

  it("says a prompt the agent refused, or one the connection lost, was not sent", async () => {
    server = new WebSocketServer({ port: 0 });
    let socket: import("ws").WebSocket | undefined;
    server.on("connection", (ws) => { socket = ws; ws.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.method === "initialize") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
      } else if (message.method === "session/load") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
      } else if (message.method === "session/prompt" && message.params.prompt[0].text === "refused") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Not logged in" } }));
      }
      // Any other prompt waits: the test closes the connection under it.
    }); });
    await new Promise((resolve) => server!.once("listening", resolve));
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/acp?token=t`;
    const failures: unknown[] = [];
    const session = connectSession({ url, sessionId: "s", cwd: "/", agentId: "claude", dispatch: (action) => { if (action.type === "promptFailed") failures.push(action); } });
    await session.load();
    await session.prompt([{ type: "text", text: "refused" }]);
    expect(failures).toEqual([{ type: "promptFailed", why: "Not logged in" }]);
    const lost = session.prompt([{ type: "text", text: "lost" }]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket!.close();
    await lost;
    expect(failures.at(-1)).toEqual({ type: "promptFailed", why: "the connection broke before it went", closed: true });
  });

  it("opens a thread Codex has not written with its settings, sends the first prompt with those chosen, and ends once that turn is over", async () => {
    const asked: { method: string; params?: unknown }[] = [];
    let closed = false;
    server = new WebSocketServer({ port: 0 });
    server.on("connection", (ws) => {
      ws.on("close", () => { closed = true; });
      ws.on("message", (raw) => {
        const message = JSON.parse(String(raw));
        asked.push({ method: message.method, params: message.params });
        if (message.method === "initialize") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
        } else if (message.method === "session/load") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
            configOptions: [{ id: "mode", name: "Mode", type: "select", currentValue: "agent", options: [{ value: "agent", name: "Agent" }, { value: "read-only", name: "Read only" }] }],
          } }));
        } else if (message.method === "session/set_config_option") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { configOptions: [] } }));
        }
        // session/prompt: the turn runs, but codex-acp is not told when it ends (no answer).
      });
    });
    await new Promise((resolve) => server!.once("listening", resolve));
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/acp?token=t`;
    const actions: { type: string; configOptions?: unknown[] }[] = [];
    let turnOver: () => void = () => {};
    const done = new Promise<void>((resolve) => { turnOver = resolve; });
    let reopened = 0;
    let choices: FirstTurnChoices | undefined;
    const session = connectSession({
      url, sessionId: "t1", cwd: "/", agentId: "codex-acp", dispatch: (action) => actions.push(action as never),
      firstTurn: { done: async (sessionId) => { expect(sessionId).toBe("t1"); await done; }, onDone: (chosen) => { reopened++; choices = chosen; } },
    });
    await session.load();
    expect(actions.find((action) => action.type === "loaded")?.configOptions).toHaveLength(1);
    // Written while the first turn runs: queued by the field, never steered into it.
    expect(await session.steering()).toBe(false);
    await session.setConfigOption("mode", "read-only");
    const prompted = session.prompt([{ type: "text", text: "hello" }]);
    await expect.poll(() => asked.some((message) => message.method === "session/prompt")).toBe(true);
    expect(asked.map((message) => message.method)).toEqual(["initialize", "session/load", "session/set_config_option", "session/prompt"]);
    expect(actions.map((action) => action.type)).toContain("promptSent");
    expect(reopened).toBe(0);
    turnOver();
    await prompted;
    expect(reopened).toBe(1);
    // codex-acp keeps the mode per connection: the view that opens the thread next sets it again.
    expect([...choices!]).toEqual([["mode", "read-only"]]);
    expect(actions.at(-1)?.type).toBe("promptEnded");
    await expect.poll(() => closed).toBe(true);
  });

  it("tells the view when the host gave its session to another view", async () => {
    const { url } = await agent(true, true);
    let takenOver = false;
    const session = connectSession({ url, sessionId: "s", cwd: "/", agentId: "codex-acp", dispatch: () => {}, onTakenOver: () => { takenOver = true; } });
    await session.load();
    await expect.poll(() => takenOver).toBe(true);
  });

  it("says the session is open in another view, and takes it over when asked", async () => {
    const { url, urls } = await agent(true, false, true);
    const first = connectSession({ url, sessionId: "s", cwd: "/", agentId: "codex-acp", dispatch: () => {} });
    await expect(first.load()).rejects.toBeInstanceOf(OpenElsewhere);
    first.close();
    const taking = connectSession({ url, sessionId: "s", cwd: "/", agentId: "codex-acp", dispatch: () => {}, takeOver: true });
    await taking.load();
    expect(urls[0]).toMatch(/^\/acp\?token=t&view=[^&]+$/);
    expect(urls[1]).toBe(`${urls[0]}&takeover=1`);
  });

  it("answers a request the view does not know (Kiro's _kiro/auth/getAccessToken) with method not found, and goes on", async () => {
    const answers: unknown[] = [];
    server = new WebSocketServer({ port: 0 });
    server.on("connection", (ws) => ws.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.method === "initialize") {
        // The agent asks the client first, as Kiro v3 does, and answers initialize after.
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: "kiro-1", method: "_kiro/auth/getAccessToken", params: {} }));
        setTimeout(() => ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })), 50);
      } else if (message.method === "session/load") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
      } else if (message.id === "kiro-1") {
        answers.push(message);
      }
    }));
    await new Promise((resolve) => server!.once("listening", resolve));
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/acp?token=t`;
    const session = connectSession({ url, sessionId: "s", cwd: "/", agentId: "kiro", dispatch: () => {} });
    await session.load();
    await expect.poll(() => answers.length).toBe(1);
    expect((answers[0] as { error?: { code: number } }).error?.code).toBe(-32601);
  });
});
