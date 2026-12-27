import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { AcpActivity, OPEN_ELSEWHERE_CODE, OPEN_ELSEWHERE_REASON, SessionTracker, TAKEN_OVER_CLOSE_CODE, TAKEN_OVER_METHOD, hostPage, keptCost, pickPaneHistory, rankFiles, withCurrentSession, readAcpHostMetadata, startAcpHost, withAgentName, type AcpHost, type PaneHistory, hookRefusal, shrankByCompaction } from "./acp-host.js";
import { appendRun } from "./app-control/record.js";
import { alwaysAllow, ruleHash } from "./approvals/always.js";

// A stand-in agent: answers each JSON-RPC line with an echo of its method.
const ECHO_AGENT = `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { echo: msg.method, pid: process.pid } }) + "\\n");
});
`;

describe("acp-host", () => {
  let dir: string;
  let host: AcpHost | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "acp-host-test-"));
    const web = join(dir, "web");
    mkdirSync(join(web, "assets"), { recursive: true });
    writeFileSync(join(web, "index.html"), "<!doctype html><title>acp</title>");
    writeFileSync(join(web, "assets", "app-abc123.js"), "console.log(1)");
    writeFileSync(join(dir, "secret.txt"), "secret");
  });

  afterEach(async () => {
    await host?.close();
    host = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(warmSpare = false) {
    host = await startAcpHost({
      paneId: "%42",
      agent: { id: "test-acp", name: "Test" },
      runtimeTempDir: join(dir, "rt"),
      webRoot: join(dir, "web"),
      cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", ECHO_AGENT], env: process.env },
      warmSpare,
    });
    return host;
  }

  function connect(h: AcpHost, options: { token?: string; origin?: string } = {}) {
    const token = options.token ?? h.token;
    return new WebSocket(`${h.url.replace("http", "ws")}/acp?token=${encodeURIComponent(token)}`, {
      headers: { Origin: options.origin ?? h.url },
    });
  }

  it("writes the pane's metadata where the app looks, readable by the user alone", async () => {
    const h = await start();
    expect(h.metadataPath).toBe(join(dir, "rt", "acp-session", "pane-42.json"));
    expect(readAcpHostMetadata(h.metadataPath)).toEqual({ url: h.url, token: h.token, processId: process.pid, agent: "test-acp", mode: "live" });
    expect(statSync(h.metadataPath).mode & 0o777).toBe(0o600);
    expect(h.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await h.close();
    expect(existsSync(h.metadataPath)).toBe(false);
  });

  it("lists what the agent may always do in its folder, and takes one back", async () => {
    const home = process.env.AGENTS_HOME;
    process.env.AGENTS_HOME = join(dir, "home");
    try {
      const rule = { kind: "command", value: "npm test" } as const;
      alwaysAllow(dir, rule);
      alwaysAllow(tmpdir(), rule);
      const h = await start();
      const ask = async (path: string, id?: string, token = h.token) => {
        const response = await fetch(`${h.url}/api/allowed${path}`, { method: id ? "POST" : "GET", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(id ? { body: JSON.stringify({ id }) } : {}) });
        return { status: response.status, body: await response.json().catch(() => undefined) };
      };
      const listed = { place: basename(dir), rows: [{ id: ruleHash(dir, rule), title: "npm test", code: true }] };
      expect(await ask("")).toEqual({ status: 200, body: listed });
      expect((await ask("", undefined, "other")).status).toBe(401);
      expect((await ask("/forget", ruleHash(tmpdir(), rule))).status).toBe(404);
      expect(await ask("/forget", ruleHash(dir, rule))).toEqual({ status: 200, body: { ...listed, rows: [] } });
    } finally { if (home === undefined) delete process.env.AGENTS_HOME; else process.env.AGENTS_HOME = home; }
  });

  it("keeps the view's notices for itself: an agent gets no focus or wake lines", async () => {
    const h = await start();
    const ws = connect(h);
    const got: Array<{ id?: unknown; result?: { echo?: string } }> = [];
    ws.on("message", (data) => got.push(JSON.parse(String(data))));
    await new Promise((resolve) => ws.once("open", resolve));
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: "_agents/focus", params: { focused: true } }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: "_agents/wake", params: {} }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    for (let i = 0; i < 100 && got.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(got.map((message) => message.result?.echo)).toEqual(["initialize"]);
    ws.close();
  });

  it("serves the app shell for thread addresses and hashed assets as immutable", async () => {
    const h = await start();
    const shell = await fetch(`${h.url}/thread/abc`);
    // The faces of the app's Settings › Fonts reach the page.
    expect(shell.headers.get("content-security-policy")).toContain("font-src 'self' agents-font:;");
    expect(shell.status).toBe(200);
    expect(shell.headers.get("cache-control")).toBe("no-cache");
    const html = await shell.text();
    expect(html).toContain("<title>acp</title>");
    // The page's first frame names the agent.
    expect(html).toContain('<meta name="acp-agent" content="Test">');

    const asset = await fetch(`${h.url}/assets/app-abc123.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect(asset.headers.get("content-encoding")).toBeNull();
    // To the iPhone it goes over a network: compressed.
    const phone = await fetch(`${h.url}/assets/app-abc123.js`, { headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X)" } });
    expect(phone.headers.get("content-encoding")).toBe("gzip");
    expect(await phone.text()).toBe(await asset.text());

    expect((await fetch(`${h.url}/assets/..%2f..%2fsecret.txt`)).status).toBe(404);
    expect((await fetch(`${h.url}/assets/missing.js`)).status).toBe(404);
  });

  it("puts the agent's name in the app shell, escaped, with or without a head", () => {
    expect(withAgentName("<!doctype html><html><head><title>t</title></head></html>", "Claude"))
      .toBe('<!doctype html><html><head><meta name="acp-agent" content="Claude"><title>t</title></head></html>');
    expect(withAgentName("<!doctype html><title>t</title>", 'A "b" <c>'))
      .toBe('<!doctype html><meta name="acp-agent" content="A &quot;b&quot; &lt;c>"><title>t</title>');
  });

  it("refuses another host name, which a rebound DNS name would send", async () => {
    const h = await start();
    const port = new URL(h.url).port;
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve) => {
      request({ host: "127.0.0.1", port, path: "/", headers: { Host: `evil.example:${port}` } }, (res) => resolve(res.statusCode ?? 0)).end();
    });
    expect(status).toBe(403);
  });

  it("answers a loopback address on another port, as a tunnel from the phone arrives", async () => {
    const h = await start();
    const port = new URL(h.url).port;
    const { request } = await import("node:http");
    const status = (host: string) => new Promise<number>((resolve) => {
      request({ host: "127.0.0.1", port, path: "/", headers: { Host: host } }, (res) => resolve(res.statusCode ?? 0)).end();
    });
    expect(await status("127.0.0.1:61234")).toBe(200);
    expect(await status("localhost:61234")).toBe(200);
    expect(await status("127.0.0.1.evil.example:61234")).toBe(403);
  });

  it("tells the pane's working directory only to a holder of the token", async () => {
    const h = await start();
    expect((await fetch(`${h.url}/api/info`)).status).toBe(401);
    expect((await fetch(`${h.url}/api/info`, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    const info = await fetch(`${h.url}/api/info`, { headers: { Authorization: `Bearer ${h.token}` } });
    expect(await info.json()).toEqual({ cwd: dir, agent: { id: "test-acp", name: "Test" } });
  });

  it("refuses a WebSocket without the token or from another origin", async () => {
    const h = await start();
    for (const options of [{ token: "wrong" }, { origin: "http://evil.example" }]) {
      const ws = connect(h, options);
      const outcome = await new Promise<string>((resolve) => {
        ws.on("open", () => resolve("open"));
        ws.on("error", () => resolve("refused"));
      });
      expect(outcome).toBe("refused");
    }
  });

  it("lets no client open a hand-off agent until the view has the session", async () => {
    let inView = false;
    const handed: string[] = [];
    host = await startAcpHost({
      paneId: "%43",
      agent: { id: "test-acp", name: "Test" },
      runtimeTempDir: join(dir, "rt"),
      webRoot: join(dir, "web"),
      cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", ECHO_AGENT], env: process.env },
      handoff: {
        inView: () => inView,
        handOff: async (id) => {
          if (id === "busy") return { status: 409, message: "Test is working in the terminal; switch when it is idle.", retry: true };
          handed.push(id); inView = true; return { status: 200 };
        },
        giveBack: async () => { inView = false; },
      },
    });
    const h = host;
    expect(readAcpHostMetadata(h.metadataPath)?.mode).toBe("handoff");
    const refused = await new Promise<string>((resolve) => {
      const ws = connect(h);
      ws.on("open", () => resolve("open"));
      ws.on("error", () => resolve("refused"));
    });
    expect(refused).toBe("refused");
    const post = (path: string, body: object, token = h.token) => fetch(`${h.url}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect((await post("/api/handoff", { session: "s1" }, "wrong")).status).toBe(401);
    expect((await post("/api/handoff", { session: "bad id!" })).status).toBe(400);
    // A refusal that passes by itself says so: the app waits and asks again.
    const busy = await post("/api/handoff", { session: "busy" });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ retry: true });
    expect((await post("/api/handoff", { session: "s1" })).status).toBe(200);
    expect(handed).toEqual(["s1"]);
    const opened = await new Promise<string>((resolve) => {
      const ws = connect(h);
      ws.on("open", () => { resolve("open"); ws.close(); });
      ws.on("error", () => resolve("refused"));
    });
    expect(opened).toBe("open");
    expect((await post("/api/return", {})).status).toBe(200);
    expect(inView).toBe(false);
  });

  it("bridges each client to its own agent process, one message per frame", async () => {
    const h = await start(true);
    const ask = (ws: WebSocket, id: number, method: string) => new Promise<{ result: { echo: string; pid: number } }>((resolve) => {
      ws.once("message", (data) => resolve(JSON.parse(data.toString())));
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }));
    });
    const first = connect(h);
    const second = connect(h);
    await Promise.all([first, second].map((ws) => new Promise((resolve) => ws.once("open", resolve))));
    const a = await ask(first, 1, "initialize");
    const b = await ask(second, 1, "session/load");
    expect(a.result.echo).toBe("initialize");
    expect(b.result.echo).toBe("session/load");
    expect(a.result.pid).not.toBe(b.result.pid);
    first.close();
    second.close();
  });
  it("tells a second view the session is open elsewhere, and gives it over only when asked", async () => {
    const h = await start();
    const ask = (ws: WebSocket, id: number, method: string, params: unknown) => new Promise<{ result?: { echo: string; pid: number }; error?: { code: number; data?: { reason?: string } } }>((resolve) => {
      const onMessage = (data: WebSocket.RawData) => {
        const message = JSON.parse(data.toString());
        if (message.id !== id) return;
        ws.off("message", onMessage);
        resolve(message);
      };
      ws.on("message", onMessage);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
    const opened = (ws: WebSocket) => new Promise((resolve) => ws.once("open", resolve));
    const older = connect(h);
    const other = connect(h);
    await Promise.all([older, other].map(opened));
    const olderAgent = (await ask(older, 1, "session/load", { sessionId: "s1" })).result!.pid;
    await ask(other, 1, "session/load", { sessionId: "s2" });

    // A second view of s1 is refused, and the first keeps it.
    const second = connect(h);
    await opened(second);
    const refused = await ask(second, 1, "session/load", { sessionId: "s1" });
    expect(refused.error?.code).toBe(OPEN_ELSEWHERE_CODE);
    expect(refused.error?.data?.reason).toBe(OPEN_ELSEWHERE_REASON);
    expect(older.readyState).toBe(WebSocket.OPEN);
    second.close();

    // Asked to take it over, a view gets it: the first is told and its agent ends.
    const told = new Promise<string>((resolve) => older.on("message", (data) => {
      const message = JSON.parse(data.toString());
      if (message.method) resolve(message.method);
    }));
    const closed = new Promise<number>((resolve) => older.once("close", (code) => resolve(code)));
    const taking = new WebSocket(`${h.url.replace("http", "ws")}/acp?token=${encodeURIComponent(h.token)}&takeover=1`, { headers: { Origin: h.url } });
    await opened(taking);
    expect((await ask(taking, 1, "session/load", { sessionId: "s1" })).result?.echo).toBe("session/load");
    expect(await told).toBe(TAKEN_OVER_METHOD);
    expect(await closed).toBe(TAKEN_OVER_CLOSE_CODE);
    await expect.poll(() => { try { process.kill(olderAgent, 0); return true; } catch { return false; } }).toBe(false);
    // A view of another session stays.
    expect(other.readyState).toBe(WebSocket.OPEN);
    taking.close();
    other.close();
  });

  it("gives the session back at once to the same view loading again, as a page reload does", async () => {
    const h = await start();
    const viewUrl = (view: string) => `${h.url.replace("http", "ws")}/acp?token=${encodeURIComponent(h.token)}&view=${view}`;
    const ask = (ws: WebSocket, method: string, params: unknown) => new Promise<{ result?: unknown; error?: { code: number } }>((resolve) => {
      ws.once("message", (data) => resolve(JSON.parse(data.toString())));
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
    });
    const opened = (ws: WebSocket) => new Promise((resolve) => ws.once("open", resolve));
    const before = new WebSocket(viewUrl("app-view"), { headers: { Origin: h.url } });
    await opened(before);
    await ask(before, "session/load", { sessionId: "s1" });
    // The reloaded page connects before its old connection is gone.
    const closed = new Promise<number>((resolve) => before.once("close", resolve));
    const after = new WebSocket(viewUrl("app-view"), { headers: { Origin: h.url } });
    await opened(after);
    expect((await ask(after, "session/load", { sessionId: "s1" })).error).toBeUndefined();
    expect(await closed).toBe(TAKEN_OVER_CLOSE_CODE);
    // Another view is still told the session is open elsewhere.
    const other = new WebSocket(viewUrl("other-view"), { headers: { Origin: h.url } });
    await opened(other);
    expect((await ask(other, "session/load", { sessionId: "s1" })).error?.code).toBe(OPEN_ELSEWHERE_CODE);
    after.close();
    other.close();
  });

  it("tells a holder of the token its log and the last ACP messages, for the view's diagnostics", async () => {
    const h = await start();
    const ws = connect(h);
    await new Promise((resolve) => ws.once("open", resolve));
    await new Promise((resolve) => {
      ws.once("message", resolve);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    });
    expect((await fetch(`${h.url}/api/diagnostics`)).status).toBe(401);
    const report = await (await fetch(`${h.url}/api/diagnostics`, { headers: { Authorization: `Bearer ${h.token}` } })).json() as {
      agent: { id: string }; mode: string; agentsCLI: string; log: string[]; messages: string[]; state: { clients: number };
    };
    expect(report.agent.id).toBe("test-acp");
    expect(report.mode).toBe("live");
    expect(report.agentsCLI).toBeTruthy();
    expect(report.log.some((line) => line.includes("view 1 connected"))).toBe(true);
    expect(report.messages.some((line) => line.includes("view→agent") && line.includes("initialize"))).toBe(true);
    expect(report.messages.some((line) => line.includes("agent→view") && line.includes("\"echo\":\"initialize\""))).toBe(true);
    expect(report.state.clients).toBe(1);
    ws.close();
  });

  it("knows a view's sessions: those it is given and those it makes", () => {
    const sessions = new SessionTracker();
    expect(sessions.clientLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "a" } }))).toEqual({ id: 1, sessionId: "a" });
    expect(sessions.has("a")).toBe(false);
    sessions.open("a");
    expect(sessions.clientLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/" } }))).toBeUndefined();
    expect(sessions.has("b")).toBe(false);
    sessions.agentLine(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "b" } }));
    expect(sessions.has("a")).toBe(true);
    expect(sessions.has("b")).toBe(true);
    expect(sessions.clientLine(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "a" } }))).toBeUndefined();
  });

  it("tells the pane's state from the traffic: a prompt in flight works, a permission waiting needs you", () => {
    const activity = new AcpActivity();
    expect(activity.state).toBe("idle");
    activity.clientLine(1, JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: {} }));
    expect(activity.state).toBe("working");
    activity.agentLine(1, JSON.stringify({ jsonrpc: "2.0", id: 0, method: "session/request_permission", params: {} }));
    expect(activity.state).toBe("needs-you");
    expect(activity.waitingOn).toBeUndefined();
    // What it asks for is its tool call's title, on one line and without code marks.
    activity.agentLine(1, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/request_permission", params: { toolCall: { toolCallId: "t", title: "`git push\n origin main`" } } }));
    expect(activity.waitingOn).toBe("git push origin main");
    activity.clientLine(1, JSON.stringify({ jsonrpc: "2.0", id: 1, result: { outcome: { outcome: "selected", optionId: "allow" } } }));
    expect(activity.waitingOn).toBeUndefined();
    activity.clientLine(1, JSON.stringify({ jsonrpc: "2.0", id: 0, result: { outcome: { outcome: "cancelled" } } }));
    expect(activity.state).toBe("working");
    activity.agentLine(1, JSON.stringify({ jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } }));
    expect(activity.state).toBe("idle");
    activity.clientLine(2, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: {} }));
    activity.clientGone(2);
    expect(activity.state).toBe("idle");
  });

  it("answers its state to a holder of the token", async () => {
    const h = await start();
    expect((await fetch(`${h.url}/api/state`)).status).toBe(401);
    const state = await fetch(`${h.url}/api/state`, { headers: { Authorization: `Bearer ${h.token}` } });
    expect(await state.json()).toEqual({ state: "idle", agentState: null, mode: "live", inView: true, clients: 0 });
  });

  it("tells the session the pane's agent has open, and whether it is on disk yet", async () => {
    let current: { id: string; persisted: boolean; busy?: boolean } | undefined;
    host = await startAcpHost({
      paneId: "%42",
      agent: { id: "test-acp", name: "Test" },
      runtimeTempDir: join(dir, "rt"),
      webRoot: join(dir, "web"),
      cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", ECHO_AGENT], env: process.env },
      currentSession: async () => current,
    });
    const h = host;
    const auth = { Authorization: `Bearer ${h.token}` };
    expect((await fetch(`${h.url}/api/session`)).status).toBe(401);
    expect((await fetch(`${h.url}/api/session`, { headers: auth })).status).toBe(404);
    current = { id: "t1", persisted: false };
    expect(await (await fetch(`${h.url}/api/session`, { headers: auth })).json()).toEqual({ sessionId: "t1", persisted: false, busy: false });
    current = { id: "t1", persisted: true, busy: true };
    expect(await (await fetch(`${h.url}/api/session`, { headers: auth })).json()).toEqual({ sessionId: "t1", persisted: true, busy: true });
  });

  it("lists the pane's conversations for the view's /resume, to a page with the token", async () => {
    const asked: number[] = [];
    const history: PaneHistory = {
      agent: "claude", currentSessionId: "s2", hasMore: false,
      sessions: [{ sessionId: "s2", title: "Now", updatedAt: 20, current: true }, { sessionId: "s1", title: "Before", updatedAt: 10, openIn: { pane: "%7", window: "web" } }],
    };
    host = await startAcpHost({
      paneId: "%42",
      agent: { id: "test-acp", name: "Test" },
      runtimeTempDir: join(dir, "rt"),
      webRoot: join(dir, "web"),
      cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", ECHO_AGENT], env: process.env },
      history: async (limit) => { asked.push(limit); return history; },
    });
    const h = host;
    expect((await fetch(`${h.url}/api/history`)).status).toBe(401);
    const answer = await fetch(`${h.url}/api/history?limit=7`, { headers: { Authorization: `Bearer ${h.token}` } });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual(history);
    expect(asked).toEqual([7]);
  });

  it("says a pane without its agent's history has none to list", async () => {
    const h = await start();
    const answer = await fetch(`${h.url}/api/history`, { headers: { Authorization: `Bearer ${h.token}` } });
    expect(answer.status).toBe(404);
  });

  it("follows the agent's state file and tells the views when it changes", async () => {
    const stateFile = join(dir, "codex-%42.json");
    writeFileSync(stateFile, JSON.stringify({ state: "idle", ts: 1 }));
    host = await startAcpHost({
      paneId: "%42",
      agent: { id: "test-acp", name: "Test" },
      runtimeTempDir: join(dir, "rt"),
      webRoot: join(dir, "web"),
      cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", ECHO_AGENT], env: process.env },
      agentStateFile: stateFile,
    });
    const h = host;
    const auth = { headers: { Authorization: `Bearer ${h.token}` } };
    expect((await (await fetch(`${h.url}/api/state`, auth)).json() as { agentState: string }).agentState).toBe("idle");
    const controller = new AbortController();
    const response = await fetch(`${h.url}/api/events`, { ...auth, signal: controller.signal });
    const reader = response.body!.getReader();
    const seen = (async () => {
      let text = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return text;
        text += new TextDecoder().decode(value);
        if (text.includes("event: agent-state")) return text;
      }
    })();
    writeFileSync(stateFile, JSON.stringify({ state: "working", ts: 2 }));
    expect(await seen).toContain('data: {"state":"working"}');
    controller.abort();
  });

  it("ranks files for the @ menu: names that start with the query first", () => {
    expect(rankFiles(["src/cli.ts", "docs/status.md", "src/status.ts", "src/statusline.ts"], "status"))
      .toEqual(["src/status.ts", "docs/status.md", "src/statusline.ts"]);
  });
  it("keeps a review, relays its comments to the views listening, and says when the app cannot open it", async () => {
    host = await startAcpHost({
      paneId: "%44",
      agent: { id: "test-acp", name: "Test" },
      runtimeTempDir: join(dir, "rt"),
      webRoot: join(dir, "web"),
      cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", ECHO_AGENT], env: process.env },
      appControl: { socketPath: join(dir, "no.sock"), tokenPath: join(dir, "no.token") },
    });
    const h = host;
    const auth = { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" };
    const created = await fetch(`${h.url}/api/review`, { method: "POST", headers: auth, body: JSON.stringify({ changes: [], agentName: "Test" }) });
    const { id } = await created.json() as { id: string };
    expect(await (await fetch(`${h.url}/api/review/${id}`, { headers: auth })).json()).toEqual({ changes: [], agentName: "Test" });
    expect((await fetch(`${h.url}/api/review/${id}`)).status).toBe(401);

    // No view listening yet: the comments have nowhere to go.
    expect((await fetch(`${h.url}/api/review/${id}/send`, { method: "POST", headers: auth, body: JSON.stringify({ text: "Fix" }) })).status).toBe(409);

    const controller = new AbortController();
    const stream = await fetch(`${h.url}/api/events?token=${encodeURIComponent(h.token)}`, { signal: controller.signal });
    const reader = stream.body!.getReader();
    await reader.read();
    const sent = await fetch(`${h.url}/api/review/${id}/send`, { method: "POST", headers: auth, body: JSON.stringify({ text: "Fix" }) });
    expect(sent.status).toBe(200);
    const chunk = new TextDecoder().decode((await reader.read()).value);
    expect(chunk).toContain("event: send");
    expect(chunk).toContain(`"review":"${id}"`);
    controller.abort();

    const opened = await fetch(`${h.url}/api/open-review`, { method: "POST", headers: auth, body: JSON.stringify({ id }) });
    expect(opened.status).toBe(503);
  });

  it("marks the pages it opens beside the pane for the app's look, the token in the fragment", () => {
    const page = new URL(hostPage({ origin: "http://127.0.0.1:4100", token: "a+b" }, "/review/r1"));
    expect(page.pathname).toBe("/review/r1");
    expect(page.searchParams.get("agents-next")).toBe("acp-page");
    expect(new URLSearchParams(page.hash.slice(1)).get("token")).toBe("a+b");
  });
});

