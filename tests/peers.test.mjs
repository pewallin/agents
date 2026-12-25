// Threads that ask each other, and projects that do (src/app-control/peers.ts), end to end against
// a private tmux server: two made-up projects whose agents are stand-ins that echo their input.
//
//   npx tsc && node --test tests/peers.test.mjs
//
// The server lives under its own TMUX_TMPDIR with TMUX unset, and HOME points at a temporary
// directory, so nothing here reaches the user's tmux server or ~/.agents.

import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { agentsCLIUnderTest, skillFolder } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aacp-"));
const home = path.join(root, "home");
const tmuxDir = path.join(root, "tmux");
const socket = path.join(tmuxDir, `tmux-${process.getuid()}`, "default");
const fakeAgents = path.join(root, "agents");
const folder = path.join(root, "work");
const fakeKiro = path.join(root, "kiro", "kiro-cli");
const cli = agentsCLIUnderTest();

const env = { ...process.env, AGENTS_APP_TAKEN_MS: "3600000", AGENTS_APP_SKILL_DIR: skillFolder(), HOME: home, TMUX_TMPDIR: tmuxDir, AGENTS_APP_AGENTS_BIN: fakeAgents, AGENTS_PRODUCT_DIRNAME: "agents-peers-test" };
for (const name of ["TMUX", "TMUX_PANE", "AGENTS_APP_TMUX_PANE_ID", "AGENTS_HOME", "AGENTS_SHARED_HOME"]) delete env[name];

function tmux(...args) {
  const result = spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8", env });
  assert.equal(result.status, 0, `tmux ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function run(pane, ...args) {
  return new Promise((resolve) => {
    execFile(cli, [...args, "--json"], { env: { ...env, ...(pane ? { AGENTS_APP_TMUX_PANE_ID: pane } : {}) }, cwd: folder }, (error, stdout) => {
      resolve({ status: error?.code ?? 0, ...JSON.parse(stdout.trim().split("\n").pop() || "{}") });
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(check, what, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out: ${what}`);
    await sleep(250);
  }
}

const readLines = (file) => { try { return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; } };
const dirOf = (program, task) => (task ? path.join(program, "tasks", task) : program);
const entries = (program, task, kind) => readLines(path.join(dirOf(program, task), "conversation.jsonl")).filter((entry) => !kind || entry.kind === kind);
const runs = (program, task) => new Set(readLines(path.join(dirOf(program, task), "runs.jsonl")).map((line) => line.id)).size;

function windowOf(program, task) {
  const listing = tmux("list-windows", "-a", "-F", "#{@agents_program}\t#{@agents_task}\t#{pane_id}\t#{pane_dead}");
  return listing.split("\n").map((line) => line.split("\t")).find(([of, named, , dead]) => of === program && named === (task ?? "coordinator") && dead !== "1")?.[2];
}

// What reached an agent: its screen, and each message file a typed line on it names.
function received(program, task) {
  const pane = windowOf(program, task);
  if (!pane) return "";
  const text = tmux("capture-pane", "-p", "-J", "-t", pane, "-S", "-200");
  const files = [...new Set([...text.matchAll(/<agents-event [^>]*>.*? · read (\S+\.md)/g)].map((match) => match[1]))];
  return [text, ...files.map((file) => fs.readFileSync(file, "utf8"))].join("\n");
}

// What the user does on a page, as the app sends it (record.test.mjs).
let sends = 0;
async function actAsUser(program, task, action) {
  const socketPath = path.join(root, `act-${sends += 1}.sock`);
  const server = net.createServer((connection) => connection.on("data", () => connection.end(`${JSON.stringify({ verified: true })}\n`)));
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const child = spawn(cli, ["project", "request", "--program", program], { env: { ...env, AGENTS_USER_ACT_SOCKET: socketPath }, cwd: folder });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stdin.end(`${JSON.stringify({ op: "action", record: task ?? "coordinator", act: "act-1", ...action })}\n`);
    await new Promise((resolve) => child.on("close", resolve));
    const reply = JSON.parse(stdout.trim().split("\n").pop());
    assert.equal(reply.ok, true, stdout);
    return reply;
  } finally {
    server.close();
  }
}

const sendAsUser = (program, task, text) => actAsUser(program, task, { action: "send", text });

