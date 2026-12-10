import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionMissing, startAcpHost, type AcpHost } from "./acp-host.js";
import { readRecord } from "./app-control/record.js";

// A stand-in agent that, as Copilot 1.0.124 does, knows only the sessions this process made or
// has loaded, and refuses a prompt for any other with "Session <id> not found.". Its load takes
// `load-ms`; a session named in `gone` will not load; the process whose pid is in `lost-pid` (the
// first, with `lose-first`) loses its sessions; with `always` every prompt is refused.
const AGENT = (dir: string) => `
const fs = require("node:fs");
const file = (name) => ${JSON.stringify(dir)} + "/" + name;
const read = (name) => { try { return fs.readFileSync(file(name), "utf8").trim(); } catch { return ""; } };
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
fs.appendFileSync(file("processes.txt"), process.pid + "\\n");
if (!read("lost-pid") && fs.existsSync(file("lose-first"))) fs.writeFileSync(file("lost-pid"), String(process.pid));
const known = new Set();
let sessions = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (m.method === "session/new") { const id = read("next") || "fake-" + (++sessions); known.add(id); send({ jsonrpc: "2.0", id: m.id, result: { sessionId: id } }); }
  else if (m.method === "session/load") {
    const id = m.params.sessionId;
    fs.appendFileSync(file("loads.txt"), id + "\\n");
    setTimeout(() => {
      if (read("gone").split("\\n").includes(id)) { send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Session " + id + " not found." } }); return; }
      known.add(id);
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    }, Number(read("load-ms") || 0));
  } else if (m.method === "session/prompt") {
    const id = m.params.sessionId;
    if (!known.has(id) || read("lost-pid") === String(process.pid) || read("always") === "1") { send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Session " + id + " not found." } }); return; }
    fs.appendFileSync(file("prompts.txt"), JSON.stringify({ session: id, text: m.params.prompt[0].text }) + "\\n");
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } } } });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  } else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
});
`;

const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];

