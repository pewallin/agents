// `agent send --mode steer|queue` and message delivery records, against a private tmux server
// and a fake Codex app-server.
//
//   npx tsc && node --test tests/steer.test.mjs
//
// The tmux server lives under its own TMUX_TMPDIR with TMUX unset, and HOME points at a temporary
// directory, so nothing here reaches the user's tmux server, ~/.agents or any real agent. Agents
// are `cat` processes; a fake `agents runtime` reports their state from a JSON file. The fake
// app-server speaks just enough WebSocket and JSON-RPC for a steer: it keeps one thread whose
// state each test sets, and records every request.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { agentsCLIUnderTest, skillFolder } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aacs-"));
const home = path.join(root, "home");
const tmuxDir = path.join(root, "tmux");
const socket = path.join(tmuxDir, `tmux-${process.getuid()}`, "default");
const runtimeFile = path.join(root, "runtime.json");
const fakeAgents = path.join(root, "agents");
const program = path.join(root, "program");
const endpoints = path.join(home, ".local", "share", "agents-steer-test", "runtime", "tmp", "codex-app-server");

// AGENTS_TEST_TMUX=/path/to/tmux runs these tests on that tmux build; otherwise the one on PATH.
const testTmuxPath = process.env.AGENTS_TEST_TMUX ? `${path.dirname(process.env.AGENTS_TEST_TMUX)}:` : "";
const cli = agentsCLIUnderTest();
const skillDir = skillFolder();

const env = { ...process.env, AGENTS_APP_TAKEN_MS: "3600000", AGENTS_APP_SKILL_DIR: skillDir, PATH: `${testTmuxPath}${process.env.PATH}`, HOME: home, TMUX_TMPDIR: tmuxDir, AGENTS_APP_AGENTS_BIN: fakeAgents, AGENTS_PRODUCT_DIRNAME: "agents-steer-test" };
delete env.TMUX;
delete env.TMUX_PANE;
delete env.AGENTS_APP_TMUX_PANE_ID;
delete env.AGENTS_APP_AGENT_UUID;
delete env.AGENTS_HOME;
delete env.AGENTS_TMP_DIR;

