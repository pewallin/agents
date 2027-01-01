// Projects and their threads end to end against a private tmux server: an agent
// makes a project, its coordinator starts in the project's agents' home, starts a thread there,
// and the thread's posts, reports and questions land in the records the app draws its pages from.
//
//   npx tsc && node --test tests/record.test.mjs
//
// The server lives under its own TMUX_TMPDIR with TMUX unset, and HOME points at a temporary
// directory, so nothing here reaches the user's tmux server or ~/.agents. Agents are `cat`
// processes; a fake `agents runtime` reports their state from a JSON file the test writes.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { agentsCLIUnderTest, skillFolder } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aacr-"));
const home = path.join(root, "home");
const tmuxDir = path.join(root, "tmux");
const socket = path.join(tmuxDir, `tmux-${process.getuid()}`, "default");
const runtimeFile = path.join(root, "runtime.json");
const fakeAgents = path.join(root, "agents");
const folder = path.join(root, "work", "shop");
// Kiro as far as the process table goes: an executable named kiro-cli that echoes its input.
const fakeKiro = path.join(root, "kiro", "kiro-cli");
const cli = agentsCLIUnderTest();
const skillDir = skillFolder();

const env = { ...process.env, AGENTS_APP_TAKEN_MS: "3600000", AGENTS_APP_SKILL_DIR: skillDir, HOME: home, TMUX_TMPDIR: tmuxDir, AGENTS_APP_AGENTS_BIN: fakeAgents, AGENTS_PRODUCT_DIRNAME: "agents-record-test" };
delete env.TMUX;
delete env.TMUX_PANE;
delete env.AGENTS_APP_TMUX_PANE_ID;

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

function setRuntime(entries) {
  fs.writeFileSync(runtimeFile, JSON.stringify(entries.map(entry => ({ stateSource: "primary", ...entry }))));
}

async function eventually(check, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail("timed out");
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

function readLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

// What reached the agent: its screen, and each message file a typed line on it names.
function received(pane) {
  const text = tmux("capture-pane", "-p", "-J", "-t", pane, "-S", "-200");
  const files = [...new Set([...text.matchAll(/<agents-event [^>]*>.*? · read (\S+\.md)/g)].map(match => match[1]))];
  return [text, ...files.map(file => fs.readFileSync(file, "utf8"))].join("\n");
}

// The home's windows: their task (or "coordinator"), pane and run.
function homeWindows(name) {
  const listing = spawnSync("tmux", ["-S", socket, "list-windows", "-t", `=_agents_${name} · agents`, "-F", "#{@agents_task}\t#{pane_id}\t#{@agents_run}\t#{pane_dead}"], { encoding: "utf8", env });
  if (listing.status !== 0) return [];
  return listing.stdout.trimEnd().split("\n").filter(Boolean).map(line => {
    const [task, pane, run, dead] = line.split("\t");
    return { task, pane, run, dead: dead === "1" };
  });
}

let program;

before(() => {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fakeAgents, [
    "#!/bin/sh",
    `[ "$1" = acp-agents ] && { echo '{"agents":[]}'; exit 0; }`,
    `[ "$1" = session-file ] && exec ${JSON.stringify(cli)} "$@"`,
    '[ "$1" = runtime ] || exit 1',
    `cat ${JSON.stringify(runtimeFile)}`,
    "",
  ].join("\n"), { mode: 0o755 });
  fs.mkdirSync(path.dirname(fakeKiro), { recursive: true });
  const source = path.join(root, "kiro", "kiro.c");
  fs.writeFileSync(source, "#include <unistd.h>\nint main(void){char b[4096];ssize_t n;while((n=read(0,b,sizeof b))>0)write(1,b,n);return 0;}\n");
  const compiled = spawnSync("cc", ["-o", fakeKiro, source], { encoding: "utf8" });
  assert.equal(compiled.status, 0, compiled.stderr);
  setRuntime([]);
  // The user's own session: nothing of a project ever shows in it by itself.
  tmux("new-session", "-d", "-s", "work", "-n", "main", "-x", "200", "-y", "50", "-c", folder, "cat");
});