describe("a hosted session whose agent says it has no such session", () => {
  let dir: string;
  let program: string;
  let host: AcpHost | undefined;
  let replaced: Array<[string, string]>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "acp-missing-"));
    program = join(dir, "program");
    mkdirSync(join(dir, "web"), { recursive: true });
    mkdirSync(program, { recursive: true });
    writeFileSync(join(dir, "web", "index.html"), "<!doctype html>");
    replaced = [];
  });
  afterEach(async () => {
    await host?.close();
    host = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const start = async () => {
    host = await startAcpHost({
      paneId: "%9", agent: { id: "test-acp", name: "Test" }, runtimeTempDir: join(dir, "rt"), webRoot: join(dir, "web"), cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", AGENT(dir)], env: process.env },
      sessionLog: { harness: "test", root: join(dir, "sessions") },
      coordinatorProgram: () => program,
      sessionReplaced: async (lost, replacement) => { replaced.push([lost, replacement]); return "Where your threads stand."; },
    });
    return host;
  };
  const turns = () => readRecord(program).filter((entry) => entry.kind === "turn").map((entry) => `${entry.phase}${entry.kind === "turn" && entry.outcome ? `:${entry.outcome}` : ""}`);
  const prompts = () => lines(join(dir, "prompts.txt")).map((line) => JSON.parse(line) as { session: string; text: string });
  const ask = async (h: AcpHost, path: string, body?: unknown) => {
    const response = await fetch(`${h.url}${path}`, { method: body === undefined ? "GET" : "POST", headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  it("takes a line that comes while the agent still loads the session once it has it (the coordinator's first line on Peter's work Mac)", async () => {
    const h = await start();
    writeFileSync(join(dir, "load-ms"), "700");
    // A run that goes on in its last session: the pane opens it, and its supervisor's line comes at once.
    const opening = h.startHostedSession("sess-1");
    const sent = await ask(h, "/api/prompt", { text: "Where do the threads stand?" });
    expect(sent.status).toBe(202);
    expect(await opening).toBe("sess-1");
    const deadline = Date.now() + 8_000;
    while ((await ask(h, `/api/prompt?id=${sent.body.promptId as string}`)).body.state === "sent" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await ask(h, `/api/prompt?id=${sent.body.promptId as string}`)).body.state).toBe("taken");
    while (!turns().includes("end:ok") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    // One turn that went on, never a failure, and the agent got the line once, after its load.
    expect(prompts()).toEqual([{ session: "sess-1", text: "Where do the threads stand?" }]);
    expect(turns()).toEqual(["start", "end:ok"]);
    expect(lines(join(dir, "processes.txt"))).toHaveLength(1);
  }, 20_000);

  it("starts its agent again on the session when the agent lost it", async () => {
    writeFileSync(join(dir, "lose-first"), "");
    const h = await start();
    await h.startHostedSession();
    await h.hostedPrompt("Go on");
    // A second process loaded the same session and took the line; the refused attempt is no turn.
    expect(lines(join(dir, "processes.txt"))).toHaveLength(2);
    expect(lines(join(dir, "loads.txt"))).toEqual(["fake-1"]);
    expect(prompts()).toEqual([{ session: "fake-1", text: "Go on" }]);
    expect(turns()).toEqual(["start", "end:ok"]);
    expect(replaced).toEqual([]);
  }, 20_000);

  it("goes on in a new session, told where things stand, when the session will not open again", async () => {
    writeFileSync(join(dir, "lose-first"), "");
    const h = await start();
    await h.startHostedSession();
    writeFileSync(join(dir, "gone"), "fake-1\n");
    writeFileSync(join(dir, "next"), "fake-2");
    await h.hostedPrompt("Answer the user");
    expect(replaced).toEqual([["fake-1", "fake-2"]]);
    // The new session's line carries the seed first, once.
    expect(prompts()).toEqual([{ session: "fake-2", text: "Where your threads stand.\n\nAnswer the user" }]);
    expect(turns()).toEqual(["start", "end:ok"]);
    // The next line goes to the new session, without the seed.
    await h.hostedPrompt("And then?");
    expect(prompts().at(-1)).toEqual({ session: "fake-2", text: "And then?" });
  }, 20_000);

  it("fails the line once, with why, only when no session takes it", async () => {
    const h = await start();
    await h.startHostedSession();
    writeFileSync(join(dir, "always"), "1");
    await expect(h.hostedPrompt("Hello")).rejects.toThrow(/not found/);
    expect(turns()).toEqual(["start", "end:failed"]);
    expect(readRecord(program).filter((entry) => entry.kind === "turn").at(-1)).toMatchObject({ why: "Test could not open its session: Session fake-1 not found." });
  }, 20_000);

  it("ends the line as stopped when Stop comes while the session is opened again", async () => {
    writeFileSync(join(dir, "lose-first"), "");
    const h = await start();
    await h.startHostedSession();
    writeFileSync(join(dir, "load-ms"), "800");
    const line = h.hostedPrompt("Hello");
    const deadline = Date.now() + 5_000;
    while (lines(join(dir, "loads.txt")).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await ask(h, "/api/cancel", {})).status).toBe(200);
    await line;
    expect(turns()).toEqual(["start", "end:stopped"]);
    expect(prompts()).toEqual([]);
  }, 20_000);
});

describe("sessionMissing", () => {
  it("knows an agent's words for a session it does not have", () => {
    expect(sessionMissing("Session f7c7875d-7777-468c-852c-ac6e28cace49 not found")).toBe(true);
    expect(sessionMissing("Session not found")).toBe(true);
    expect(sessionMissing("Resource not found: session abc")).toBe(false);
    expect(sessionMissing("Authentication required")).toBe(false);
    expect(sessionMissing("file not found")).toBe(false);
    expect(sessionMissing(undefined)).toBe(false);
  });
});
