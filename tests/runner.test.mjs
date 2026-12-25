// A runner end to end (docs/runner.md): a project kept on one computer, a thread of it that runs on
// another, and a network between them that goes and comes back. The two computers are two homes, each
// with its own folder of ours, tmux server, checkout and stand-in agent; nothing is shared but the wire.
//
//   npx tsc && node --test tests/runner.test.mjs
//
// As in hub.test.mjs nothing here reaches the user's tmux server or ~/.agents.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { agentsCLIUnderTest, skillFolder } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aacr-"));
const cli = agentsCLIUnderTest();
const agentSource = path.join(root, "agent.c");
fs.writeFileSync(agentSource, "#include <unistd.h>\nint main(void){char b[4096];ssize_t n;while((n=read(0,b,sizeof b))>0)write(1,b,n);return 0;}\n");

async function eventually(check, timeoutMs = 30000, what = "timed out") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(typeof what === "function" ? what() : what);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const readLines = (file) => { try { return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; } };
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };

/** One computer: a home, a checkout, a tmux server and an agent on its PATH that echoes what it is given. */
function computer(name) {
  const at = path.join(root, name);
  const home = path.join(at, "home");
  const folder = path.join(home, "code", "shop");
  const tmuxDir = path.join(at, "tmux");
  const socket = path.join(tmuxDir, `tmux-${process.getuid()}`, "default");
  const bin = path.join(at, "bin");
  const runtimeFile = path.join(at, "runtime.json");
  const fakeAgents = path.join(at, "agents");
  for (const dir of [folder, bin]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fakeAgents, `#!/bin/sh\n[ "$1" = acp-agents ] && { echo '{"agents":[]}'; exit 0; }\n[ "$1" = session-file ] && exec ${JSON.stringify(cli)} "$@"\n[ "$1" = runtime ] || exit 1\ncat ${JSON.stringify(runtimeFile)}\n`, { mode: 0o755 });
  fs.writeFileSync(runtimeFile, "[]");
  assert.equal(spawnSync("cc", ["-o", path.join(bin, "kiro-cli"), agentSource]).status, 0);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, AGENTS_APP_TAKEN_MS: "3600000", AGENTS_APP_SKILL_DIR: skillFolder(), HOME: home, TMUX_TMPDIR: tmuxDir, AGENTS_APP_AGENTS_BIN: fakeAgents, AGENTS_PRODUCT_DIRNAME: "agents-runner-test" };
  for (const variable of ["TMUX", "TMUX_PANE", "AGENTS_APP_TMUX_PANE_ID", "AGENTS_USER_ACT", "AGENTS_USER_ACT_SOCKET"]) delete env[variable];
  const tmux = (...args) => spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8", env }).stdout.trim();
  tmux("new-session", "-d", "-s", "work", "-x", "200", "-y", "50", "-c", folder, "cat");
  const own = {
    home, folder, env, tmux, socket,
    agents: path.join(home, ".local", "share", "agents-runner-test"),
    command: (...args) => spawnSync(cli, args, { encoding: "utf8", env, cwd: folder }),
    /** The same for one that uses the wire, which is this process's to carry. */
    dial: (...args) => new Promise((resolve) => {
      const child = spawn(cli, args, { env, cwd: folder });
      const told = { stdout: "", stderr: "" };
      for (const stream of ["stdout", "stderr"]) child[stream].on("data", (chunk) => { told[stream] += chunk; });
      child.on("close", (status) => resolve({ status, ...told }));
    }),
    /** Runs `agents <args> --json` as the agent of a pane, and answers what it said. */
    run(pane, ...args) {
      const result = spawnSync(cli, [...args, "--json"], { encoding: "utf8", env: { ...env, ...(pane ? { AGENTS_APP_TMUX_PANE_ID: pane } : {}) }, cwd: folder });
      return { stderr: result.stderr, ...JSON.parse(result.stdout.trim().split("\n").pop() || "{}") };
    },
    windows: () => tmux("list-panes", "-a", "-F", "#{@agents_task}\t#{pane_id}\t#{@agents_run}").split("\n").filter((line) => line.split("\t")[2]).map((line) => { const [task, pane, run] = line.split("\t"); return { task: task || "coordinator", pane, run }; }),
    window: (task) => own.windows().find((window) => window.task === task),
    idle: () => fs.writeFileSync(runtimeFile, JSON.stringify(own.windows().map(({ pane }) => ({ stateSource: "primary", session: pane, status: "idle" })))),
    /** What reached an agent: its screen, and each message file a typed line on it names. */
    received(pane) {
      const text = tmux("capture-pane", "-p", "-J", "-t", pane, "-S", "-300");
      return [text, ...new Set([...text.matchAll(/<agents-event [^>]*>.*? · read (\S+\.md)/g)].map((match) => read(match[1])))].join("\n");
    },
  };
  return own;
}