after(() => {
  // The supervisors this run started, by their pid files.
  for (const file of [program && path.join(program, ".run", "supervisor.pid")].filter(Boolean)) {
    const pid = Number(fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : NaN);
    if (pid > 0) { try { process.kill(pid); } catch { /* gone */ } }
  }
  if (process.env.KEEP) return;
  spawnSync("tmux", ["-S", socket, "kill-server"], { env });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("an agent makes a project: its coordinator starts in the agents' home on the goal, marked as the agent's words", async () => {
  const made = run(undefined, "project", "new", "--name", "Shop", "--folder", folder, "--goal", "Bygg en kassa", "--agent", fakeKiro);
  assert.equal(made.ok, true, JSON.stringify(made));
  program = made.result.program;
  assert.equal(JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8")).agent, fakeKiro);
  const conversation = readLines(path.join(program, "conversation.jsonl"));
  // The project's start message, then the goal under it.
  assert.equal(conversation[0].kind, "post");
  assert.match(conversation[0].text, /^Tell me what you want done/);
  assert.deepEqual(conversation.slice(1).map(entry => [entry.kind, entry.from, entry.who, entry.text]), [["message", "agent", fakeKiro, "Bygg en kassa"]]);
  const coordinator = await eventually(() => homeWindows("Shop").find(window => window.task === "coordinator"));
  // Nothing of it is in the user's session; the home is hidden.
  assert.equal(tmux("list-windows", "-t", "=work", "-F", "#{window_name}"), "main");
  assert.equal(tmux("show-options", "-v", "-t", "_agents_Shop · agents", "@agents_hidden"), "1");
  setRuntime([{ session: coordinator.pane, status: "idle" }]);
  await eventually(() => received(coordinator.pane).includes("not the user's own words") && received(coordinator.pane).includes("Bygg en kassa"));
  assert.match(readLines(path.join(program, "runs.jsonl")).at(-1).why, /kiro-cli made the project/);
});

test("the coordinator starts a thread in the home, whose post and question land in its record, and whose report wakes the coordinator", async () => {
  const coordinator = homeWindows("Shop").find(window => window.task === "coordinator");
  const spawned = run(coordinator.pane, "spawn", "--title", "Bygg kassan", "Bygg en kassa i server.py.");
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  assert.equal(spawned.result.placement, "home");
  const task = spawned.result.task;
  // The project chat shows the thread started from the coordinator's record, whatever its turn posts.
  assert.deepEqual(readLines(path.join(program, "conversation.jsonl")).filter(entry => entry.kind === "started").map(entry => [entry.task, entry.title]), [[task, "Bygg kassan"]]);
  const worker = await eventually(() => homeWindows("Shop").find(window => window.task === task));
  setRuntime([{ session: coordinator.pane, status: "idle" }, { session: worker.pane, status: "idle" }]);
  await eventually(() => received(worker.pane).includes("ROLE: worker"));
  const dir = path.join(program, "tasks", task);

  assert.equal(run(worker.pane, "post", "Jag börjar med kassan.").ok, true);
  assert.equal(run(worker.pane, "ask", "--user", "Vilken valuta?").ok, true);
  const listed = JSON.parse(spawnSync(cli, ["threads", "--program", program], { encoding: "utf8", env }).stdout);
  const thread = listed.threads.find(entry => entry.task === task);
  assert.equal(thread?.state, "needs-you", JSON.stringify(listed));
  assert.deepEqual(readLines(path.join(dir, "conversation.jsonl")).map(entry => entry.kind).filter(kind => kind === "post" || kind === "card"), ["post", "card"]);

  assert.equal(run(worker.pane, "report", "Kassan är klar.", "--done").ok, true);
  await eventually(() => received(coordinator.pane).includes(task));
});

// The user's message from a thread's page, as the app sends it (RecordPages → `agents project
// request`, the record contract's action with its act): the act is verified over the socket the app
// forwards (AGENTS_USER_ACT_SOCKET), which here answers yes once.
let sends = 0;
const sendAsUser = (task, text, card) => actAsUser(task, { action: "send", text, ...(card ? { card } : {}) });
async function actAsUser(task, fields) {
  const socketPath = path.join(root, `act-${sends += 1}.sock`);
  const server = net.createServer((connection) => connection.on("data", () => connection.end(`${JSON.stringify({ verified: true })}\n`)));
  await new Promise(resolve => server.listen(socketPath, resolve));
  try {
    const child = spawn(cli, ["project", "request", "--program", program], { env: { ...env, AGENTS_USER_ACT_SOCKET: socketPath }, cwd: folder });
    let stdout = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stdin.end(`${JSON.stringify({ op: "action", ...(task ? { record: task } : {}), ...fields, act: "act-1" })}\n`);
    const status = await new Promise(resolve => child.on("close", resolve));
    assert.equal(status, 0, stdout);
    return JSON.parse(stdout.trim().split("\n").pop());
  } finally {
    server.close();
  }
}

test("a question with answers: the thread's and the coordinator's, pressed by the user, and one taken back", async () => {
  const coordinator = homeWindows("Shop").find(window => window.task === "coordinator");
  const worker = homeWindows("Shop").find(window => window.task && window.task !== "coordinator");
  const thread = path.join(program, "tasks", worker.task);
  const cards = dir => readLines(path.join(dir, "conversation.jsonl")).filter(entry => entry.kind === "card");
  const answers = (dir, card) => readLines(path.join(dir, "conversation.jsonl")).filter(entry => entry.kind === "answer" && entry.card === card);

  const wrong = run(worker.pane, "ask", "--user", "Vilken valuta?", "--choice", "SEK");
  assert.equal(wrong.ok, false);
  assert.match(wrong.error.message, /2 to 4/);
  assert.equal(run(worker.pane, "ask", "Vilken valuta?", "--choice", "SEK", "--choice", "EUR").ok, false, "answers go with a question for the user");

  const asked = run(worker.pane, "ask", "--user", "Vilken valuta?", "--choice", "SEK: Som i butiken", "--choice", "EUR", "--recommend", "1", "--background", "Kassan har **ingen** ännu.");
  assert.equal(asked.ok, true, JSON.stringify(asked));
  const card = cards(thread).at(-1);
  assert.deepEqual(card.questions, [{ text: "Vilken valuta?", choices: [{ label: "SEK", detail: "Som i butiken" }, { label: "EUR" }], recommended: 0 }]);
  assert.deepEqual([card.text, card.background], ["Vilken valuta?", "Kassan har **ingen** ännu."]);

  await sendAsUser(worker.task, "SEK", card.card);
  assert.deepEqual(answers(thread, card.card).map(({ text, pressed }) => [text, pressed]), [["SEK", true]]);
  await eventually(() => received(worker.pane).includes('answering your question "Vilken valuta?"'));
  // A second press, from a page that had not heard of the first: refused, and said to no agent.
  await assert.rejects(sendAsUser(worker.task, "EUR", card.card), /cardClosed/);
  assert.equal(answers(thread, card.card).length, 1);

  // The coordinator asks in the project's own record, several at once; a newer one takes its place.
  const own = run(coordinator.pane, "ask", "--user", "Ska jag dela upp det?");
  assert.equal(own.ok, true, JSON.stringify(own));
  const several = run(coordinator.pane, "ask", "--user", "--questions", JSON.stringify([
    { question: "Vilken färg?", choices: [{ label: "Blå" }, { label: "Grön" }], recommended: 2 },
    { question: "Var?", choices: ["Mac", "iPhone"], multi: true },
  ]));
  assert.equal(several.ok, true, JSON.stringify(several));
  assert.equal(answers(program, own.result.questionId)[0].closed, "Replaced by a newer question");
  assert.equal(cards(program).at(-1).text, "Vilken färg? (+1)");
  await sendAsUser(undefined, "1. Grön\n2. Mac; iPhone", several.result.questionId);
  await eventually(() => received(coordinator.pane).includes("2. Mac; iPhone"));

  const last = run(worker.pane, "ask", "--user", "Släppa nu?", "--choice", "Ja", "--choice", "Nej", "--final");
  assert.equal(cards(thread).at(-1).final, true);
  assert.equal(run(worker.pane, "ask", "--withdraw", "Den löste sig").ok, true);
  assert.equal(answers(thread, last.result.questionId)[0].closed, "Withdrawn: Den löste sig");
  const again = run(worker.pane, "ask", "--withdraw", "Den löste sig");
  assert.equal(again.error?.code, "noQuestion");
  const listed = JSON.parse(spawnSync(cli, ["threads", "--program", program], { encoding: "utf8", env }).stdout);
  assert.notEqual(listed.threads.find(entry => entry.task === worker.task)?.state, "needs-you");
});

test("the user's reaction to a post: 👍 on what it asked reaches its agent, a remark waits for its next line", async () => {
  const worker = homeWindows("Shop").find(window => window.task && window.task !== "coordinator");
  const conversation = () => readLines(path.join(program, "tasks", worker.task, "conversation.jsonl"));
  setRuntime([{ session: worker.pane, status: "idle" }]);
  const posted = text => { assert.equal(run(worker.pane, "post", text).ok, true); return conversation().findLast(entry => entry.kind === "post").id; };
  const remark = await actAsUser(worker.task, { action: "react", post: posted("Kassan visar kronor."), emoji: "❤️" });
  assert.equal(remark.result.told, "next", JSON.stringify(remark));
  const post = posted("Ska kassan visa ören också?");
  const answered = await actAsUser(worker.task, { action: "react", post, emoji: "👍" });
  assert.equal(answered.result.told, "soon", JSON.stringify(answered));
  assert.deepEqual(conversation().filter(entry => entry.kind === "reaction").map(entry => entry.emoji), ["❤️", "👍"]);
  await eventually(() => received(worker.pane).includes('👍 on "Ska kassan visa ören också?"'), 20000);
  await assert.rejects(actAsUser(worker.task, { action: "react", post, emoji: "ja" }), /one emoji/);
});

test("a thread's done in a turn the user's message began wakes the coordinator at once: it is the handover", async () => {
  const coordinator = homeWindows("Shop").find(window => window.task === "coordinator");
  const thread = homeWindows("Shop").find(window => window.task && window.task !== "coordinator");
  setRuntime([{ session: coordinator.pane, status: "idle" }, { session: thread.pane, status: "idle" }]);
  const sent = await sendAsUser(thread.task, "Byt valutan till SEK.");
  assert.equal(sent.ok, true, JSON.stringify(sent));
  await eventually(() => received(thread.pane).includes("Byt valutan till SEK."));
  // Its delivery is noted (the user's words went in), which reopens the thread's done.
  const uuid = tmux("show-options", "-p", "-v", "-t", thread.pane, "@agents_uuid");
  await eventually(() => { try { return JSON.parse(fs.readFileSync(path.join(program, ".run", "delivery", `${uuid}.json`), "utf8")).byUser === true; } catch { return false; } });
  // The thread had reported done before: this done follows the user's own words to it.
  const reported = run(thread.pane, "report", "Valutan är SEK; kvar för koordinatorn: priserna i katalogen.", "--done");
  assert.equal(reported.ok, true, JSON.stringify(reported));
  // A wake for the coordinator, not a note that waits minutes for its time.
  const queue = path.join(program, ".queue");
  const waiting = () => fs.readdirSync(queue).flatMap(uuid => { try { return fs.readdirSync(path.join(queue, uuid)).map(name => [name, fs.readFileSync(path.join(queue, uuid, name), "utf8")]); } catch { return []; } });
  assert.equal(waiting().some(([name, body]) => name.endsWith(".info") && body.includes("priserna i katalogen")), false);
  await eventually(() => received(coordinator.pane).includes("priserna i katalogen"), 20000);
});

test("a done while the user's words still wait for the thread says so, and the coordinator hears when it stands", async () => {
  const coordinator = homeWindows("Shop").find(window => window.task === "coordinator");
  const thread = homeWindows("Shop").find(window => window.task && window.task !== "coordinator");
  setRuntime([{ session: coordinator.pane, status: "idle" }, { session: thread.pane, status: "working" }]);
  const sent = await sendAsUser(thread.task, "Priserna är hela ören.");
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(run(thread.pane, "report", "Kassan tar kort.", "--done").ok, true);
  await eventually(() => received(coordinator.pane).includes('Not finished yet: the user\'s "Priserna är hela ören."'), 20000);
  assert.equal(received(thread.pane).includes("Priserna är hela ören."), false);
  // Its turn ends, the words go in, and it ends that turn without a report.
  const idle = [{ session: coordinator.pane, status: "idle" }, { session: thread.pane, status: "idle" }];
  setRuntime(idle);
  await eventually(() => received(thread.pane).includes("Priserna är hela ören."), 20000);
  // A reminder to post may follow, and is a turn of its own: the coordinator hears once none waits.
  const heard = () => received(coordinator.pane).split("it took the words that still waited for it").length - 1;
  for (let turn = 0; turn < 3 && !heard(); turn += 1) {
    setRuntime([idle[0], { session: thread.pane, status: "working" }]);
    await new Promise(resolve => setTimeout(resolve, 4500));
    if (turn === 0) assert.equal(run(thread.pane, "post", "Priserna är i ören nu.").ok, true);
    setRuntime(idle);
    await eventually(heard, 12000).catch(() => {});
  }
  assert.equal(heard(), 1);
});

test("a coordinator's respawn rests the thread's subagent and starts another in the home, replaced", async () => {
  const coordinator = homeWindows("Shop").find(window => window.task === "coordinator");
  const task = homeWindows("Shop").find(window => window.task && window.task !== "coordinator").task;
  const before = homeWindows("Shop").find(window => window.task === task).run;
  const respawned = run(coordinator.pane, "respawn", task, "--replace", "--why", "contextUsed 85%");
  assert.equal(respawned.ok, true, JSON.stringify(respawned));
  const after = await eventually(() => homeWindows("Shop").find(window => window.task === task && window.run !== before));
  const runs = readLines(path.join(program, "tasks", task, "runs.jsonl"));
  const last = new Map(runs.map(entry => [entry.id, entry]));
  assert.equal(last.get(before).endedAt !== undefined, true);
  assert.equal(last.get(after.run).start, "replaced");
  // A respawn starts no new thread: no second row in the project chat.
  assert.equal(readLines(path.join(program, "conversation.jsonl")).filter(entry => entry.kind === "started").length, 1);
});

test("a project gets another folder: its next agent starts there, and never one in a record", () => {
  const file = path.join(program, "program.json");
  const before = JSON.parse(fs.readFileSync(file, "utf8"));
  const set = (...args) => run(undefined, "project", "set", "--program", program, ...args);
  const refused = (code, ...args) => {
    assert.equal(set(...args).error?.code, code, args.join(" "));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), before);
  };
  refused("folderMissing", "--folder", path.join(root, "nowhere"));
  refused("folderMissing", "--folder", file);
  refused("folderInRecord", "--folder", program);
  refused("folderInRecord", "--folder", path.join(program, "tasks"));
  refused("usage", "--folder", root, "--model", "opus");
  const moved = path.join(root, "work", "moved");
  fs.mkdirSync(moved);
  const result = set("--folder", moved).result;
  assert.equal(result.was, before.folder);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ...before, folder: moved });
  // Whoever runs is named: it stays where it started.
  assert.deepEqual([...result.running].sort(), homeWindows("Shop").filter((window) => window.run && !window.dead).map((window) => window.task).sort());
  const { task, run: earlier } = homeWindows("Shop").find((window) => window.task && window.task !== "coordinator");
  const respawned = run(homeWindows("Shop").find((window) => window.task === "coordinator").pane, "respawn", task, "--replace", "--why", "moved");
  assert.equal(respawned.ok, true, JSON.stringify(respawned));
  const next = homeWindows("Shop").find((window) => window.task === task && window.run !== earlier);
  assert.equal(tmux("display-message", "-p", "-t", next.pane, "#{pane_start_path}"), moved);
  assert.equal(set("--folder", before.folder).ok, true);
});

