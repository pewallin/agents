import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startAcpHost, type AcpHost } from "./acp-host.js";
import { readRecord } from "./app-control/record.js";

// A stand-in agent that reports per call usage (ACP token_usage) and its session's running cost
// (usage_update) in each turn, as an agent on the draft RFD would.
const AGENT = `
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const update = (sessionId, update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
let cost = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fake-1" } });
  else if (m.method === "session/prompt") {
    const s = m.params.sessionId;
    update(s, { sessionUpdate: "token_usage", model: "fake-model", inputTokens: 1200, cachedReadTokens: 1000, cachedWriteTokens: 100, outputTokens: 40, thoughtTokens: 10, totalTokens: 1250 });
    update(s, { sessionUpdate: "token_usage", model: "fake-model", inputTokens: 1300, cachedReadTokens: 1200, cachedWriteTokens: 0, outputTokens: 20, thoughtTokens: 0, totalTokens: 1320 });
    cost += 0.01;
    update(s, { sessionUpdate: "usage_update", used: 5000, size: 200000, cost: { amount: cost, currency: "USD" } });
    update(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
    setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }), 100);
  } else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
});
`;

describe("a coordinator's turns, with why each began and what it used", () => {
  let dir: string;
  let program: string;
  let host: AcpHost | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "acp-turn-usage-"));
    program = join(dir, "program");
    mkdirSync(join(dir, "web"), { recursive: true });
    mkdirSync(program, { recursive: true });
    writeFileSync(join(dir, "web", "index.html"), "<!doctype html>");
  });
  afterEach(async () => {
    await host?.close();
    host = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  // The agent's cost is kept for subagents in the agents' home only (a tmux pane option says it);
  // its change per turn is turnUsage's (turn-usage.test.ts).
  it("says the cause on the start, and the summed calls on the end", async () => {
    host = await startAcpHost({
      paneId: "%9", agent: { id: "test-acp", name: "Test" }, runtimeTempDir: join(dir, "rt"), webRoot: join(dir, "web"), cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", AGENT], env: process.env },
      sessionLog: { harness: "test", root: join(dir, "sessions") },
      coordinatorProgram: () => program,
    });
    await host.startHostedSession();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await host.hostedPrompt('<agents-event kind="message" from="user" words="verbatim">Fix it · read /p/u.md</agents-event>');
    await host.hostedPrompt('<agents-event kind="wake" thread="price">Worker price is done · read /p/w.md</agents-event>');
    const turns = readRecord(program).filter((entry) => entry.kind === "turn") as Array<Record<string, any>>;
    expect(turns.filter((turn) => turn.phase === "start").map((turn) => turn.cause)).toEqual(["user", "done"]);
    const ends = turns.filter((turn) => turn.phase === "end");
    expect(ends[0].usage).toEqual({
      agent: "test-acp", model: "fake-model", source: "acp-token-usage", read: true,
      // The first call's total counts the cached part in its input; the second's does too.
      tokens: { input: 200, cachedRead: 2200, cacheWrite: 100, output: 60, reasoning: 10 },
    });
    expect(ends[1].usage.tokens.output).toBe(60);
  }, 20_000);
});
