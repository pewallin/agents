// A hub end to end (docs/hub.md) against a private tmux server: one computer has the project and
// runs its agents, a client elsewhere reads the pages and writes in the threads over a network that
// comes and goes, with a key made and taken back by hand.
//
//   npx tsc && node --test tests/hub.test.mjs
//
// As in record.test.mjs nothing here reaches the user's tmux server or ~/.agents: HOME and
// TMUX_TMPDIR are temporary, the agents are stand-ins that echo what they are given.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { agentsCLIUnderTest, skillFolder } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aach-"));
const home = path.join(root, "home");
const tmuxDir = path.join(root, "tmux");
const socket = path.join(tmuxDir, `tmux-${process.getuid()}`, "default");
const runtimeFile = path.join(root, "runtime.json");
const fakeAgents = path.join(root, "agents");
const folder = path.join(root, "work", "shop");
const fakeKiro = path.join(root, "kiro", "kiro-cli");
const cli = agentsCLIUnderTest();

const env = { ...process.env, AGENTS_APP_TAKEN_MS: "3600000", AGENTS_APP_SKILL_DIR: skillFolder(), HOME: home, TMUX_TMPDIR: tmuxDir, AGENTS_APP_AGENTS_BIN: fakeAgents, AGENTS_PRODUCT_DIRNAME: "agents-hub-test" };
for (const name of ["TMUX", "TMUX_PANE", "AGENTS_APP_TMUX_PANE_ID", "AGENTS_USER_ACT", "AGENTS_USER_ACT_SOCKET"]) delete env[name];