describe("pickPaneHistory", () => {
  const output = JSON.stringify([
    { agent: "claude", cwd: "/p", sessions: [{ sessionId: "other", title: "Folder only", updatedAt: 1 }] },
    {
      agent: "claude", cwd: "/p", tmuxPaneId: "%42", currentSessionId: "s2", hasMore: true,
      sessions: [
        { sessionId: "s2", title: "Now", shortTitle: "Now", updatedAt: 20, current: true, resumeTarget: "s2", resumeTargetKind: "session-id" },
        { sessionId: "s1", title: "Before", updatedAt: 10, openIn: { pane: "%7", window: "web" } },
        { title: "no id" },
      ],
    },
    { agent: "codex", cwd: "/p", sessions: [{ sessionId: "c", title: "Codex", updatedAt: 5 }] },
  ]);

  it("takes the agent's group of the pane, with what the view needs of each conversation", () => {
    expect(pickPaneHistory(output, "%42", "claude")).toEqual({
      agent: "claude", currentSessionId: "s2", hasMore: true,
      sessions: [
        { sessionId: "s2", title: "Now", updatedAt: 20, current: true, resumeTarget: "s2", resumeTargetKind: "session-id" },
        { sessionId: "s1", title: "Before", updatedAt: 10, openIn: { pane: "%7", window: "web" } },
      ],
    });
  });

  it("falls back to the agent's group for the folder, and to none", () => {
    expect(pickPaneHistory(output, "%9", "claude").sessions.map((session) => session.sessionId)).toEqual(["other"]);
    expect(pickPaneHistory(output, "%42", "kiro")).toEqual({ agent: "kiro", currentSessionId: null, hasMore: false, sessions: [] });
    expect(() => pickPaneHistory("not json", "%42", "claude")).toThrow(/no JSON/);
  });
});

