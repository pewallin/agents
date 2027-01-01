// `agents mcp`: the coordination commands as MCP tools over stdio, against a private
// tmux server.
//
//   npx tsc && node --test tests/mcp.test.mjs
//
// Each MCP server runs in a pane of the private tmux server, as a harness would start it there,
// and talks over two FIFOs. HOME is a temporary directory and agents are `cat` processes, so
// nothing reaches the user's tmux server, ~/.agents or any real agent.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { after, before, test } from "node:test";
import { agentsCLIUnderTest, skillFolder } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aacm-"));
const home = path.join(root, "home");
const tmuxDir = path.join(root, "tmux");
const socket = path.join(tmuxDir, `tmux-${process.getuid()}`, "default");
const runtimeFile = path.join(root, "runtime.json");
const fakeAgents = path.join(root, "agents");
const program = path.join(root, "program");
const appSocket = path.join(root, "app.sock");
const appToken = path.join(root, "app.token");

const testTmuxPath = process.env.AGENTS_TEST_TMUX ? `${path.dirname(process.env.AGENTS_TEST_TMUX)}:` : "";
const cli = agentsCLIUnderTest();
const skillDir = skillFolder();

const env = { ...process.env, AGENTS_APP_TAKEN_MS: "3600000", AGENTS_APP_SKILL_DIR: skillDir, PATH: `${testTmuxPath}${process.env.PATH}`, HOME: home, TMUX_TMPDIR: tmuxDir, AGENTS_APP_AGENTS_BIN: fakeAgents, AGENTS_PRODUCT_DIRNAME: "agents-mcp-test", AGENTS_APP_SOCKET_PATH: appSocket, AGENTS_APP_TOKEN_PATH: appToken };
for (const name of ["TMUX", "TMUX_PANE", "AGENTS_APP_TMUX_PANE_ID", "AGENTS_APP_AGENT_UUID", "AGENTS_HOME", "AGENTS_TMP_DIR", "AGENTS_STATE_DIR"]) delete env[name];

function tmux(...args) {
  const result = spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8", env });
  assert.equal(result.status, 0, `tmux ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function run(pane, ...args) {
  return new Promise(resolve => {
    execFile(cli, [...args, "--json"], { env: { ...env, AGENTS_APP_TMUX_PANE_ID: pane } }, (error, stdout) => {
      resolve({ status: error?.code ?? 0, ...JSON.parse(stdout.trim().split("\n").pop()) });
    });
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const states = new Map();
function setState(pane, status) {
  states.set(pane, status);
  fs.writeFileSync(runtimeFile, JSON.stringify([...states].map(([session, value]) => ({ session, status: value, stateSource: "primary" }))));
}

function paneOption(pane, name, value) {
  tmux("set-option", "-p", "-t", pane, name, value);
}

const passEnv = ["HOME", "TMUX_TMPDIR", "AGENTS_APP_AGENTS_BIN", "AGENTS_PRODUCT_DIRNAME", "PATH", "AGENTS_APP_SOCKET_PATH", "AGENTS_APP_TOKEN_PATH"].flatMap(name => ["-e", `${name}=${env[name]}`]);

// An MCP client of a few lines: a server started by `command` in a new pane of the private tmux
// server, spoken to over FIFOs.
function mcpPane(name, command) {
  const input = path.join(root, `${name}.in`);
  const output = path.join(root, `${name}.out`);
  spawnSync("mkfifo", [input, output]);
  const pane = tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "web:", "-n", name, ...passEnv, `sh -c '${command} < ${input} > ${output}; sleep 600'`);
  const writer = fs.createWriteStream(input);
  const lines = readline.createInterface({ input: fs.createReadStream(output) });
  const waiting = new Map();
  lines.on("line", line => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  let nextID = 1;
  const request = (method, params) => new Promise(resolve => {
    const id = nextID++;
    waiting.set(id, resolve);
    writer.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const call = async (tool, args, meta) => {
    const response = await request("tools/call", { name: tool, arguments: args, ...(meta ? { _meta: meta } : {}) });
    return { isError: response.result.isError === true, ...JSON.parse(response.result.content[0].text) };
  };
  return { pane, request, call, close: () => writer.end() };
}

let coordinator;
let coordinatorUUID;
const servers = [];

function makeWorker(pane, task) {
  paneOption(pane, "@agents_uuid", crypto.randomUUID());
  paneOption(pane, "@agents_role", "worker");
  paneOption(pane, "@agents_program", program);
  paneOption(pane, "@agents_task", task);
  paneOption(pane, "@agents_parent", coordinatorUUID);
  fs.mkdirSync(path.join(program, "tasks", task), { recursive: true });
  setState(pane, "working");
}

before(() => {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(program, { recursive: true });
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fakeAgents, `#!/bin/sh\n[ "$1" = runtime ] || exit 1\ncat ${JSON.stringify(runtimeFile)}\n`, { mode: 0o755 });
  tmux("new-session", "-d", "-s", "web", "-n", "main", "-x", "200", "-y", "50", "cat");
  coordinator = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  coordinatorUUID = crypto.randomUUID();
  paneOption(coordinator, "@agents_uuid", coordinatorUUID);
  paneOption(coordinator, "@agents_role", "coordinator");
  paneOption(coordinator, "@agents_program", program);
  setState(coordinator, "idle");
});