function tmux(...args) {
  const result = spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8", env });
  assert.equal(result.status, 0, `tmux ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function run(pane, ...args) {
  const result = spawnSync(cli, [...args, "--json"], { encoding: "utf8", env: { ...env, ...(pane ? { AGENTS_APP_TMUX_PANE_ID: pane } : {}) }, cwd: folder });
  const last = result.stdout.trim().split("\n").pop() || "{}";
  return { status: result.status, stderr: result.stderr, ...JSON.parse(last) };
}

const hubCommand = (...args) => spawnSync(cli, ["hub", ...args], { encoding: "utf8", env, cwd: folder });

function setRuntime(entries) {
  fs.writeFileSync(runtimeFile, JSON.stringify(entries.map((entry) => ({ stateSource: "primary", ...entry }))));
}

async function eventually(check, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail("timed out");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function readLines(file) {
  try { return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
}

/** What reached the agent: its screen, and each message file a typed line on it names. */
function received(pane) {
  const text = tmux("capture-pane", "-p", "-J", "-t", pane, "-S", "-200");
  const files = [...new Set([...text.matchAll(/<agents-event [^>]*>.*? · read (\S+\.md)/g)].map((match) => match[1]))];
  return [text, ...files.map((file) => fs.readFileSync(file, "utf8"))].join("\n");
}

function homeWindows(name) {
  const listing = spawnSync("tmux", ["-S", socket, "list-windows", "-t", `=_agents_${name} · agents`, "-F", "#{@agents_task}\t#{pane_id}"], { encoding: "utf8", env });
  if (listing.status !== 0) return [];
  return listing.stdout.trimEnd().split("\n").filter(Boolean).map((line) => { const [task, pane] = line.split("\t"); return { task, pane }; });
}

let program;
let task;
let worker;
let hub;
let hubURL;
let link;
let key;

/** The network between the client and the hub: it can be cut and mended. */
const wire = { sockets: new Set(), cut: false, server: undefined, url: "" };
function cutWire() { wire.cut = true; for (const each of wire.sockets) each.destroy(); }
function mendWire() { wire.cut = false; }

before(async () => {
  for (const dir of [home, folder, path.dirname(fakeKiro)]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fakeAgents, [
    "#!/bin/sh",
    `[ "$1" = acp-agents ] && { echo '{"agents":[]}'; exit 0; }`,
    `[ "$1" = session-file ] && exec ${JSON.stringify(cli)} "$@"`,
    '[ "$1" = runtime ] || exit 1',
    `cat ${JSON.stringify(runtimeFile)}`,
    "",
  ].join("\n"), { mode: 0o755 });
  const source = path.join(root, "kiro", "kiro.c");
  fs.writeFileSync(source, "#include <unistd.h>\nint main(void){char b[4096];ssize_t n;while((n=read(0,b,sizeof b))>0)write(1,b,n);return 0;}\n");
  const compiled = spawnSync("cc", ["-o", fakeKiro, source], { encoding: "utf8" });
  assert.equal(compiled.status, 0, compiled.stderr);
  setRuntime([]);
  tmux("new-session", "-d", "-s", "work", "-n", "main", "-x", "200", "-y", "50", "-c", folder, "cat");
  const made = run(undefined, "project", "new", "--name", "Shop", "--folder", folder, "--goal", "Build a checkout", "--agent", fakeKiro);
  assert.equal(made.ok, true, JSON.stringify(made));
  program = made.result.program;
  // Another project of this computer, which the hub is not told to serve.
  const other = run(undefined, "project", "new", "--name", "Diary", "--folder", path.join(root, "work"), "--goal", "Private notes", "--agent", fakeKiro);
  assert.equal(other.ok, true, JSON.stringify(other));
  const coordinator = await eventually(() => homeWindows("Shop").find((window) => window.task === "coordinator"));
  const spawned = run(coordinator.pane, "spawn", "--title", "Build the checkout", "Build a checkout in server.py.");
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  task = spawned.result.task;
  worker = await eventually(() => homeWindows("Shop").find((window) => window.task === task));
  setRuntime([{ session: coordinator.pane, status: "idle" }, { session: worker.pane, status: "idle" }]);
  await eventually(() => received(worker.pane).includes("ROLE: worker"));
});

after(() => {
  hub?.kill();
  wire.server?.close();
  for (const each of wire.sockets) each.destroy();
  const projects = program ? path.dirname(program) : undefined;
  for (const name of projects && fs.existsSync(projects) ? fs.readdirSync(projects) : []) {
    const file = path.join(projects, name, ".run", "supervisor.pid");
    const pid = Number(fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : NaN);
    if (pid > 0) { try { process.kill(pid); } catch { /* gone */ } }
  }
  if (process.env.KEEP) return;
  spawnSync("tmux", ["-S", socket, "kill-server"], { env });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const request = (at, body, given = key) => fetch(`${wire.url}${at}`, { method: "POST", headers: { Authorization: `Bearer ${given}`, "Content-Type": "application/json", Connection: "close" }, body: JSON.stringify(body) });
const conversation = () => readLines(path.join(program, "tasks", task, "conversation.jsonl"));

/** Follows an address of the hub's as a page does: the lines it got, until the connection ends. */
async function follow(at) {
  const controller = new AbortController();
  const response = await fetch(`${wire.url}${at}`, { headers: { Authorization: `Bearer ${key}` }, signal: controller.signal });
  assert.equal(response.status, 200);
  const lines = [];
  let rest = "";
  const state = { over: false };
  void (async () => {
    try {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        const events = (rest + chunk).split("\n\n");
        rest = events.pop();
        for (const event of events) if (event.startsWith("data: ")) lines.push(JSON.parse(event.slice(6)));
      }
    } catch { /* cut */ }
    state.over = true;
  })();
  return { lines, state, leave: () => controller.abort(), until: (found, ms = 10000) => eventually(() => lines.find(found), ms) };
}

test("nothing listens until the user starts a hub, and it serves only the projects named, on this computer alone", async () => {
  const refused = hubCommand("serve");
  assert.equal(refused.status, 64);
  assert.match(refused.stderr, /Shop/);
  assert.equal(hubCommand("serve", "--project", "Shop", "--listen", "0.0.0.0").status, 64);
  assert.equal(fs.existsSync(path.join(home, ".local", "share", "agents-hub-test", "hub")), false);

  hub = spawn(cli, ["hub", "serve", "--project", "Shop", "--port", "0"], { env, cwd: folder });
  let said = "";
  hub.stdout.on("data", (chunk) => { said += chunk; });
  hub.stderr.on("data", (chunk) => { said += chunk; });
  hubURL = await eventually(() => said.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]);
  wire.server = net.createServer((client) => {
    if (wire.cut) { client.destroy(); return; }
    const upstream = net.connect(Number(new URL(hubURL).port), "127.0.0.1");
    for (const [one, two] of [[client, upstream], [upstream, client]]) {
      wire.sockets.add(one);
      one.on("error", () => {});
      one.on("close", () => { wire.sockets.delete(one); two.destroy(); });
      one.pipe(two);
    }
  });
  await new Promise((resolve) => wire.server.listen(0, "127.0.0.1", resolve));
  wire.url = `http://127.0.0.1:${wire.server.address().port}`;

  assert.equal((await fetch(`${wire.url}/api/record/events`)).status, 401);
  assert.equal((await fetch(`${wire.url}/p/shop/api/record/events`)).status, 401);

  const linked = hubCommand("link", "--name", "Phone");
  assert.equal(linked.status, 0, linked.stderr);
  link = new URL(linked.stdout.match(/http\S+/)[0]);
  assert.equal(link.origin, hubURL);
  const invitation = new URLSearchParams(link.hash.slice(1)).get("pair");
  const pair = () => fetch(`${wire.url}/api/pair`, { method: "POST", headers: { Connection: "close" }, body: JSON.stringify({ invitation }) });
  assert.equal((await request("/api/record", { op: "projects" }, invitation)).status, 401);
  assert.match(hubCommand("clients").stdout, /Phone {2}has a link not opened yet/);
  const letIn = JSON.parse(hubCommand("clients", "--json").stdout).result;
  assert.deepEqual([letIn.clients, letIn.invited.map((each) => Object.keys(each))], [[], [["id", "name", "until"]]]);
  key = (await (await pair()).json()).key;
  assert.equal((await pair()).status, 403);
  const { projects } = await (await request("/api/record", { op: "projects" })).json();
  assert.deepEqual(projects.map((project) => [project.program, project.name]), [[path.basename(program), "Shop"]]);
  assert.equal((await request("/p/diary/api/record", { op: "threads" })).status, 404);
});