describe("withCurrentSession", () => {
  const history: PaneHistory = {
    agent: "kiro", currentSessionId: null, hasMore: false,
    sessions: [
      { sessionId: "a", title: "A", updatedAt: 3, current: true },
      { sessionId: "b", title: "B", updatedAt: 2, openIn: { pane: "%9" } },
      { sessionId: "c", title: "C", updatedAt: 1 },
    ],
  };

  it("marks the session the host has open as the current one, the only one", () => {
    const marked = withCurrentSession(history, "b");
    expect(marked.currentSessionId).toBe("b");
    expect(marked.sessions).toEqual([
      { sessionId: "a", title: "A", updatedAt: 3 },
      { sessionId: "b", title: "B", updatedAt: 2, current: true },
      { sessionId: "c", title: "C", updatedAt: 1 },
    ]);
    expect(withCurrentSession(history, null)).toBe(history);
  });
});

describe("a tool an erroring hook refused", () => {
  it("is told apart from a tool that failed, and from a hook that decided to deny", () => {
    const denied = "Denied by preToolUse hook from \"SDK\" (hook errored)";
    expect(hookRefusal({ sessionUpdate: "tool_call_update", status: "failed", content: [{ type: "content", content: { type: "text", text: denied } }] })).toBe(denied);
    expect(hookRefusal({ sessionUpdate: "tool_call_update", status: "failed", rawOutput: { message: `Error: ${denied}` } })).toBe(denied);
    expect(hookRefusal({ sessionUpdate: "tool_call_update", status: "failed", content: [{ type: "content", content: { type: "text", text: "exit status 1" } }] })).toBeUndefined();
    expect(hookRefusal({ sessionUpdate: "tool_call_update", status: "failed", content: [{ type: "content", content: { type: "text", text: "Denied by preToolUse hook: not on main" } }] })).toBeUndefined();
  });
});