test("two messages at once to a thread that rests start one agent, which gets them both", async () => {
  const task = homeWindows("Shop").find(window => window.task && window.task !== "coordinator").task;
  tmux("kill-pane", "-t", homeWindows("Shop").find(window => window.task === task).pane);
  await eventually(() => !homeWindows("Shop").some(window => window.task === task));
  const sent = await Promise.all([sendAsUser(task, "Visa momsen."), sendAsUser(task, "Runda till hela kronor.")]);
  assert.deepEqual(sent.map(reply => reply.ok), [true, true], JSON.stringify(sent));
  const running = homeWindows("Shop").filter(window => window.task === task);
  assert.equal(running.length, 1, JSON.stringify(running));
  setRuntime([{ session: running[0].pane, status: "idle" }]);
  await eventually(() => received(running[0].pane).includes("Visa momsen.") && received(running[0].pane).includes("Runda till hela kronor."));
});

test("what an agent asked to be reminded of starts it again when it rests, a thread's and the coordinator's", async () => {
  const task = homeWindows("Shop").find(window => window.task && window.task !== "coordinator").task;
  for (const name of [task, "coordinator"]) {
    const pane = homeWindows("Shop").find(window => window.task === name).pane;
    // It has got and begun on all that waited, so nothing but the reminder starts another.
    const waits = (...folder) => { try { return fs.readdirSync(path.join(program, ...folder), { recursive: true }).some(file => /\.(txt|json|sending)$/.test(file) && !file.startsWith(".undelivered")); } catch { return false; } };
    const all = status => setRuntime(homeWindows("Shop").map(window => ({ session: window.pane, status })));
    all("idle");
    await eventually(() => !waits(".queue"), 60000);
    all("working");
    await eventually(() => !waits(".run", "sent"));
    const reminder = run(pane, "remind", `Titta till bygget (${name})`, "--in", "3s");
    assert.equal(reminder.ok, true, JSON.stringify(reminder));
    tmux("kill-pane", "-t", pane);
    await eventually(() => !homeWindows("Shop").some(window => window.pane === pane));
    const again = await eventually(() => homeWindows("Shop").find(window => window.task === name));
    all("idle");
    await eventually(() => received(again.pane).includes(`Titta till bygget (${name})`));
  }
});

test("a thread starts only from a project's coordinator in its home", () => {
  const ordinary = tmux("display-message", "-p", "-t", "work:main", "#{pane_id}");
  tmux("set-option", "-p", "-t", ordinary, "@agents_role", "coordinator");
  tmux("set-option", "-p", "-t", ordinary, "@agents_program", program);
  tmux("set-option", "-p", "-t", ordinary, "@agents_command_launch", fakeKiro);
  const refused = run(ordinary, "spawn", "--title", "Något", "Gör något.");
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "notInHome");
  // No agent becomes a coordinator in its pane: there is no such command.
  assert.notEqual(run(ordinary, "promote").status, 0);
});
