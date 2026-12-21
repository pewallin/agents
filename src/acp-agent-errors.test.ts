import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentErrorReply, startAcpHost, type AcpHost } from "./acp-host.js";
import { markTurnQuiet } from "./app-control/conversation.js";
import { readRecord } from "./app-control/record.js";

// A stand-in agent that answers a prompt by its words: "quota" as Copilot does once its quota ran
// out (the error as its last message, end_turn), "empty" as Kiro does when a turn ends without a
// word (ACP's Internal error), anything else with an ordinary answer.
const AGENT = `
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const say = (sessionId, text) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fake-1" } });
  else if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text;
    if (text.includes("quota")) {
      say(m.params.sessionId, "Error: You have exceeded your monthly quota (Request ID: 181B:208BCF)");
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    } else if (text.includes("limit")) {
      // As Claude does: its words as an answer, the error in its transcript.
      const said = "You've hit your session limit · resets 3pm (Europe/Stockholm)";
      require("node:fs").appendFileSync(process.env.TRANSCRIPT, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), isApiErrorMessage: true, error: "rate_limit", message: { role: "assistant", content: [{ type: "text", text: said }] } }) + "\\n");
      say(m.params.sessionId, said);
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    } else if (text.includes("empty")) {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error" } });
    } else {
      say(m.params.sessionId, "Done");
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  } else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
});
`;

const ends = (program: string) => readRecord(program).filter((entry) => entry.kind === "turn" && entry.phase === "end");

describe("agentErrorReply", () => {
  it("takes a last message that is only the agent's error line, without its request id", () => {
    expect(agentErrorReply({ reply: "Error: You have exceeded your monthly quota (Request ID: AE65:3046DA)", stopReason: "end_turn" })).toBe("You have exceeded your monthly quota");
    expect(agentErrorReply({ reply: "Error: rate limited" })).toBe("rate limited");
  });

  it("leaves an answer that quotes an error among other words, or a turn that ended otherwise", () => {
    expect(agentErrorReply({ reply: "The build fails:\nError: cannot find module 'x'", stopReason: "end_turn" })).toBeUndefined();
    expect(agentErrorReply({ reply: "Error handling is in place now.", stopReason: "end_turn" })).toBeUndefined();
    expect(agentErrorReply({ reply: "Error: x", stopReason: "cancelled" })).toBeUndefined();
    expect(agentErrorReply({ reply: "" })).toBeUndefined();
  });
});

describe("an agent that answers a turn with an error", () => {
  let dir: string;
  let program: string;
  let host: AcpHost | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "acp-agent-errors-"));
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

  const start = async (more: { historyAgent?: string; env?: NodeJS.ProcessEnv } = {}) => {
    // The host loads it beside its start; here a turn ends before that is done.
    await import("./agent-trouble.js");
    host = await startAcpHost({
      paneId: "%9", agent: { id: "test-acp", name: "Test" }, runtimeTempDir: join(dir, "rt"), webRoot: join(dir, "web"), cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", AGENT], env: { ...process.env, ...more.env } },
      ...(more.historyAgent ? { historyAgent: more.historyAgent } : {}),
      sessionLog: { harness: "test", root: join(dir, "sessions") },
      coordinatorProgram: () => program,
    });
    await host.startHostedSession();
    return host;
  };

  it("records a turn whose last message is the agent's error as failed, with that error", async () => {
    const h = await start();
    await h.hostedPrompt('<agents-event kind="message" from="user" words="verbatim">How is the quota? · read /p/u.md</agents-event>');
    expect(ends(program).at(-1)).toMatchObject({ outcome: "failed", why: "Test: You have exceeded your monthly quota", trouble: { kind: "usage" } });
    await h.hostedPrompt("Go on");
    expect(ends(program).at(-1)).toMatchObject({ outcome: "ok" });
  }, 20_000);

  it("records a turn its own session file says failed as failed, though it ended as any other over ACP", async () => {
    const config = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
    try {
      mkdirSync(join(dir, "claude", "projects", "-shop"), { recursive: true });
      const transcript = join(dir, "claude", "projects", "-shop", "fake-1.jsonl");
      writeFileSync(transcript, "");
      const h = await start({ historyAgent: "claude", env: { TRANSCRIPT: transcript } });
      await h.hostedPrompt("Is there a limit?");
      expect(ends(program).at(-1)).toMatchObject({ outcome: "failed", why: "Test: You've hit your session limit · resets 3pm (Europe/Stockholm)", trouble: { kind: "usage", resetsAt: expect.any(String) } });
      await h.hostedPrompt("Go on");
      expect(ends(program).at(-1)).toMatchObject({ outcome: "ok" });
    } finally {
      if (config === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = config;
    }
  }, 20_000);

  it("keeps a turn it ended with agents quiet quiet when its agent then answers an error", async () => {
    const h = await start();
    const prompt = h.hostedPrompt('<agents-event kind="thread" thread="login" from="agents" words="data">Worker login wants nothing: empty · read /p/m.md</agents-event>');
    markTurnQuiet(program);
    await expect(prompt).rejects.toThrow(/Internal error/);
    expect(ends(program).at(-1)).toMatchObject({ outcome: "quiet" });
    expect(ends(program).at(-1)).not.toHaveProperty("why");
    // Without agents quiet the same error is a failed turn, said as it is.
    await expect(h.hostedPrompt('<agents-event kind="thread" thread="login" from="agents" words="data">Worker login: empty · read /p/m.md</agents-event>')).rejects.toThrow(/Internal error/);
    expect(ends(program).at(-1)).toMatchObject({ outcome: "failed", why: "Internal error" });
  }, 20_000);
});