test("a project's agent makes no link, and a client reads no other project's files", async () => {
  const said = path.join(root, "link.txt");
  const pane = tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "work", "-c", folder, "sh");
  tmux("set-option", "-p", "-t", pane, "@agents_task", "another");
  tmux("send-keys", "-t", pane, `HOME=${home} TMUX_TMPDIR=${tmuxDir} AGENTS_PRODUCT_DIRNAME=agents-hub-test ${cli} hub link --name Agent > ${said} 2>&1; echo over >> ${said}`, "Enter");
  const text = await eventually(() => { const now = fs.existsSync(said) ? fs.readFileSync(said, "utf8") : ""; return now.includes("over") && now; });
  assert.match(text, /agent makes no links/);
  assert.doesNotMatch(hubCommand("clients").stdout, /Agent/);
  tmux("kill-pane", "-t", pane);

  const at = `/p/${path.basename(program)}`;
  const read = async (file) => (await fetch(`${wire.url}${at}/api/text?path=${encodeURIComponent(file)}`, { headers: { Authorization: `Bearer ${key}`, Connection: "close" } })).status;
  assert.equal(await read(path.join(program, "program.json")), 200);
  assert.equal(await read(path.join(path.dirname(program), "diary", "program.json")), 404);
  assert.equal(await read(path.join(home, ".local", "share", "agents-hub-test", "hub", "clients.json")), 404);
});

test("a client reads a thread's page and answers its question, and the words reach the agent", async () => {
  const at = `/p/${path.basename(program)}`;
  assert.equal(run(worker.pane, "post", "The checkout is in place.").ok, true);
  assert.equal(run(worker.pane, "ask", "--user", "Which currency?").ok, true);
  const page = await follow(`${at}/api/record/events?record=${task}`);
  await page.until((line) => line.type === "ready");
  const card = page.lines.find((line) => line.type === "entry" && line.entry.kind === "card").entry;
  assert.equal(card.text, "Which currency?");
  await eventually(async () => (await (await request("/api/record", { op: "projects" })).json()).projects[0].state === "needs-you");

  const send = { op: "action", action: "send", record: task, text: "Start with SEK.", cid: "c-1" };
  const reply = await (await request(`${at}/api/record`, send)).json();
  assert.equal(reply.ok, true, JSON.stringify(reply));
  await page.until((line) => line.type === "entry" && line.entry.kind === "answer");
  // Sent again, as a page does that never heard how it went: still one answer, and no message.
  assert.equal((await (await request(`${at}/api/record`, send)).json()).ok, true);
  assert.equal(conversation().filter((entry) => entry.text === "Start with SEK.").length, 1);
  await eventually(() => received(worker.pane).includes("Start with SEK."));
  page.leave();
});