after(() => {
  for (const server of servers) server.close();
  spawnSync("pkill", ["-f", `supervise --program ${program}`]);
  if (process.env.KEEP) return;
  spawnSync("tmux", ["-S", socket, "kill-server"], { env });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("a worker's harness reports, asks and sends through the MCP tools, as the agent in its pane", async () => {
  const server = mcpPane("mcp-worker", `${cli} mcp`);
  servers.push(server);
  makeWorker(server.pane, "parser");

  const init = await server.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test" } });
  assert.equal(init.result.serverInfo.name, "agents");
  assert.equal(init.result.protocolVersion, "2025-06-18");
  const listed = await server.request("tools/list", {});
  assert.deepEqual(listed.result.tools.map(tool => tool.name), ["post", "report", "ask", "send", "steps", "edit", "quiet", "status", "delivery", "app_ls", "app_help", "app_run"]);

  const progress = await server.call("report", { status: "Parsing the fixtures" });
  assert.equal(progress.ok, true, JSON.stringify(progress));
  assert.equal(progress.result.task, "parser");
  assert.equal(tmux("show-options", "-p", "-q", "-v", "-t", server.pane, "@agents_report"), "Parsing the fixtures");

  // A blocking ask, answered by the coordinator from its shell.
  const asking = server.call("ask", { question: "Keep the old grammar?", timeout_seconds: 30 });
  let questionId;
  for (let attempt = 0; attempt < 40 && !questionId; attempt += 1) {
    await sleep(250);
    const rows = (await run(coordinator, "status")).result.tasks;
    questionId = rows.find(row => row.task === "parser")?.question?.state === "open" ? rows.find(row => row.task === "parser").question.id : undefined;
  }
  assert.ok(questionId, "the question was not recorded");
  const answer = await run(coordinator, "send", "No, drop it", "--to", "parser");
  assert.equal(answer.result.answers, questionId);
  const asked = await asking;
  assert.equal(asked.isError, false);
  assert.equal(asked.result.answered, true);
  assert.equal(asked.result.answer, "No, drop it");

  // A timed-out ask is no error: its answer comes in the prompt.
  const late = await server.call("ask", { question: "And the tests?", timeout_seconds: 1 });
  assert.equal(late.isError, false, JSON.stringify(late));
  assert.equal(late.answered, false);
  assert.equal(late.error.code, "askTimedOut");

  const note = await server.call("send", { text: "Fixtures are generated now", to: "parent", no_wake: true });
  assert.equal(note.ok, true, JSON.stringify(note));
  assert.equal(note.result.wakes, false);
  const cancelled = await server.call("delivery", { message_id: note.result.messageId, cancel: true });
  assert.equal(cancelled.result.state, "cancelled");

  // A question for the user, with answers they press; then taken back.
  const choose = await server.call("ask", { questions: [{ question: "Which grammar?", choices: [{ label: "New", detail: "Breaks old files" }, { label: "Old" }], recommended: 1 }], background: "Both parse the fixtures." });
  assert.equal(choose.ok, true, JSON.stringify(choose));
  assert.equal(choose.result.to, "user");
  const card = fs.readFileSync(path.join(program, "tasks", "parser", "conversation.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).findLast(entry => entry.kind === "card");
  assert.deepEqual(card.questions, [{ text: "Which grammar?", choices: [{ label: "New", detail: "Breaks old files" }, { label: "Old" }], recommended: 0 }]);
  const withdrawn = await server.call("ask", { withdraw: "The old one is gone" });
  assert.equal(withdrawn.result?.withdrawn, true, JSON.stringify(withdrawn));

  const done = await server.call("report", { status: "Parser rewritten", state: "done", outputs: ["src/parser.ts"] });
  assert.equal(done.result.state, "done");
  const report = JSON.parse(fs.readFileSync(path.join(program, "tasks", "parser", "report.json"), "utf8"));
  assert.deepEqual(report.outputs, ["src/parser.ts"]);

  const bad = await server.call("report", { status: "x", state: "ask-coordinator" });
  assert.equal(bad.isError, true);
  assert.match(bad.error.message, /ask tool/);
});

// The app's control socket, as far as these tools need it: every request is kept, app.state lists
// one pane, and a command answers as the app does.
function fakeApp() {
  const requests = [];
  fs.writeFileSync(appToken, "secret\n");
  const server = net.createServer(connection => {
    let data = "";
    connection.setEncoding("utf8");
    connection.on("data", chunk => {
      data += chunk;
      const newline = data.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(data.slice(0, newline));
      requests.push(request);
      const result = request.method === "app.state"
        ? { sessions: [{ name: "web", workspaces: [{ id: "@1", name: "main", panes: [{ ref: "local:%1", kind: "terminal" }] }] }] }
        : request.method === "control.invoke" && request.params.id === "pane.zoom"
          ? { output: `pane=${request.params.pane} zoomed=true` }
          : request.method === "control.list" ? [] : {};
      connection.end(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
    });
  });
  server.listen(appSocket);
  return { requests, close: () => server.close() };
}

test("the app's commands are MCP tools too: app_ls, app_help and app_run, as the agent in its pane", async () => {
  const app = fakeApp();
  try {
    const server = mcpPane("mcp-app", `${cli} mcp`);
    servers.push(server);
    await server.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test" } });
    const listed = await server.call("app_ls", {});
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.equal(listed.result.you, `local:${server.pane}`);
    assert.equal(listed.result.sessions[0].workspaces[0].panes[0].ref, "local:%1");

    const zoomed = await server.call("app_run", { command: "pane.zoom", subject: "%1" });
    assert.equal(zoomed.ok, true, JSON.stringify(zoomed));
    assert.deepEqual(zoomed.changed, { "local:%1": { zoomed: true } });
    const invoke = app.requests.find(request => request.method === "control.invoke");
    assert.equal(invoke.params.id, "pane.zoom");
    assert.equal(invoke.params.pane, "local:%1");
    // The app's consent goes by who asks: the pane the agent runs in.
    assert.equal(invoke.params.actor, `local:${server.pane}`);
    assert.equal(invoke.params.act, undefined);

    const help = await server.request("tools/call", { name: "app_help", arguments: { command: "surface" } });
    assert.notEqual(help.result.isError, true, JSON.stringify(help));
    assert.match(help.result.content[0].text, /agents app surface run/);

    const bad = await server.call("app_run", { command: "pane.split", subject: "@4" });
    assert.equal(bad.isError, true);
    assert.match(bad.error.message, /pane ref/);
  } finally {
    app.close();
  }
});

test("an MCP server under Codex's shared daemon refuses, never acting as the daemon's pane, and takes `as`", async () => {
  // A stand-in for `codex app-server --managed-daemon` that starts the MCP server as its child.
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\n${cli} mcp\n`, { mode: 0o755 });
  const server = mcpPane("mcp-daemon", `${path.join(bin, "codex")} app-server --listen unix:// --managed-daemon`);
  servers.push(server);
  makeWorker(server.pane, "lexer");
  await server.request("initialize", { protocolVersion: "2025-06-18", capabilities: {} });

  const refused = await server.call("report", { status: "Lexing" }, { threadId: "01a1bdbf-0000-7000-8000-000000000001" });
  assert.equal(refused.isError, true);
  assert.equal(refused.error.code, "identityUnavailable");
  assert.match(refused.error.message, /shared app-server daemon/);
  assert.match(refused.error.message, /no pane is known to run Codex thread 01a1bdbf/);
  assert.equal(tmux("show-options", "-p", "-q", "-v", "-t", server.pane, "@agents_report"), "", "the report went through");

  const named = await server.call("report", { status: "Lexing", as: "lexer" });
  assert.equal(named.ok, true, JSON.stringify(named));
  assert.equal(named.result.task, "lexer");
  assert.equal(tmux("show-options", "-p", "-q", "-v", "-t", server.pane, "@agents_report"), "Lexing");
});

test("under Codex's shared daemon, the thread id finds the pane whose Codex runs it, by the hooks' state file", async () => {
  // A Codex TUI stand-in on the shared daemon (no --no-daemon), in a pane of its own.
  const tui = path.join(root, "tui");
  fs.mkdirSync(tui, { recursive: true });
  fs.writeFileSync(path.join(tui, "codex"), "setTimeout(() => {}, 600000);\n");
  const client = tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "web:", "-n", "codex-tui", `sh -c '${process.execPath} ${path.join(tui, "codex")}'`);
  makeWorker(client, "tokens");
  await sleep(500);
  const threadId = "01a1bdbf-0000-7000-8000-0000000000aa";
  const stateDir = path.join(home, ".local", "share", "agents-mcp-test", "state");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, `codex-${client}.json`), JSON.stringify({ agent: "codex", session: client, state: "working", ts: Math.floor(Date.now() / 1000) + 1, externalSessionId: threadId }));

  const server = servers.find(item => item.pane && tmux("display-message", "-p", "-t", item.pane, "#{window_name}") === "mcp-daemon");
  const mapped = await server.call("report", { status: "Tokenizing" }, { threadId });
  assert.equal(mapped.ok, true, JSON.stringify(mapped));
  assert.equal(mapped.result.task, "tokens");
  assert.equal(tmux("show-options", "-p", "-q", "-v", "-t", client, "@agents_report"), "Tokenizing");
  assert.notEqual(tmux("show-options", "-p", "-q", "-v", "-t", server.pane, "@agents_report"), "Tokenizing");

  // The same thread id recorded for a pane that runs no Codex on the daemon matches nothing.
  fs.renameSync(path.join(stateDir, `codex-${client}.json`), path.join(stateDir, `codex-${coordinator}.json`));
  const stale = await server.call("report", { status: "Tokenizing again" }, { threadId });
  assert.equal(stale.isError, true);
  assert.equal(stale.error.code, "identityUnavailable");
});