describe("keptCost", () => {
  it("gives a usage update without cost the run's last cost, never another run's", () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-host-cost-"));
    try {
      expect(keptCost(dir, "run-a")).toBeUndefined();
      writeFileSync(join(dir, "usage.json"), JSON.stringify({ run: "run-a", tokens: 39000, cost: { amount: 0.26, currency: "USD" } }));
      expect(keptCost(dir, "run-a")).toEqual({ amount: 0.26, currency: "USD" });
      expect(keptCost(dir, "run-b")).toBeUndefined();
      // A run that goes on in the same session goes on from its running total.
      appendRun(dir, { id: "run-a", agent: "claude", session: "s-1", start: "fresh", startedAt: new Date().toISOString() });
      appendRun(dir, { id: "run-c", agent: "claude", start: "continued", startedAt: new Date().toISOString() });
      expect(keptCost(dir, "run-c", "s-1")).toEqual({ amount: 0.26, currency: "USD" });
      expect(keptCost(dir, "run-c", "s-2")).toBeUndefined();
      expect(keptCost(dir, "run-c")).toBeUndefined();
      writeFileSync(join(dir, "usage.json"), JSON.stringify({ run: "run-a", tokens: 39500 }));
      expect(keptCost(dir, "run-a")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("shrankByCompaction", () => {
  it("takes a large context that more than halved in the same run for a compaction the agent made itself", () => {
    expect(shrankByCompaction({ run: "run-a", tokens: 180_000 }, "run-a", 22_000)).toBe(true);
    expect(shrankByCompaction({ run: "run-a", tokens: 180_000 }, "run-a", 120_000)).toBe(false);
    expect(shrankByCompaction({ run: "run-a", tokens: 30_000 }, "run-a", 5_000)).toBe(false);
    expect(shrankByCompaction({ run: "run-b", tokens: 180_000 }, "run-a", 22_000)).toBe(false);
    expect(shrankByCompaction({ run: "run-a", tokens: 180_000 }, "run-a", 0)).toBe(false);
    expect(shrankByCompaction(undefined, "run-a", 22_000)).toBe(false);
  });
});