test("a client refuses what an agent asks leave to do, and allows nothing; a terminal of the computer does", async () => {
  const act = async (body) => (await request(`/p/${path.basename(program)}/api/record`, { op: "action", ...body })).json();
  const run = tmux("show-options", "-p", "-v", "-t", worker.pane, "@agents_run");
  const record = path.join(program, "tasks", task, "conversation.jsonl");
  const ask = (card) => fs.appendFileSync(record, `${JSON.stringify({ id: `c-${Date.now().toString(36)}-${card}`, at: new Date().toISOString(), kind: "card", card, ask: "permission", run, text: "May Kiro run this?", options: ["Allow once", "Reject"], kinds: ["allow_once", "reject_once"], tool: { title: "npm publish", kind: "execute", rawInput: { command: "npm publish" } } })}\n`);
  const answers = (card) => readLines(record).filter((entry) => entry.kind === "answer" && entry.card === card).map((entry) => entry.choice);
  ask("leave-1");
  const yes = await act({ action: "send", record: task, text: "Allow once", card: "leave-1" });
  assert.equal(yes.error?.code, "approveThere", JSON.stringify(yes));
  assert.deepEqual(answers("leave-1"), []);
  const no = await act({ action: "send", record: task, text: "Reject", card: "leave-1" });
  assert.equal(no.ok, true, JSON.stringify(no));
  assert.deepEqual(answers("leave-1"), ["Reject"]);
  // Nor has it the agent ask less.
  const loose = await act({ action: "settings", record: "coordinator", target: "coordinator", approvals: "all" });
  assert.match(loose.error?.message ?? "", /more without asking/);

  ask("leave-2");
  const piped = spawnSync(cli, ["approve"], { encoding: "utf8", env, cwd: folder });
  assert.match(piped.stderr, /asks you at a terminal/);
  tmux("new-window", "-d", "-t", "work:", "-n", "yes", "-c", folder, `${JSON.stringify(cli)} approve; sleep 60`);
  const screen = () => tmux("capture-pane", "-p", "-t", "work:yes");
  await eventually(() => /npm publish[^]*Reject[^]*leave it waiting:/.test(screen()), 20000);
  // Which number the no has: a computer that asks for no password offers no yes.
  tmux("send-keys", "-t", "work:yes", /(\d) {2}Reject/.exec(screen())[1], "Enter");
  await eventually(() => /Reject: told its agent/.test(screen()), 10000);
  assert.deepEqual(answers("leave-2"), ["Reject"]);
  tmux("kill-window", "-t", "work:yes");
});

test("a connection that goes comes back to where it was: what came meanwhile once, and no message twice", async () => {
  const at = `/p/${path.basename(program)}`;
  const first = await follow(`${at}/api/record/events?record=${task}`);
  await first.until((line) => line.type === "ready");
  const had = first.lines.filter((line) => line.type === "entry").map((line) => line.entry.id);
  cutWire();
  await eventually(() => first.state.over);
  assert.equal(run(worker.pane, "post", "Written while the phone was away.").ok, true);
  await assert.rejects(request(`${at}/api/record`, { op: "threads" }));
  mendWire();
  const again = await follow(`${at}/api/record/events?record=${task}&after=${had.at(-1)}`);
  await again.until((line) => line.type === "ready");
  assert.equal(again.lines[0].resumed, true);
  const came = again.lines.filter((line) => line.type === "entry").map((line) => line.entry);
  assert.equal(came.some((entry) => had.includes(entry.id)), false);
  assert.equal(came.filter((entry) => entry.text === "Written while the phone was away.").length, 1);

  // The answer to a send was lost on the way: the page sends it again under the same id.
  const send = { op: "action", action: "send", record: task, text: "And show the total.", cid: "c-2" };
  const once = await (await request(`${at}/api/record`, send)).json();
  assert.equal(once.ok, true, JSON.stringify(once));
  await again.until((line) => line.type === "entry" && line.entry.text === "And show the total.");
  assert.equal((await (await request(`${at}/api/record`, send)).json()).ok, true);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(conversation().filter((entry) => entry.text === "And show the total.").length, 1);
  assert.equal(again.lines.filter((line) => line.type === "entry" && line.entry.text === "And show the total.").length, 1);
  again.leave();
});

test("a hub that stops and starts again takes its clients on from where they were; the work goes on without it", async () => {
  const at = `/p/${path.basename(program)}`;
  const last = conversation().at(-1).id;
  const port = new URL(hubURL).port;
  hub.kill();
  await new Promise((resolve) => hub.on("close", resolve));
  assert.equal(run(worker.pane, "post", "Posted with no hub.").ok, true);
  hub = spawn(cli, ["hub", "serve", "--project", "Shop", "--port", port], { env, cwd: folder, stdio: "ignore" });
  await eventually(async () => { try { return (await fetch(hubURL, { redirect: "manual" })).status === 302; } catch { return false; } });
  const page = await follow(`${at}/api/record/events?record=${task}&after=${last}`);
  await page.until((line) => line.type === "ready");
  assert.equal(page.lines[0].resumed, true);
  assert.deepEqual(page.lines.filter((line) => line.type === "entry" && line.entry.kind === "post").map((line) => line.entry.text), ["Posted with no hub."]);
  page.leave();
});

test("a key taken back lets nobody in", async () => {
  assert.match(hubCommand("clients").stdout, /Phone/);
  assert.doesNotMatch(hubCommand("clients", "--json").stdout, /hash/);
  assert.equal(JSON.parse(hubCommand("clients", "--json").stdout).result.clients[0].name, "Phone");
  assert.deepEqual(JSON.parse(hubCommand("unlink", "Phone", "--json").stdout), { ok: true, result: {} });
  assert.equal((await request("/api/record", { op: "projects" })).status, 401);
  assert.doesNotMatch(hubCommand("clients").stdout, /Phone/);
});