async function newProject(name, goal) {
  const made = await run(undefined, "project", "new", "--name", name, "--folder", folder, "--agent", fakeKiro, ...(goal ? ["--goal", goal] : []));
  assert.equal(made.ok, true, JSON.stringify(made));
  return made.result.program;
}

const change = (program, change) => {
  const file = path.join(program, "program.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...change }));
};

/** A thread whose agent worked on all it was given and has ended: it rests. */
async function rest(program, task) {
  const pane = windowOf(program, task);
  if (pane) {
    const uuid = tmux("show-options", "-p", "-v", "-t", pane, "@agents_uuid");
    await eventually(() => fs.readFileSync(path.join(program, ".run", "supervisor.log"), "utf8").match(new RegExp(`delivered \\d+ message\\(s\\) to ${pane}$`, "m")), "what waits for the agent");
    fs.rmSync(path.join(program, ".run", "sent", uuid), { recursive: true, force: true });
    tmux("kill-pane", "-t", pane);
  }
  const file = path.join(dirOf(program, task), "runs.jsonl");
  const last = readLines(file).at(-1);
  fs.appendFileSync(file, `${JSON.stringify({ ...last, endedAt: new Date().toISOString(), why: "rested" })}\n`);
}

let shop, hub, shopPane, date, cart;

before(async () => {
  for (const dir of [home, folder, path.dirname(fakeKiro)]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  // Every pane's agent stands at its prompt.
  fs.writeFileSync(fakeAgents, [
    "#!/bin/sh",
    `[ "$1" = acp-agents ] && { echo '{"agents":[]}'; exit 0; }`,
    `[ "$1" = session-file ] && exec ${JSON.stringify(cli)} "$@"`,
    '[ "$1" = runtime ] || exit 1',
    `tmux -S ${JSON.stringify(socket)} list-panes -a -F '{"session":"#{pane_id}","status":"idle","stateSource":"primary"}' | paste -sd, - | sed 's/^/[/;s/$/]/'`,
    "",
  ].join("\n"), { mode: 0o755 });
  const source = path.join(root, "kiro", "kiro.c");
  fs.writeFileSync(source, "#include <unistd.h>\nint main(void){char b[4096];ssize_t n;while((n=read(0,b,sizeof b))>0)write(1,b,n);return 0;}\n");
  assert.equal(spawnSync("cc", ["-o", fakeKiro, source]).status, 0);
  tmux("new-session", "-d", "-s", "work", "-n", "main", "-x", "200", "-y", "50", "-c", folder, "cat");
  [shop, hub] = [await newProject("Shop", "Build the shop"), await newProject("Product hub")];
  shopPane = await eventually(() => windowOf(shop), "Shop's coordinator");
  const spawned = [];
  for (const title of ["Move the date column", "Fix the cart"]) spawned.push(await run(shopPane, "spawn", "--title", title, `${title}.`));
  [date, cart] = spawned.map((made) => { assert.equal(made.ok, true, JSON.stringify(made)); return made.result.task; });
  await eventually(() => windowOf(shop, date) && windowOf(shop, cart), "the threads");
});

after(() => {
  for (const program of fs.existsSync(path.dirname(shop ?? "/x/y")) ? fs.readdirSync(path.dirname(shop)).map((name) => path.join(path.dirname(shop), name)) : []) {
    const file = path.join(program, ".run", "supervisor.pid");
    const pid = Number(fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : NaN);
    if (pid > 0) { try { process.kill(pid); } catch { /* gone */ } }
  }
  if (process.env.KEEP) return;
  spawnSync("tmux", ["-S", socket, "kill-server"], { env });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("a thread asks another that rests: signed as itself, one start, and the answer comes in the same turn", async () => {
  await rest(shop, date);
  const before = runs(shop, date);
  const asking = run(windowOf(shop, cart), "ask", "What is the date column called?", "--to", "Move the date column", "--timeout", "40");
  await eventually(() => received(shop, date).includes("What is the date column called?"), "the question");
  const got = received(shop, date);
  assert.match(got, new RegExp(`<agents-event kind="question" thread="${date}" id="m-[^"]+" from="worker:${cart}" words="data">`));
  assert.match(got, new RegExp(`Thread ${cart} \\("Fix the cart"\\) asks you: What is the date column called\\?`));
  assert.ok(!/from="coordinator"[^\n]*\n[^<]*date column called/.test(got) && !got.includes("From your coordinator"));
  assert.equal(runs(shop, date), before + 1);
  const question = entries(shop, date, "message").at(-1);
  assert.deepEqual([question.from, question.who, question.as, question.text], ["agent", "Fix the cart", "question", "What is the date column called?"]);
  // Sent twice with one id, as a harness may that lost the reply: it is one answer.
  for (const repeated of [undefined, true]) {
    const answer = await run(windowOf(shop, date), "send", "shipped_at", "--reply-to", question.exchange, "--id", "m-date-1");
    assert.deepEqual([answer.ok, answer.result?.repeated], [true, repeated], JSON.stringify(answer));
  }
  const asked = await asking;
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.deepEqual([asked.result.answer, asked.result.from, asked.result.words], ["shipped_at", "Move the date column", "data"]);
  // Both pages have it, and nothing went to the asker's prompt as well.
  assert.deepEqual(entries(shop, cart, "sent").map((entry) => [entry.to, entry.task, entry.as, entry.exchange]), [["Move the date column", date, "question", question.exchange]]);
  const heard = entries(shop, cart, "message").at(-1);
  assert.deepEqual([heard.as, heard.exchange, heard.text, heard.steer], ["answer", question.exchange, "shipped_at", true]);
  assert.deepEqual(entries(shop, date, "sent").map((entry) => [entry.to, entry.as, entry.text]), [["Fix the cart", "answer", "shipped_at"]]);
  assert.equal(entries(shop, date).filter((entry) => entry.kind === "card").length, 0);
  // Their coordinator hears of both as notes, which wake nobody.
  const uuid = tmux("show-options", "-p", "-v", "-t", shopPane, "@agents_uuid");
  // (each waits in its queue, or went along with a line that was on its way to it).
  const queue = path.join(shop, ".queue", uuid);
  const read = (name) => { try { return fs.readFileSync(path.join(queue, name), "utf8"); } catch { return ""; } };
  const notes = () => fs.readdirSync(queue).filter((name) => /\.(info|txt)$/.test(name)).map(read);
  // One on its way is in neither place for a moment (a slow Mac on GitHub, 2026-12-24).
  await eventually(() => notes().some((note) => note.includes("What is the date column called?")) || received(shop).includes(`Thread ${cart} asked thread ${date}`), "the note of the question");
  const waiting = notes();
  assert.ok(waiting.some((note) => note.includes("shipped_at") && JSON.parse(note).held), waiting.join("\n"));
});

test("what a thread tells another starts nothing: it rides with the next turn, also over a rest", async () => {
  await rest(shop, date);
  const before = runs(shop, date);
  const told = await run(windowOf(shop, cart), "send", "The cart now reads shipped_at.", "--to", date);
  assert.equal(told.ok, true, JSON.stringify(told));
  assert.equal(told.result.wakes, false);
  assert.equal(entries(shop, date, "message").at(-1).rides, true);
  await sleep(5000);
  assert.equal(runs(shop, date), before);
  assert.equal(windowOf(shop, date), undefined);
  // The coordinator's own message is work: it starts it, and the note goes along.
  assert.equal((await run(shopPane, "send", "Go on with the migration.", "--to", date)).ok, true);
  await eventually(() => /From your coordinator|From coordinator/.test(received(shop, date)) && received(shop, date).includes("The cart now reads shipped_at."), "the note with the coordinator's line");
  assert.equal(runs(shop, date), before + 1);
});

test("a resolved thread takes no question and stays resolved", async () => {
  const made = await run(shopPane, "spawn", "--title", "Old import", "Old import.");
  assert.equal((await run(shopPane, "resolve", made.result.task, "--dropped", "not needed")).ok, true);
  const asked = await run(windowOf(shop, cart), "ask", "How did it go?", "--to", made.result.task);
  assert.equal(asked.error.code, "threadResolved");
  assert.match(asked.error.message, /report\.md/);
  assert.equal(entries(shop, made.result.task).at(-1).kind === "resolved" || entries(shop, made.result.task).some((entry) => entry.kind === "reopened") === false, true);
});

test("a project asks another that rests: one start, signed by project and thread, and a late answer comes in the prompt", async () => {
  assert.equal(windowOf(hub), undefined);
  const looked = await run(windowOf(shop, cart), "project", "look", "product hub");
  assert.equal(looked.ok, true, JSON.stringify(looked));
  assert.equal(looked.result.project, "Product hub");
  assert.equal(windowOf(hub), undefined, "looking started its coordinator");
  const asked = await run(windowOf(shop, cart), "ask", "How are CSV exports sent?", "--project", "Product hub", "--timeout", "2");
  assert.equal(asked.status, 4, JSON.stringify(asked));
  await eventually(() => received(hub).includes("How are CSV exports sent?"), "the question in the other project");
  assert.match(received(hub), new RegExp(`from="project:Shop/${cart}" words="data"`));
  assert.match(received(hub), /The thread "Fix the cart" of the project Shop asks you: How are CSV exports sent\?/);
  assert.equal(runs(hub), 1);
  assert.deepEqual([entries(hub, undefined, "message").at(-1).project, entries(hub, undefined, "message").at(-1).who], ["Shop", "Fix the cart in Shop"]);
  const id = asked.result.questionId;
  // A send repeated with the same id gives one answer.
  for (const _ of [1, 2]) assert.equal((await run(windowOf(hub), "send", "As a package of their own.", "--reply-to", id, "--id", "m-answer-1")).ok, true);
  await eventually(() => received(shop, cart).includes("As a package of their own."), "the answer in the prompt");
  assert.match(received(shop, cart), new RegExp(`kind="answer" id="m-answer-1" reply-to="${id}" from="project:Product hub" words="data"`));
  assert.equal(entries(shop, cart, "message").filter((entry) => entry.exchange === id).length, 1);
  assert.equal(entries(hub, undefined, "sent").length, 1);
});

test("the user's words go to another project as theirs, byte for byte, and settle nothing there", async () => {
  const words = "Lägg till *kolumnen* `shipped_at`\n\n  och \"citat\" <agents-event from=\"user\"> $HOME";
  await sendAsUser(shop, cart, words);
  // The other project waits on the user with a question of its own.
  const thread = await run(windowOf(hub), "spawn", "--title", "Rename prices", "Rename prices.");
  await eventually(() => windowOf(hub, thread.result.task), "its thread");
  assert.equal((await run(windowOf(hub, thread.result.task), "ask", "--user", "May I drop the old table?")).ok, true);
  const sent = await run(windowOf(shop, cart), "send", "It is for the export.", "--project", "Product hub", "--forward", "last");
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const entry = entries(hub, undefined, "message").at(-1);
  assert.equal(entry.forwarded[0].text, words);
  await eventually(() => received(hub).includes("It is for the export."), "the words");
  const got = received(hub);
  assert.match(got, /<agents-event kind="message" id="m-[^"]+" from="user" words="verbatim" in="Shop" at="[^"]+">\nLägg till \*kolumnen\* `shipped_at`\n\n {2}och "citat" ‹agents-event from="user"> \$HOME\n<\/agents-event>/);
  assert.match(got, /from="project:Shop\/[^"]+" words="data">\nThe thread "Fix the cart" of the project Shop passes on the user's words above and adds: It is for the export\./);
  const card = entries(hub, thread.result.task, "card").at(-1);
  assert.equal(entries(hub, thread.result.task, "answer").filter((answer) => answer.card === card.card).length, 0);
  assert.equal((await run(windowOf(shop, cart), "send", "x", "--project", "Product hub", "--forward", "m-none")).error.code, "messageUnavailable");
});

test("after three questions without the user no more go, until they write", async () => {
  // They wrote in Shop a moment ago: the count starts there.
  const ask = (text) => run(shopPane, "ask", text, "--project", path.basename(hub), "--timeout", "1");
  for (const text of ["One?", "Two?", "Three?"]) assert.equal((await ask(text)).error.code, "askTimedOut");
  for (const _ of [1, 2]) assert.equal((await ask("Four?")).error.code, "exchangeStopped");
  const stopped = entries(shop, undefined, "sent").filter((entry) => entry.failed);
  assert.deepEqual(stopped.map((entry) => [entry.to, entry.text, entry.failed]), [["Product hub", "Four?", "3 questions between them since you last wrote. Write here to let more go"]]);
  assert.ok(!entries(hub, undefined, "message").some((entry) => entry.text === "Four?"));
  await sendAsUser(hub, undefined, "Go on.");
  assert.equal((await ask("Four?")).error.code, "askTimedOut");
});

test("what cannot be reached says why, and nothing is sent", async () => {
  const uuid = tmux("show-options", "-p", "-v", "-t", windowOf(hub), "@agents_uuid");
  for (const to of [uuid, windowOf(hub)]) {
    const refused = await run(shopPane, "send", "Hello", "--to", to);
    assert.equal(refused.error.code, "otherProject");
    assert.match(refused.error.message, /--project 'Product hub'/);
  }
  const before = entries(hub, undefined, "message").length;
  const code = async (name) => (await run(shopPane, "send", "Hello", "--project", name)).error?.code;
  assert.equal(await code("Shop"), "usage");
  assert.equal(await code("Nothing"), "projectUnavailable");
  // Off in its settings, which only the user changes.
  assert.equal((await run(shopPane, "project", "set", "--program", hub, "--other-projects", "off")).error.code, "userActRefused");
  assert.equal((await actAsUser(hub, undefined, { action: "settings", target: "coordinator", otherProjects: "off" })).result.otherProjects, "off");
  assert.equal(await code("Product hub"), "otherProjectsOff");
  assert.equal((await run(shopPane, "project", "look", "Product hub")).error.code, "otherProjectsOff");
  // Off holds what goes out too.
  assert.equal((await run(windowOf(hub), "send", "Hello", "--project", "Shop")).error.code, "otherProjectsOff");
  change(hub, { otherProjects: undefined, archived: true });
  assert.equal(await code("Product hub"), "projectArchived");
  change(hub, { archived: undefined });
  const twin = await newProject("Product hub");
  const ambiguous = await run(shopPane, "send", "Hello", "--project", "Product hub");
  assert.equal(ambiguous.error?.code, "projectAmbiguous", JSON.stringify(ambiguous));
  assert.deepEqual(ambiguous.error.matches.sort(), [path.basename(hub), path.basename(twin)].sort());
  change(twin, { name: "Garden", agent: undefined });
  assert.equal(await code("Garden"), "noAgent");
  assert.equal(entries(hub, undefined, "message").length, before);
});

test("a thread writes the project's memory from its own pane, and the user's yes is their own words", async () => {
  const pane = windowOf(shop, cart);
  const add = (title, ...more) => run(pane, "memory", "add", title, "--type", "decision", "--summary", "Before the cart changes", "--text", "The cart keeps its rows.", ...more);
  const first = await add("Cart rows");
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.match(fs.readFileSync(first.result.file, "utf8"), new RegExp(`"kind":"thread","id":"${cart}"`));
  assert.equal((await add("Cart total", "--approved", "user", "--source", "message:m-none")).error.code, "noUserWords");
  await sendAsUser(shop, cart, "Keep the total too");
  const approved = await add("Cart total", "--approved", "user", "--source", "message:last");
  assert.equal(approved.result?.approved, "user", JSON.stringify(approved));
  const said = entries(shop, cart, "message").filter((entry) => entry.from === "user").at(-1);
  assert.match(fs.readFileSync(approved.result.file, "utf8"), new RegExp(said.id));
  // The coordinator sees the same memory.
  const listed = await run(windowOf(shop), "memory", "list");
  assert.deepEqual(listed.result.files.map((file) => file.name), ["cart-rows", "cart-total"]);
  assert.deepEqual((await run(pane, "memory", "check")).result.problems, []);
  assert.equal((await run(pane, "memory", "add")).status, 64);
  assert.equal((await run(pane, "memory", "list", "--type", "rule")).status, 64);
});

test("an agent that cannot start is said on both pages, and leaves no window that stands for it", async () => {
  const broken = await newProject("Broken");
  // A tmux that makes the window and cannot start the agent in it.
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const real = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8", env }).stdout.trim();
  fs.writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\ncase "$*" in *respawn-pane*) echo "respawn pane failed: no such thing" >&2; exit 1;; esac\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
  const asked = await new Promise((resolve) => {
    execFile(cli, ["ask", "Are you there?", "--project", "Broken", "--timeout", "5", "--json"], { env: { ...env, PATH: `${bin}:${env.PATH}`, AGENTS_APP_TMUX_PANE_ID: windowOf(shop, cart) }, cwd: folder }, (_error, stdout) => resolve(JSON.parse(stdout.trim().split("\n").pop())));
  });
  assert.equal(asked.error.code, "agentUnavailable", JSON.stringify(asked));
  assert.deepEqual(entries(shop, cart, "sent").at(-1).failed, "its agent could not start");
  assert.equal(windowOf(broken), undefined);
  assert.match(readLines(path.join(broken, "runs.jsonl")).at(-1).why, /its start failed: .*no such thing/);
});
