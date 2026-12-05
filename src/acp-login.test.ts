import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startAcpHost, turnWantsLogin, type AcpHost } from "./acp-host.js";
import { readRecord } from "./app-control/record.js";
import { failureLine } from "./app-control/home.js";
import type { TerminalQuestion } from "./terminal-question.js";

// A stand-in agent that refuses every prompt with ACP's authRequired until `logged-in` exists,
// as Claude's adapter does once Claude Code's login expired.
const AGENT = (dir: string) => `
const fs = require("node:fs");
const prompts = ${JSON.stringify(join(dir, "prompts.txt"))};
const loggedIn = ${JSON.stringify(join(dir, "logged-in"))};
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fake-1" } });
  else if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text;
    if (!fs.existsSync(loggedIn)) { send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Authentication required" } }); return; }
    fs.appendFileSync(prompts, text + "\\n");
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } } } });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  } else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
});
`;

const until = async (check: () => boolean, ms = 8_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

describe("an agent whose login expired", () => {
  let dir: string;
  let program: string;
  let host: AcpHost | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "acp-login-"));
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

  it("says so as a login, has its pane offer the login, and goes on with the refused turn once logged in", async () => {
    let offered = 0;
    let question: TerminalQuestion | null = null;
    host = await startAcpHost({
      paneId: "%9", agent: { id: "test-acp", name: "Test" }, runtimeTempDir: join(dir, "rt"), webRoot: join(dir, "web"), cwd: dir,
      agentCommand: { command: process.execPath, args: ["-e", AGENT(dir)], env: process.env },
      sessionLog: { harness: "test", root: join(dir, "sessions") },
      coordinatorProgram: () => program,
      handoff: {
        inView: () => true,
        handOff: async () => ({ status: 409 }),
        giveBack: async () => undefined,
        needsLogin: () => { offered += 1; question = { kind: "continue", text: ["Test is not logged in.", "Press Enter to log in."] }; return true; },
        loginQuestion: () => question,
      },
    });
    const h = host;
    await h.startHostedSession();
    await expect(h.hostedPrompt("Fix the page")).rejects.toThrow(/Authentication required/);
    await until(() => readRecord(program).some((entry) => entry.kind === "turn" && entry.phase === "end"));
    const end = readRecord(program).filter((entry) => entry.kind === "turn" && entry.phase === "end").at(-1);
    expect(end).toMatchObject({ outcome: "failed", login: true, why: "Test is not logged in (Authentication required)" });
    expect(offered).toBe(1);

    // The view of a hand-off pane in view is given the login its terminal offers.
    const asked = await (await fetch(`${h.url}/api/terminal-question`, { headers: { Authorization: `Bearer ${h.token}` } })).json() as { question: TerminalQuestion | null };
    expect(asked.question).toEqual({ kind: "continue", text: ["Test is not logged in.", "Press Enter to log in."] });

    // Logged in (in the pane's terminal): the refused turn goes again, in the same session.
    writeFileSync(join(dir, "logged-in"), "");
    question = null;
    await h.loggedIn();
    expect(existsSync(join(dir, "prompts.txt")) ? readFileSync(join(dir, "prompts.txt"), "utf8") : "").toBe("Fix the page\n");
    await until(() => readRecord(program).filter((entry) => entry.kind === "turn" && entry.phase === "end").length === 2);
    expect(readRecord(program).filter((entry) => entry.kind === "turn" && entry.phase === "end").at(-1)).toMatchObject({ outcome: "ok" });
  }, 20_000);
});

describe("turnWantsLogin", () => {
  it("knows ACP's authRequired and agents that say it in words", () => {
    expect(turnWantsLogin({ error: "Authentication required", errorCode: -32000 })).toBe(true);
    expect(turnWantsLogin({ error: "Not logged in · Please run /login" })).toBe(true);
    expect(turnWantsLogin({ error: "Login expired · Run /login to sign in again" })).toBe(true);
    expect(turnWantsLogin({ error: "Internal error", errorCode: -32000 })).toBe(false);
    expect(turnWantsLogin({ error: "the agent exited" })).toBe(false);
    expect(turnWantsLogin({})).toBe(false);
  });
});

describe("the coordinator's line for a thread that is not logged in", () => {
  it("says it is the login, not an ordinary failure", () => {
    const line = failureLine("fix-page", "Claude is not logged in (Authentication required)", true);
    expect(line).toMatch(/^Worker fix-page cannot go on: its agent is not logged in/);
    expect(line).toMatch(/no ordinary failure/);
    expect(failureLine("fix-page", "it ended")).toMatch(/stopped unexpectedly/);
  });
});