const studio = computer("studio");
const laptop = computer("laptop");

/** The network between them: it can be cut and mended. */
const wire = { sockets: new Set(), cut: false, server: undefined, url: "" };
function cutWire() { wire.cut = true; for (const each of wire.sockets) each.destroy(); }
function mendWire() { wire.cut = false; }

let program;
let copy;
let coordinator;
let hub;
let runner;
let key;
let task;
const said = { hub: "", runner: "" };
const children = [];

function start(computer, name, ...args) {
  const child = spawn(cli, args, { env: computer.env, cwd: computer.folder });
  said[name] = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { said[name] += chunk; });
  children.push(child);
  return child;
}

const kept = (name = task) => readLines(path.join(program, "tasks", name, "conversation.jsonl"));
const copied = (name = task) => readLines(path.join(copy, "tasks", name, "conversation.jsonl"));
const post = (body) => fetch(`${wire.hubURL}/p/${path.basename(program)}/api/record`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Connection: "close" }, body: JSON.stringify(body) }).then((response) => response.json());
/** What the coordinator has been told, or has next in its queue: this stand-in begins no turn, and a
 *  line it has not begun on holds the ones after it. */
const told = () => [studio.received(coordinator.pane), ...fs.readdirSync(path.join(program, ".queue"), { recursive: true }).map((name) => read(path.join(program, ".queue", name)))].join("\n");
const once = (entries, found) => entries.filter(found).length === 1;

before(async () => {
  studio.idle();
  const made = studio.run(undefined, "project", "new", "--name", "Shop", "--folder", studio.folder, "--goal", "Build a checkout", "--agent", "kiro-cli");
  assert.equal(made.ok, true, JSON.stringify(made));
  program = made.result.program;
  coordinator = await eventually(() => studio.window("coordinator"));
  studio.idle();
  await eventually(() => studio.received(coordinator.pane).includes("ROLE: coordinator"));
});