function tmux(...args) {
  const result = spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8", env });
  assert.equal(result.status, 0, `tmux ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

// Asynchronous, so the fake app-server in this process can answer.
function run(pane, ...args) {
  return new Promise(resolve => {
    execFile(cli, [...args, "--json"], { env: { ...env, AGENTS_APP_TMUX_PANE_ID: pane } }, (error, stdout) => {
      resolve({ status: error?.code ?? 0, ...JSON.parse(stdout.trim().split("\n").pop()) });
    });
  });
}

// A status here comes from the agent's own reports unless an entry says otherwise.
function setRuntime(entries) {
  fs.writeFileSync(runtimeFile, JSON.stringify(entries.map(entry => (entry.status && !("stateSource" in entry) ? { ...entry, stateSource: "primary" } : entry))));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function eventually(check, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail("timed out");
    await sleep(250);
  }
}

function received(pane) {
  const text = tmux("capture-pane", "-p", "-J", "-t", pane, "-S", "-50");
  const files = [...new Set([...text.matchAll(/<agents-event [^>]*>.*? · read (\S+\.md)/g)].map(match => match[1]))];
  return [text, ...files.map(file => fs.readFileSync(file, "utf8"))].join("\n");
}

function queuedFiles(uuid) {
  try {
    return fs.readdirSync(path.join(program, ".queue", uuid));
  } catch {
    return [];
  }
}

// A WebSocket server of a few lines: text frames only, which is all JSON-RPC needs.
function fakeAppServer() {
  const state = {
    threadId: "thread-1",
    status: { type: "active", activeFlags: [] },
    turn: { id: "turn-1", status: "inProgress", items: [] },
    noSteer: false,
    requests: [],
  };
  const server = net.createServer(connection => {
    let buffer = Buffer.alloc(0);
    let open = false;
    const send = object => {
      const payload = Buffer.from(JSON.stringify(object));
      const header = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
      connection.write(Buffer.concat([header, payload]));
    };
    const answer = message => {
      state.requests.push(message);
      const reply = result => send({ jsonrpc: "2.0", id: message.id, result });
      const refuse = (code, text) => send({ jsonrpc: "2.0", id: message.id, error: { code, message: text } });
      switch (message.method) {
      case "initialize": return reply({ userAgent: "fake" });
      case "thread/loaded/list": return reply({ data: [state.threadId], nextCursor: null });
      case "thread/read": return reply({ thread: { id: state.threadId, parentThreadId: null, status: state.status } });
      case "thread/turns/list": return reply({ data: [structuredClone(state.turn)], nextCursor: null });
      case "turn/steer": {
        if (state.noSteer) return refuse(-32601, "method not found");
        if (state.turn.status !== "inProgress") return refuse(-32600, "no active turn to steer");
        if (message.params.expectedTurnId !== state.turn.id) return refuse(-32600, `expected active turn id \`${message.params.expectedTurnId}\` but found \`${state.turn.id}\``);
        state.turn.items.push({ type: "userMessage", id: `item-${state.turn.items.length}`, clientId: message.params.clientUserMessageId, content: message.params.input });
        return reply({ turnId: state.turn.id });
      }
      default: return message.id === undefined ? undefined : refuse(-32601, "method not found");
      }
    };
    connection.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!open) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const key = /Sec-WebSocket-Key: *(\S+)/i.exec(buffer.subarray(0, end).toString())[1];
        const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
        connection.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        buffer = buffer.subarray(end + 4);
        open = true;
      }
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        }
        if (buffer.length < offset + 4 + length) return;
        const mask = buffer.subarray(offset, offset + 4);
        const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length).map((byte, index) => byte ^ mask[index % 4]));
        buffer = buffer.subarray(offset + 4 + length);
        if (opcode === 8) {
          connection.end(Buffer.from([0x88, 0]));
          return;
        }
        if (opcode === 1) answer(JSON.parse(payload.toString()));
      }
    });
    connection.on("error", () => {});
  });
  return { state, server };
}

let fake;
let coordinator;
let worker;
let workerUUID;

function steers() {
  return fake.state.requests.filter(request => request.method === "turn/steer");
}

function recordEndpoint(pane, processId) {
  fs.mkdirSync(endpoints, { recursive: true });
  const { port } = fake.server.address();
  fs.writeFileSync(path.join(endpoints, `${pane.replace(/^%/, "pane-")}.json`), JSON.stringify({ url: `ws://127.0.0.1:${port}`, processId }));
}

function paneOption(pane, name, value) {
  tmux("set-option", "-p", "-t", pane, name, value);
}

before(async () => {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(program, { recursive: true });
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fakeAgents, `#!/bin/sh\n[ "$1" = runtime ] || exit 1\ncat ${JSON.stringify(runtimeFile)}\n`, { mode: 0o755 });
  setRuntime([]);
  tmux("new-session", "-d", "-s", "web", "-n", "main", "-x", "200", "-y", "50", "cat");
  coordinator = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  worker = tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "web:", "-n", "codex", "cat");
  const coordinatorUUID = crypto.randomUUID();
  workerUUID = crypto.randomUUID();
  for (const [pane, uuid, role] of [[coordinator, coordinatorUUID, "coordinator"], [worker, workerUUID, "worker"]]) {
    paneOption(pane, "@agents_uuid", uuid);
    paneOption(pane, "@agents_role", role);
    paneOption(pane, "@agents_program", program);
  }
  paneOption(worker, "@agents_task", "fix-login");
  // The thread has a record: what the coordinator sends it is on its page.
  fs.mkdirSync(path.join(program, "tasks", "fix-login"), { recursive: true });
  fs.writeFileSync(path.join(program, "tasks", "fix-login", "runs.jsonl"), "");
  paneOption(worker, "@agents_parent", coordinatorUUID);
  fake = fakeAppServer();
  await new Promise(resolve => fake.server.listen(0, "127.0.0.1", resolve));
  recordEndpoint(worker, Number(tmux("display-message", "-p", "-t", worker, "#{pane_pid}")));
});