after(() => {
  for (const child of children) child.kill();
  wire.server?.close();
  for (const each of wire.sockets) each.destroy();
  for (const folder of [program, copy].filter(Boolean)) {
    const pid = Number(read(path.join(folder, ".run", "supervisor.pid")).trim());
    if (pid > 0) { try { process.kill(pid); } catch { /* gone */ } }
  }
  if (process.env.KEEP) return;
  for (const each of [studio, laptop]) spawnSync("tmux", ["-S", each.socket, "kill-server"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("without a runner a project's threads run where it is kept, and nothing of one is written", () => {
  const refused = studio.run(coordinator.pane, "spawn", "--title", "Try it elsewhere", "Try.", "--on", "Laptop");
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /no runner/);
  assert.equal(fs.existsSync(path.join(program, "tasks", "try-it-elsewhere")), false);
  assert.equal(fs.existsSync(path.join(program, ".run", "runners.json")), false);
  assert.match(laptop.command("runner", "start").stderr, /joined no project/);
});

test("the other computer joins with a link that works once, for that project alone", async () => {
  hub = start(studio, "hub", "hub", "serve", "--project", "Shop", "--port", "0");
  const url = (await eventually(() => /at (http\S+) until/.exec(said.hub)))[1];
  wire.hubURL = url;
  wire.server = net.createServer((client) => {
    if (wire.cut) { client.destroy(); return; }
    const far = net.connect(Number(new URL(wire.hubURL).port), "127.0.0.1");
    for (const [socket, other] of [[client, far], [far, client]]) {
      wire.sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => { wire.sockets.delete(socket); other.destroy(); });
      socket.pipe(other);
    }
  });
  await new Promise((resolve) => wire.server.listen(0, "127.0.0.1", resolve));
  wire.url = `http://127.0.0.1:${wire.server.address().port}`;

  const link = /'(http\S+)'/.exec(studio.command("hub", "link", "--runner", "--name", "Laptop", "--project", "Shop").stdout)[1].replace(url, wire.url);
  const joined = await laptop.dial("runner", "join", link, "--folder", laptop.folder);
  assert.equal(joined.status, 0, joined.stderr);
  assert.match(joined.stdout, /This computer is Laptop for Shop/);
  assert.match((await laptop.dial("runner", "join", link, "--folder", laptop.folder)).stderr, /has been used/);
  copy = path.join(laptop.agents, "runner", "projects", path.basename(program));
  const saved = path.join(laptop.agents, "runner", `${path.basename(program)}.json`);
  assert.equal(fs.statSync(saved).mode & 0o777, 0o600);

  // Its key takes that project's work and opens no page, no record and no other project.
  const { key: own, at } = JSON.parse(read(saved));
  const ask = (address, method = "GET") => fetch(address, { method, headers: { Authorization: `Bearer ${own}` }, ...(method === "POST" ? { body: "{}" } : {}) }).then((response) => response.status);
  assert.equal(await ask(`${at}/api/record/events?record=coordinator`), 403);
  assert.equal(await ask(`${at}/api/record`, "POST"), 403);
  assert.equal(await ask(`${wire.url}/api/record/events`), 403);
  // And a page's key takes no runner's work.
  const invitation = /#pair=(\S+)/.exec(studio.command("hub", "link", "--name", "Phone").stdout)[1];
  key = (await (await fetch(`${url}/api/pair`, { method: "POST", body: JSON.stringify({ invitation }) })).json()).key;
  assert.equal((await fetch(`${at}/api/runner/work`, { method: "POST", body: "{}", headers: { Authorization: `Bearer ${key}` } })).status, 403);

  runner = start(laptop, "runner", "runner", "start");
  await eventually(() => said.runner.includes("Shop: connected as Laptop"), 10000, () => said.runner);
});

test("the coordinator starts a thread there, its agent works in that computer's checkout, and its page is the project's", async () => {
  fs.writeFileSync(path.join(program, "MEMORY.md"), "# Shop\n\nPrices are in euro.\n");
  const spawned = studio.run(coordinator.pane, "spawn", "--title", "Build the checkout", "Build a checkout in server.py.", "--on", "laptop");
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  assert.equal(spawned.result.on, "Laptop");
  task = spawned.result.task;
  const worker = await eventually(() => laptop.window(task), 20000, () => said.runner + said.hub);
  laptop.idle();
  await eventually(() => laptop.received(worker.pane).includes("ROLE: worker"));
  assert.equal(laptop.tmux("display-message", "-p", "-t", worker.pane, "#{pane_current_path}"), fs.realpathSync(laptop.folder));
  assert.equal(studio.window(task), undefined);
  const brief = read(path.join(copy, "tasks", task, "brief.md"));
  assert.match(brief, /Build a checkout in server\.py\./);
  assert.ok(brief.includes(copy) && !brief.includes(studio.home), brief);
  assert.match(read(path.join(copy, "MEMORY.md")), /Prices are in euro/);

  // What it posts is on the project's page, with its file, and links to a file of the checkout as there.
  fs.writeFileSync(path.join(laptop.folder, "plan.txt"), "first the cart");
  assert.equal(laptop.run(worker.pane, "post", `The cart is in ${laptop.folder}/src/cart.ts.`, "--attach", path.join(laptop.folder, "plan.txt")).ok, true);
  const posted = await eventually(() => kept().find((entry) => entry.kind === "post"));
  assert.equal(posted.text, `The cart is in ${laptop.folder}/src/cart.ts.`);
  assert.ok(posted.files[0].startsWith(path.join(program, "tasks", task, "files")));
  assert.equal(read(posted.files[0]), "first the cart");
  const run = await eventually(() => readLines(path.join(program, "tasks", task, "runs.jsonl")).at(-1));
  assert.equal(run.on, "Laptop");
  assert.equal(run.pane, undefined);
});

test("the user writes on the page, with a picture, and stops nothing: it reaches the agent there, once", async () => {
  const worker = laptop.window(task);
  const sent = await post({ op: "action", action: "send", record: task, text: "Use the blue button", cid: "c-1", files: [{ name: "button.png", data: Buffer.from("a picture").toString("base64") }] });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  await eventually(() => laptop.received(worker.pane).includes("Use the blue button"), 20000);
  const message = kept().find((entry) => entry.cid === "c-1");
  assert.equal((await eventually(() => copied().find((entry) => entry.id === message.id))).text, "Use the blue button");
  const there = copied().find((entry) => entry.id === message.id).files[0];
  assert.ok(there.startsWith(copy));
  assert.equal(read(there), "a picture");
  // The coordinator is told of it where it runs.
  await eventually(() => studio.received(coordinator.pane).includes("Use the blue button") || read(path.join(program, ".queue", "coordinator")) || fs.readdirSync(path.join(program, ".queue")).some((name) => fs.readdirSync(path.join(program, ".queue", name)).some((file) => read(path.join(program, ".queue", name, file)).includes("Use the blue button"))));
  // Nothing for it to stop: the answer is the other computer's own.
  const stopped = await post({ op: "action", action: "stop", record: task });
  assert.equal(stopped.ok, false);
  assert.match(stopped.error.message, /Open Terminal|stop/);
});

test("a question goes to the user and back, and one to the coordinator is answered in the turn that asked", async () => {
  const worker = laptop.window(task);
  assert.equal(laptop.run(worker.pane, "ask", "--user", "Card or invoice first?").ok, true);
  const card = await eventually(() => kept().find((entry) => entry.kind === "card"));
  assert.equal((await post({ op: "action", action: "send", record: task, text: "Card", card: undefined })).ok, true);
  await eventually(() => laptop.received(worker.pane).includes('answering your question "Card or invoice first?"'), 20000);
  assert.ok(once(kept(), (entry) => entry.kind === "answer" && entry.card === card.card));
  assert.ok(once(copied(), (entry) => entry.kind === "answer" && entry.card === card.card));

  const asking = spawn(cli, ["ask", "Which currency?", "--json"], { env: { ...laptop.env, AGENTS_APP_TMUX_PANE_ID: worker.pane }, cwd: laptop.folder });
  let answer = "";
  asking.stdout.on("data", (chunk) => { answer += chunk; });
  studio.idle();
  await eventually(() => studio.received(coordinator.pane).includes("Which currency?"), 20000);
  // The checkout is where the thread says; the copy of the record there is nothing to the project.
  assert.ok(!studio.received(coordinator.pane).includes(laptop.agents));
  assert.equal(studio.run(coordinator.pane, "send", "Euro, see the memory", "--to", task).ok, true);
  await eventually(() => answer, 20000);
  assert.equal(JSON.parse(answer.trim().split("\n").at(-1)).result.answer, "Euro, see the memory");
});

test("what its agent asks leave to do is answered at that computer's own terminal, and allowed nowhere else", async () => {
  const { run } = laptop.window(task);
  const card = { id: `c-${Date.now().toString(36)}-0a0b0c`, at: new Date().toISOString(), kind: "card", card: "leave-1", ask: "permission", run, text: "May Kiro run this?", options: ["Allow once", "Reject"], kinds: ["allow_once", "reject_once"], tool: { title: "npm publish", kind: "execute", rawInput: { command: "npm publish" } } };
  fs.appendFileSync(path.join(copy, "tasks", task, "conversation.jsonl"), `${JSON.stringify(card)}\n`);
  await eventually(() => kept().some((entry) => entry.card === "leave-1"));
  const refused = await post({ op: "action", action: "send", record: task, text: "Allow once", card: "leave-1" });
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /Only Laptop itself takes a yes/);
  assert.equal(kept().filter((entry) => entry.kind === "answer" && entry.card === "leave-1").length, 0);
  await eventually(() => /asks for your approval\. Answer on this computer: agents approve/.test(said.runner), 20000, () => said.runner);

  // A yes takes the computer's password, which no test has: this is its no (src/approvals has the rest).
  laptop.tmux("new-window", "-d", "-t", "work:", "-n", "yes", "-c", laptop.folder, `${JSON.stringify(cli)} approve; sleep 60`);
  const screen = () => laptop.tmux("capture-pane", "-p", "-t", "work:yes");
  await eventually(() => /npm publish[^]*Reject[^]*leave it waiting:/.test(screen()), 20000, screen);
  laptop.tmux("send-keys", "-t", "work:yes", /(\d) {2}Reject/.exec(screen())[1], "Enter");
  await eventually(() => /told its agent/.test(screen()), 10000, screen);
  await eventually(() => once(kept(), (entry) => entry.kind === "answer" && entry.card === "leave-1" && entry.choice === "Reject"));
  laptop.tmux("kill-window", "-t", "work:yes");
});

test("with the network gone the thread goes on, what is written waits, and all of it arrives once", async () => {
  const worker = laptop.window(task);
  const before = kept().length;
  cutWire();
  await eventually(() => said.runner.includes("no connection"), 10000, () => said.runner);
  await eventually(() => JSON.parse(read(path.join(program, ".run", "runners.json"))).runners[0].connected === false);

  assert.equal(laptop.run(worker.pane, "post", "The cart works.").ok, true);
  fs.appendFileSync(path.join(copy, "MEMORY.md"), "\nThe cart keeps thirty days.\n");
  fs.appendFileSync(path.join(program, "MEMORY.md"), "\nInvoices come later.\n");
  assert.equal(laptop.run(worker.pane, "report", "The cart works", "--done").ok, true);
  const written = await post({ op: "action", action: "send", record: task, text: "Now the receipt", cid: "c-2" });
  assert.equal(written.ok, true, JSON.stringify(written));
  assert.match(written.result.waits, /Laptop is not connected/);
  // It waits for Laptop, not for work: nothing says Working until it is back.
  const listed = JSON.parse(studio.command("threads", "--program", program, "--json").stdout);
  assert.equal((listed.result?.threads ?? listed.threads).find((row) => row.task === task).state, "idle");
  const stopped = await post({ op: "action", action: "stop", record: task });
  assert.match(stopped.error.message, /Laptop, which is not connected/);
  // A thread started meanwhile starts when it is back.
  const later = studio.run(coordinator.pane, "spawn", "--title", "Print a receipt", "Print it.", "--on", "Laptop");
  assert.match(later.result.waits, /not connected/);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(kept().length, before + 1);
  assert.equal(laptop.window(later.result.task), undefined);
  // Nobody here took it for a coordinator that rests.
  assert.equal(laptop.windows().filter((window) => window.task === "coordinator").length, 0);

  mendWire();
  await eventually(() => kept().some((entry) => entry.kind === "post" && entry.text === "The cart works."), 20000, () => said.runner);
  await eventually(() => laptop.received(worker.pane).includes("Now the receipt"), 20000);
  await eventually(() => laptop.window(later.result.task), 20000);
  laptop.idle();
  studio.idle();
  await eventually(() => /is done: The cart works/.test(told()), 20000, told);
  await eventually(() => /thirty days/.test(read(path.join(program, "MEMORY.md"))) && /Invoices come later/.test(read(path.join(copy, "MEMORY.md"))), 10000);
  assert.match(read(path.join(program, "MEMORY.md")), /Invoices come later/);
  for (const side of [kept(), copied()]) {
    assert.ok(once(side, (entry) => entry.kind === "post" && entry.text === "The cart works."));
    assert.ok(once(side, (entry) => entry.cid === "c-2"));
    assert.equal(new Set(side.map((entry) => entry.id)).size, side.length);
  }
  await eventually(() => JSON.stringify(kept().map((entry) => entry.id).sort()) === JSON.stringify(copied().map((entry) => entry.id).sort()), 10000);
});

test("either program stopped and started again goes on where it was", async () => {
  runner.kill();
  await eventually(() => runner.exitCode !== null || runner.signalCode);
  const worker = laptop.window(task);
  assert.equal(laptop.run(worker.pane, "post", "While nobody listened.").ok, true);
  assert.equal(laptop.run(worker.pane, "report", "The receipt prints", "--done").ok, true);
  // Longer than the supervisor there takes to look through what waits: it is not its to give up on.
  await new Promise((resolve) => setTimeout(resolve, 5000));
  runner = start(laptop, "runner", "runner", "start", "Shop");
  await eventually(() => kept().some((entry) => entry.text === "While nobody listened."), 20000, () => said.runner);
  await eventually(() => /is done: The receipt prints/.test(told()), 20000, told);
  hub.kill();
  await eventually(() => said.runner.includes("no connection"), 20000, () => said.runner);
  assert.equal(JSON.parse(read(path.join(program, ".run", "runners.json"))).runners[0].connected, false);
  assert.equal(laptop.run(worker.pane, "post", "While no hub ran.").ok, true);
  hub = start(studio, "hub", "hub", "serve", "--project", "Shop", "--port", new URL(wire.hubURL).port);
  await eventually(() => kept().some((entry) => entry.text === "While no hub ran."), 30000, () => said.runner + said.hub);
  assert.ok(once(kept(), (entry) => entry.text === "Now the receipt"));
});

test("resolved on the page, its agent rests there; written to again, it starts there", async () => {
  assert.equal((await post({ op: "action", action: "resolve", record: task })).ok, true);
  await eventually(() => !laptop.window(task), 20000);
  assert.equal((await post({ op: "action", action: "send", record: task, text: "One more thing" })).ok, true);
  const again = await eventually(() => laptop.window(task), 20000, () => said.runner);
  laptop.idle();
  await eventually(() => laptop.received(again.pane).includes("One more thing"), 20000);
  assert.equal(studio.window(task), undefined);
});

test("deleted from a message on the page, it is gone on both computers, and back when that is undone", async () => {
  const last = kept().findLast((entry) => entry.text === "One more thing");
  const shown = async () => (await post({ op: "page", record: task })).page.entries;
  const deleted = await post({ op: "action", action: "delete", record: task, entry: last.id });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  const cut = await eventually(() => kept().find((entry) => entry.kind === "deleted" && entry.from === last.id), 10000);
  assert.ok((await shown()).some((entry) => entry.id === cut.id));
  const undone = await post({ op: "action", action: "undelete", record: task, deleted: cut.id });
  assert.equal(undone.ok, true, JSON.stringify(undone));
  await eventually(() => kept().some((entry) => entry.kind === "restored" && entry.deleted === cut.id), 10000);
  assert.ok(copied().some((entry) => entry.kind === "restored" && entry.deleted === cut.id));
  // An undo rests the agent; the next message starts it.
  assert.equal((await post({ op: "action", action: "send", record: task, text: "Go on" })).ok, true);
  const again = await eventually(() => laptop.window(task), 20000, () => said.runner);
  laptop.idle();
  await eventually(() => laptop.received(again.pane).includes("Go on"), 20000);
});

test("a computer that dies in the middle of a turn ends it when it is back, and takes what waited", async () => {
  const worker = laptop.window(task);
  const at = new Date();
  fs.appendFileSync(path.join(copy, "tasks", task, "conversation.jsonl"), `${JSON.stringify({ kind: "turn", run: worker.run, phase: "start", id: `t-${at.getTime().toString(36)}-0000aa`, at: at.toISOString() })}\n`);
  await eventually(() => kept().at(-1).id.endsWith("-0000aa"), 10000);
  runner.kill("SIGKILL");
  laptop.tmux("kill-server");
  await eventually(() => JSON.parse(read(path.join(program, ".run", "runners.json"))).runners[0].connected === false, 10000);
  assert.equal((await post({ op: "action", action: "send", record: task, text: "Are you there" })).ok, true);
  runner = start(laptop, "runner", "runner", "start");
  const again = await eventually(() => { const window = laptop.window(task); return window && window.run !== worker.run && window; }, 40000, () => said.runner);
  laptop.idle();
  await eventually(() => laptop.received(again.pane).includes("Are you there"), 20000);
  await eventually(() => kept().some((entry) => entry.kind === "turn" && entry.run === worker.run && entry.phase === "end" && entry.outcome === "interrupted"), 20000, () => JSON.stringify(kept().slice(-6)));
  assert.ok(once(kept(), (entry) => entry.text === "Are you there"));
});

test("its key taken back, it is let go and says so; its thread's page says it is not connected", async () => {
  assert.match(studio.command("hub", "clients").stdout, /Laptop {2}runs agents for/);
  assert.equal(studio.command("hub", "unlink", "Laptop").status, 0);
  await eventually(() => said.runner.includes("no longer takes this runner's key"), 30000, () => said.runner);
  const page = await post({ op: "page", record: task });
  assert.equal(page.page.runner.name, "Laptop");
  assert.equal(page.page.runner.connected, false);
});