after(() => {
  fake?.server.close();
  spawnSync("pkill", ["-f", `supervise --program ${program}`]);
  if (process.env.KEEP) return;
  spawnSync("tmux", ["-S", socket, "kill-server"], { env });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("steer puts a correction into the Codex worker's current turn, acknowledged by its id, and never queues it", async () => {
  setRuntime([{ session: coordinator, status: "idle" }, { session: worker, status: "working" }]);
  const result = await run(coordinator, "send", "Use the v2 endpoint, not v1", "--to", "fix-login", "--mode", "steer");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.result.mode, "steer");
  assert.equal(result.result.state, "acknowledged");
  assert.equal(result.result.turnId, "turn-1");
  assert.match(result.result.messageId, /^m-/);
  const [steer] = steers();
  assert.equal(steer.params.threadId, "thread-1");
  assert.equal(steer.params.expectedTurnId, "turn-1");
  assert.equal(steer.params.clientUserMessageId, result.result.messageId);
  assert.equal(steer.params.input[0].text, "From coordinator: Use the v2 endpoint, not v1");
  assert.deepEqual(queuedFiles(workerUUID), [], "a steered message is not also left in the queue");
  // On the thread's page it is in the turn under way, and names its delivery: no "not begun on it".
  const page = fs.readFileSync(path.join(program, "tasks", "fix-login", "conversation.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(page.filter(entry => entry.kind === "message").map(({ from, text, steer, delivery }) => ({ from, text, steer, delivery })), [
    { from: "coordinator", text: "Use the v2 endpoint, not v1", steer: true, delivery: result.result.messageId },
  ]);

  // The turn ends: nothing types the message into the prompt afterwards.
  fake.state.turn.status = "completed";
  fake.state.status = { type: "idle" };
  setRuntime([{ session: coordinator, status: "idle" }, { session: worker, status: "idle" }]);
  await sleep(6000);
  assert.ok(!received(worker).includes("Use the v2 endpoint"), "the steered message was typed in as well");

  const delivery = await run(coordinator, "delivery", result.result.messageId);
  assert.equal(delivery.ok, true, JSON.stringify(delivery));
  assert.equal(delivery.result.state, "acknowledged");
  assert.deepEqual(delivery.result.history.map(entry => entry.state), ["steering", "acknowledged"]);
});

test("a retry with the same id, or after a CLI that died mid-steer, never steers twice", async () => {
  fake.state.turn = { id: "turn-2", status: "inProgress", items: [] };
  fake.state.status = { type: "active", activeFlags: [] };
  setRuntime([{ session: coordinator, status: "idle" }, { session: worker, status: "working" }]);
  const before = steers().length;
  const first = await run(coordinator, "send", "Stop after the tests", "--to", "fix-login", "--mode", "steer", "--id", "fix-1");
  assert.equal(first.result.state, "acknowledged", JSON.stringify(first));
  const again = await run(coordinator, "send", "Stop after the tests", "--to", "fix-login", "--mode", "steer", "--id", "fix-1");
  assert.equal(again.ok, true);
  assert.equal(again.result.repeated, true);
  assert.equal(steers().length, before + 1);

  // A CLI that died after the steer and before its record: the record still says steering, and
  // the thread already holds the message by its id.
  const recordFile = path.join(program, ".run", "messages", "fix-1.json");
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  fs.writeFileSync(recordFile, JSON.stringify({ ...record, state: "steering" }));
  const resumed = await run(coordinator, "send", "--to", "fix-login", "--mode", "steer", "--id", "fix-1");
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.result.state, "acknowledged");
  assert.equal(steers().length, before + 1);
  assert.equal(fake.state.turn.items.filter(item => item.clientId === "fix-1").length, 1);

  // The same, retried as a queued send: Codex holds it, so it is not queued as well.
  fs.writeFileSync(recordFile, JSON.stringify({ ...record, state: "steering" }));
  const queuedRetry = await run(coordinator, "send", "--to", "fix-login", "--mode", "queue", "--id", "fix-1");
  assert.equal(queuedRetry.ok, true, JSON.stringify(queuedRetry));
  assert.equal(queuedRetry.result.state, "acknowledged");
  assert.deepEqual(queuedFiles(workerUUID), []);
});

test("steer into an idle agent or one waiting on an approval is refused with nothing sent, and the queued fallback delivers once", async () => {
  fake.state.turn = { id: "turn-3", status: "inProgress", items: [] };
  fake.state.status = { type: "active", activeFlags: ["waitingOnApproval"] };
  setRuntime([{ session: coordinator, status: "idle" }, { session: worker, status: "attention" }]);
  const before = steers().length;
  const approval = await run(coordinator, "send", "Never mind the migration", "--to", "fix-login", "--mode", "steer");
  assert.equal(approval.ok, false);
  assert.equal(approval.status, 3);
  assert.equal(approval.error.code, "steerUnavailable");
  assert.equal(approval.error.sent, false);
  assert.match(approval.error.message, /waits on an approval/);
  assert.equal(steers().length, before);

  fake.state.turn.status = "completed";
  fake.state.status = { type: "idle" };
  setRuntime([{ session: coordinator, status: "idle" }, { session: worker, status: "working" }]);
  const idle = await run(coordinator, "send", "Also bump the version", "--to", "fix-login", "--mode", "steer", "--id", "bump-1");
  assert.equal(idle.ok, false);
  assert.equal(idle.error.why, "notWorking");
  assert.equal(idle.error.delivery.state, "notSent");
  assert.deepEqual(queuedFiles(workerUUID), [], "a refused steer queues nothing by itself");
  assert.match(idle.error.fallback, /agents'? send --to fix-login --id bump-1 --mode queue/);

  // The fallback, as given: no text needed, the record keeps it. The worker still works, so it waits.
  const queued = await run(coordinator, ...idle.error.fallback.replace(/^\S+ /, "").replace(/ --json$/, "").split(" "));
  assert.equal(queued.ok, true, JSON.stringify(queued));
  assert.equal(queued.result.state, "queued");
  assert.equal(queued.result.messageId, "bump-1");
  assert.match(queued.result.hint, /--mode steer/);
  await sleep(5000);
  assert.ok(!received(worker).includes("Also bump the version"), "a queued line waits while the agent works");
  const held = await run(coordinator, "delivery", "bump-1");
  assert.equal(held.result.state, "queued");
  assert.match(held.result.waiting, /is working, not waiting at its prompt/);

  setRuntime([{ session: coordinator, status: "idle" }, { session: worker, status: "idle" }]);
  await eventually(() => received(worker).includes("From coordinator: Also bump the version"));
  // The record says delivered once the line is typed and submitted.
  let delivered;
  for (let attempt = 0; attempt < 20 && delivered?.result.state !== "delivered"; attempt += 1) {
    delivered = await run(coordinator, "delivery", "bump-1");
    await sleep(250);
  }
  assert.equal(delivered.result.state, "delivered");
  // A retry after delivery reports it and sends nothing.
  const retry = await run(coordinator, "send", "Also bump the version", "--to", "fix-login", "--id", "bump-1");
  assert.equal(retry.result.repeated, true);
  assert.equal(retry.result.state, "delivered");
  await sleep(5000);
  assert.equal(received(worker).split("From coordinator: Also bump the version").length - 1, 1);
});

test("steer is refused for an agent without a steering API, an app-server of another process, and a Codex without turn/steer", async () => {
  setRuntime([{ session: coordinator, status: "idle" }, { session: worker, status: "working" }]);
  // The coordinator's pane has no app-server: like Claude Code, Kiro or Pi.
  const other = await run(worker, "send", "Ping", "--to", "parent", "--mode", "steer");
  assert.equal(other.ok, false);
  assert.equal(other.error.why, "unsupported");
  assert.match(other.error.message, /takes no steered messages/);

  // An endpoint file whose process is not in the pane (a stale pane number, another tmux server).
  recordEndpoint(worker, process.pid);
  const stale = await run(coordinator, "send", "Ping", "--to", "fix-login", "--mode", "steer");
  assert.equal(stale.ok, false);
  assert.match(stale.error.message, /does not belong to the agent in that pane now/);
  recordEndpoint(worker, Number(tmux("display-message", "-p", "-t", worker, "#{pane_pid}")));

  fake.state.turn = { id: "turn-4", status: "inProgress", items: [] };
  fake.state.status = { type: "active", activeFlags: [] };
  fake.state.noSteer = true;
  const old = await run(coordinator, "send", "Ping", "--to", "fix-login", "--mode", "steer");
  fake.state.noSteer = false;
  assert.equal(old.ok, false);
  assert.match(old.error.message, /no turn\/steer/);
  assert.deepEqual(queuedFiles(workerUUID), []);
});

test("a line whose CLI stopped before it typed it waits again, and is typed once", async () => {
  setRuntime([{ session: coordinator, status: "idle" }, { session: worker, status: "idle" }]);
  const dir = path.join(program, ".queue", workerUUID);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${Date.now()}-half-1.txt`;
  fs.writeFileSync(path.join(dir, `${name}.sending`), JSON.stringify({ id: "half-1", summary: "Message from coordinator", text: "From coordinator: Half typed" }));
  fs.writeFileSync(path.join(program, ".run", "messages", "half-1.json"), JSON.stringify({ id: "half-1", state: "typing", program, target: workerUUID }));
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(path.join(dir, `${name}.sending`), old, old);
  // Another line makes the supervisor look at the queue.
  const next = await run(coordinator, "send", "After the half line", "--to", "fix-login");
  assert.equal(next.ok, true);
  await eventually(() => received(worker).includes("From coordinator: After the half line"));
  let half;
  await eventually(async () => ["delivered", "begun"].includes((half = await run(coordinator, "delivery", "half-1")).result.state));
  assert.equal(queuedFiles(workerUUID).length, 0);
  assert.ok(received(worker).includes("From coordinator: Half typed"));
});

// Claude Code and Pi: the pane's steer inbox, which the agent's own hook or extension takes from.
function inboxOf(pane) {
  const server = tmux("display-message", "-p", "#{pid}");
  return path.join(home, ".local", "share", "agents-steer-test", "runtime", "tmp", "steer", `${server}-pane-${pane.slice(1)}`);
}

function inboxWorker(name, harness) {
  const pane = tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "web:", "-n", name, "cat");
  paneOption(pane, "@agents_uuid", crypto.randomUUID());
  paneOption(pane, "@agents_role", "worker");
  paneOption(pane, "@agents_program", program);
  paneOption(pane, "@agents_task", name);
  paneOption(pane, "@agents_parent", tmux("show-options", "-p", "-q", "-v", "-t", coordinator, "@agents_uuid"));
  const inbox = inboxOf(pane);
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, "harness.json"), JSON.stringify({ harness, pid: Number(tmux("display-message", "-p", "-t", pane, "#{pane_pid}")) }));
  return { pane, inbox };
}

// What the hook or extension does when it takes a message.
function take(inbox, id, state = "steered") {
  fs.renameSync(path.join(inbox, `${id}.msg`), path.join(inbox, `${id}.taken`));
  fs.writeFileSync(path.join(inbox, `${id}.ack.json`), JSON.stringify({ state, detail: "taken by the test" }));
}

test("a Claude worker is offered the correction; its hook takes it at the next tool call, and only once", async () => {
  const { pane, inbox } = inboxWorker("claude-task", "claude");
  setRuntime([{ session: coordinator, status: "idle" }, { session: pane, status: "working" }]);
  const offered = await run(coordinator, "send", "Use the v2 endpoint", "--to", "claude-task", "--mode", "steer", "--id", "c-1");
  assert.equal(offered.ok, true, JSON.stringify(offered));
  assert.equal(offered.result.state, "offered");
  assert.equal(offered.result.harness, "claude");
  assert.equal(offered.result.delivered, false);
  assert.match(offered.result.next, /after its next tool call/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(inbox, "c-1.msg"), "utf8")).text, "From coordinator: Use the v2 endpoint");
  assert.deepEqual(queuedFiles(tmux("show-options", "-p", "-q", "-v", "-t", pane, "@agents_uuid")), []);

  take(inbox, "c-1");
  const steered = await run(coordinator, "delivery", "c-1");
  assert.equal(steered.result.state, "steered");
  const again = await run(coordinator, "send", "Use the v2 endpoint", "--to", "claude-task", "--mode", "steer", "--id", "c-1");
  assert.equal(again.result.repeated, true);
  assert.ok(!fs.existsSync(path.join(inbox, "c-1.msg")), "a repeated send offers nothing again");

  // The worker ends its turn; the supervisor never types the steered message in.
  setRuntime([{ session: coordinator, status: "idle" }, { session: pane, status: "idle" }]);
  await sleep(6000);
  assert.ok(!received(pane).includes("Use the v2 endpoint"));
});

test("an offer whose turn ends first is withdrawn, reaches nobody, and the coordinator is told how to queue it", async () => {
  const { pane, inbox } = inboxWorker("claude-late", "claude");
  setRuntime([{ session: coordinator, status: "idle" }, { session: pane, status: "working" }]);
  const offered = await run(coordinator, "send", "Too late for this turn", "--to", "claude-late", "--mode", "steer", "--id", "c-2");
  assert.equal(offered.result.state, "offered");
  setRuntime([{ session: coordinator, status: "idle" }, { session: pane, status: "idle" }]);
  await eventually(() => fs.existsSync(path.join(inbox, "c-2.withdrawn")), 30000);
  assert.ok(!fs.existsSync(path.join(inbox, "c-2.msg")));
  const delivery = await run(coordinator, "delivery", "c-2");
  assert.equal(delivery.result.state, "notSent");
  assert.match(delivery.result.reason, /turn ended before the Claude Code took it/);
  await eventually(() => received(coordinator).includes("Message c-2 to claude-late was not steered and reached nobody"), 30000);
  assert.ok(received(coordinator).includes("--id c-2 --mode queue"));
  assert.ok(!received(pane).includes("Too late for this turn"));
});

test("a Pi worker takes the correction at once, and steer is refused for an idle one or one whose harness is gone", async () => {
  const { pane, inbox } = inboxWorker("pi-task", "pi");
  setRuntime([{ session: coordinator, status: "idle" }, { session: pane, status: "working" }]);
  const taker = setInterval(() => {
    if (fs.existsSync(path.join(inbox, "p-1.msg"))) take(inbox, "p-1");
  }, 100);
  try {
    const steered = await run(coordinator, "send", "Focus on the parser", "--to", "pi-task", "--mode", "steer", "--id", "p-1");
    assert.equal(steered.ok, true, JSON.stringify(steered));
    assert.equal(steered.result.state, "steered");
    assert.equal(steered.result.delivered, true);
  } finally {
    clearInterval(taker);
  }
  fs.writeFileSync(path.join(inbox, "p-1.ack.json"), JSON.stringify({ state: "acknowledged", detail: "Pi delivered it" }));
  assert.equal((await run(coordinator, "delivery", "p-1")).result.state, "acknowledged");

  setRuntime([{ session: coordinator, status: "idle" }, { session: pane, status: "idle" }]);
  const idle = await run(coordinator, "send", "Nothing to steer", "--to", "pi-task", "--mode", "steer");
  assert.equal(idle.ok, false);
  assert.equal(idle.error.why, "notWorking");
  assert.ok(!fs.readdirSync(inbox).some(name => name.endsWith(".msg")));

  setRuntime([{ session: coordinator, status: "idle" }, { session: pane, status: "working" }]);
  fs.writeFileSync(path.join(inbox, "harness.json"), JSON.stringify({ harness: "pi", pid: process.pid }));
  const gone = await run(coordinator, "send", "Nothing to steer", "--to", "pi-task", "--mode", "steer");
  assert.equal(gone.ok, false);
  assert.equal(gone.error.why, "unsupported");
  assert.match(gone.error.message, /the agent that last took them there is gone/);
});
