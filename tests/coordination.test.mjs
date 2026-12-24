// Coordination commands of the agents CLI against a private tmux server.
//
//   npx tsc && node --test tests/coordination.test.mjs
//
// The server lives under its own TMUX_TMPDIR with TMUX unset, and HOME points at a temporary
// directory, so nothing here reaches the user's tmux server or ~/.agents. Agents are `cat`
// processes; a fake `agents runtime` reports their state from a JSON file the test writes.

import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { agentsCLIUnderTest, skillFolder } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aacc-"));
const home = path.join(root, "home");
const tmuxDir = path.join(root, "tmux");
const socket = path.join(tmuxDir, `tmux-${process.getuid()}`, "default");
const runtimeFile = path.join(root, "runtime.json");
const fakeAgents = path.join(root, "agents");
// Codex as far as `codex --help` goes: one with the shared app-server daemon, and one from before it.
const fakeBin = path.join(root, "bin");
const oldCodex = path.join(root, "old", "codex");
// Kiro as far as the process table goes: an executable named kiro-cli that echoes its input.
const fakeKiro = path.join(root, "kiro", "kiro-cli");

// AGENTS_TEST_TMUX=/path/to/tmux runs these tests on that tmux build; otherwise the one on PATH.
const testTmuxPath = process.env.AGENTS_TEST_TMUX ? `${path.dirname(process.env.AGENTS_TEST_TMUX)}:` : "";
const cli = agentsCLIUnderTest();
const skillDir = skillFolder();
// The real CLI says where a harness keeps a transcript and which agents have an ACP view.
const realAgentsCLI = cli;

const env = { ...process.env, AGENTS_APP_TAKEN_MS: "3600000", AGENTS_APP_SKILL_DIR: skillDir, PATH: `${testTmuxPath}${fakeBin}:${process.env.PATH}`, HOME: home, TMUX_TMPDIR: tmuxDir, AGENTS_APP_AGENTS_BIN: fakeAgents, AGENTS_PRODUCT_DIRNAME: "agents-coord-test" };
delete env.TMUX;
delete env.TMUX_PANE;
delete env.AGENTS_APP_TMUX_PANE_ID;

function tmux(...args) {
  const result = spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8", env });
  assert.equal(result.status, 0, `tmux ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function run(pane, ...args) {
  const result = spawnSync(cli, [...args, "--json"], {
    encoding: "utf8",
    env: { ...env, AGENTS_APP_TMUX_PANE_ID: pane },
  });
  const payload = JSON.parse(result.stdout.trim().split("\n").pop());
  return { status: result.status, ...payload };
}

// For a command that talks to a mock app in this process, which spawnSync would block.
function runAsync(pane, ...args) {
  return new Promise(resolve => {
    execFile(cli, [...args, "--json"], { env: { ...env, AGENTS_APP_TMUX_PANE_ID: pane } }, (error, stdout) => {
      resolve({ status: error?.code ?? 0, ...JSON.parse(stdout.trim().split("\n").pop()) });
    });
  });
}

function option(pane, name) {
  return tmux("show-options", "-p", "-q", "-v", "-t", pane, name);
}

// A status here comes from the agent's own reports unless an entry says otherwise
// (stateSource: undefined is the runtime's guess for an agent that never reported).
function setRuntime(entries) {
  fs.writeFileSync(runtimeFile, JSON.stringify(entries.map(entry => (entry.status && !("stateSource" in entry) ? { ...entry, stateSource: "primary" } : entry))));
}

async function eventually(check, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail("timed out");
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

function screen(pane) {
  return tmux("capture-pane", "-p", "-J", "-t", pane, "-S", "-50");
}

// What reached the agent: its screen, and each message file a typed line on it names.
function received(pane) {
  const text = screen(pane);
  const files = [...new Set([...text.matchAll(/<agents-event [^>]*>.*? · read (\S+\.md)/g)].map(match => match[1]))];
  return [text, ...files.map(file => fs.readFileSync(file, "utf8"))].join("\n");
}

// Each workspace works in a folder of its own, named as programs were before they were per folder.
function workFolder(name) {
  const folder = path.join(root, "work", `web-${name}`);
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

function newAgentWindow(name) {
  return tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "web:", "-n", name, "-c", workFolder(name), "cat");
}

before(() => {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  // `agents acp-prompt` records the lines a pane's ACP host would prompt its agent with.
  fs.writeFileSync(fakeAgents, [
    "#!/bin/sh",
    'if [ "$1" = acp-prompt ]; then',
    '  case "$3" in %*) ;; *) echo "acp-prompt needs --pane %N"; exit 2;; esac',
    `  { cat; printf '\\n'; } >> ${JSON.stringify(root)}/hosted-$(printf %s "$3" | tr -d %).txt`,
    "  echo '{\"ok\":true,\"hosted\":true}'; exit 0",
    "fi",
    // Where a harness keeps a transcript is the real CLI's to say (AGENTS_TEST_AGENTS_CLI picks it).
    `[ "$1" = session-file ] && exec ${JSON.stringify(realAgentsCLI)} "$@"`,
    // The agents with an ACP view, as the real CLI lists them, but Codex: this CLI has no
    // codex-session, so a Codex starts on its own.
    `[ "$1" = acp-agents ] && { ${JSON.stringify(realAgentsCLI)} acp-agents | ${JSON.stringify(process.execPath)} -e 'let t="";process.stdin.on("data",d=>t+=d).on("end",()=>{const o=JSON.parse(t);o.agents=o.agents.filter(a=>!a.live);console.log(JSON.stringify(o))})'; exit 0; }`,
    // A coordinator's run that starts fresh asks for a new session in its pane.
    `[ "$1" = resume ] && { printf '%s\\n' "$*" >> ${JSON.stringify(root)}/resumed.txt; echo '{"ok":true}'; exit 0; }`,
    '[ "$1" = runtime ] || exit 1',
    `cat ${JSON.stringify(runtimeFile)}`,
    "",
  ].join("\n"), { mode: 0o755 });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(path.join(fakeBin, "codex"), "#!/bin/sh\necho '      --no-daemon'\n", { mode: 0o755 });
  fs.mkdirSync(path.dirname(oldCodex), { recursive: true });
  fs.writeFileSync(oldCodex, "#!/bin/sh\necho '      --remote <ADDR>'\n", { mode: 0o755 });
  fs.mkdirSync(path.dirname(fakeKiro), { recursive: true });
  const source = path.join(root, "kiro", "kiro.c");
  fs.writeFileSync(source, "#include <unistd.h>\nint main(void){char b[4096];ssize_t n;while((n=read(0,b,sizeof b))>0)write(1,b,n);return 0;}\n");
  const compiled = spawnSync("cc", ["-o", fakeKiro, source], { encoding: "utf8" });
  assert.equal(compiled.status, 0, compiled.stderr);
  setRuntime([]);
  tmux("new-session", "-d", "-s", "web", "-n", "main", "-x", "200", "-y", "50", "-c", workFolder("main"), "cat");
});

after(() => {
  spawnSync("pkill", ["-f", `supervise --program ${home}/`]);
  if (process.env.KEEP) return;
  spawnSync("tmux", ["-S", socket, "kill-server"], { env });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("a command whose sandbox blocks tmux is told so, not that its pane or name does not exist", () => {
  const coordinator = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const sandboxBin = path.join(root, "sandbox-bin");
  fs.mkdirSync(sandboxBin, { recursive: true });
  fs.writeFileSync(path.join(sandboxBin, "tmux"), "#!/bin/sh\necho 'error connecting to /tmp/tmux-501/default (Operation not permitted)' >&2\nexit 1\n", { mode: 0o755 });
  const sandboxed = (...args) => {
    const result = spawnSync(cli, [...args, "--json"], { encoding: "utf8", env: { ...env, PATH: `${sandboxBin}:${env.PATH}`, TMUX_PANE: coordinator } });
    return JSON.parse(result.stdout.trim().split("\n").pop());
  };
  for (const refused of [sandboxed("report", "Blocked", "--done"), sandboxed("report", "Blocked", "--as", "some-task")]) {
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.error.code, "tmuxUnavailable");
    assert.match(refused.error.message, /outside the sandbox/);
  }
  assert.equal(option(coordinator, "@agents_report"), "");
});

test("remind and watch wake the agent that asked with one self-contained line", async () => {
  const agent = newAgentWindow("watcher");
  setRuntime([{ session: agent, status: "idle" }]);
  const remind = run(agent, "remind", "Check the deploy", "--in", "2s");
  assert.equal(remind.ok, true, JSON.stringify(remind));
  const built = run(agent, "watch", "--cmd", "sleep 1; echo build ok", "build");
  assert.equal(built.ok, true, JSON.stringify(built));
  const flag = path.join(root, "flag.txt");
  fs.writeFileSync(flag, "pending\n");
  const polled = run(agent, "watch", "--poll", `cat ${flag}`, "--every", "10s", "--until", "change", "flag");
  assert.equal(polled.ok, true, JSON.stringify(polled));
  const doomed = run(agent, "watch", "--cmd", "sleep 600", "never");
  assert.deepEqual(run(agent, "watch", "--list").result.watches.map(watch => watch.label).sort(), ["Check the deploy", "build", "flag", "never"]);
  assert.equal(run(agent, "watch", "--cancel", doomed.result.watch).result.cancelled, doomed.result.watch);

  await eventually(() => received(agent).includes("Check the deploy") && received(agent).includes('Watch "build" ended:'), 30000);
  assert.match(received(agent), /Reminder you set at .*: Check the deploy/);
  assert.match(received(agent), /`sleep 1; echo build ok` exited with 0 after \d+s\. Last output: build ok/);
  fs.writeFileSync(flag, "ready\n");
  await eventually(() => received(agent).includes('Watch "flag": the output of'), 40000);
  assert.match(received(agent), /Now: ready/);
  assert.ok(!received(agent).includes("never"));
  assert.deepEqual(run(agent, "watch", "--list").result.watches, []);
});

test("a watch whose pid now belongs to another process leaves that process alone", async () => {
  const agent = newAgentWindow("reused");
  setRuntime([{ session: agent, status: "idle" }]);
  // A private instance (this suite's own product folder) keeps its own projects.
  const program = path.join(home, ".local", "share", env.AGENTS_PRODUCT_DIRNAME, "projects", "web-reused");
  const watchFile = id => path.join(program, ".watches", `${id}.json`);
  const started = id => fs.existsSync(watchFile(id)) && JSON.parse(fs.readFileSync(watchFile(id), "utf8")).pid;
  const timedOut = run(agent, "watch", "--cmd", "sleep 600", "stale");
  const cancelled = run(agent, "watch", "--cmd", "sleep 600", "cancelled");
  await eventually(() => started(timedOut.result.watch) && started(cancelled.result.watch));

  // A stranger in a process group of its own, as the tmux server is.
  const stranger = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const own = [];
  for (const [id, deadline] of [[timedOut.result.watch, Date.now() - 1000], [cancelled.result.watch, undefined]]) {
    const watch = JSON.parse(fs.readFileSync(watchFile(id), "utf8"));
    own.push(watch.pid);
    fs.writeFileSync(watchFile(id), JSON.stringify({ ...watch, pid: stranger.pid, pgid: stranger.pid, ...(deadline ? { deadline } : {}) }));
  }
  assert.equal(run(agent, "watch", "--cancel", cancelled.result.watch).ok, true);
  await eventually(() => received(agent).includes('Watch "stale" was lost'), 20000);
  assert.ok(alive(stranger.pid), "the stranger was signalled");
  stranger.kill();
  for (const pid of own) { try { process.kill(-pid); } catch { /* Gone. */ } }
});

function setOptions(pane, options) {
  for (const [name, value] of Object.entries(options)) tmux("set-option", "-p", "-t", pane, name, value);
}

test("agent spawn names a new thread: without --title it stops, with an example made from the brief", () => {
  const coordinator = newAgentWindow("title-required");
  setOptions(coordinator, { "@agents_uuid": "title-required-coordinator", "@agents_role": "coordinator" });
  const unnamed = run(coordinator, "spawn", "ROLE: worker\nTask: fix the Safari export button. It drops the last row.", "--task", "safari-export", "--launch-command", "pi", "--dry-run");
  assert.equal(unnamed.ok, false);
  assert.equal(unnamed.error.code, "titleRequired");
  assert.match(unnamed.error.message, /agents spawn needs --title, e\.g\. --title "Fix the Safari export button": verb first, 3-6 words, the user's words\./);
  const named = run(coordinator, "spawn", "Fix the Safari export button", "--task", "safari-export", "--title", "Fix Safari export button", "--launch-command", "pi", "--dry-run");
  assert.equal(named.ok, true, JSON.stringify(named));
  assert.equal(named.result.title, "Fix Safari export button");
  // A plain agent that is nobody's worker has no thread to name.
  assert.equal(run(coordinator, "spawn", "Look around", "--no-parent", "--launch-command", "pi", "--dry-run").ok, true);
});

test("spawn --profile takes the launch command of an app agent profile", () => {
  const pane = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const config = path.join(home, ".local", "share", "agents-coord-test", "config.json");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ profiles: { codex: { command: "codex --dangerously-bypass-approvals-and-sandbox" } } }));
  const codex = run(pane, "spawn", "Review the diff", "--profile", "codex", "--model", "gpt-5.5", "--no-parent", "--dry-run");
  assert.equal(codex.ok, true, JSON.stringify(codex));
  assert.deepEqual(codex.result.launch.argv, ["codex", "--no-daemon", "--dangerously-bypass-approvals-and-sandbox", "-m", "gpt-5.5", "Review the diff"]);
  assert.equal(codex.result.harness.profile, "codex");
  const claude = run(pane, "spawn", "Review the diff", "--profile", "claude", "--model", "opus", "--no-parent", "--dry-run");
  assert.deepEqual(claude.result.launch.argv, ["claude", "--model", "opus", "Review the diff"]);
  const missing = run(pane, "spawn", "Review", "--profile", "nope", "--no-parent", "--dry-run");
  assert.equal(missing.error.code, "profileUnavailable");
});

// Codex's shared app-server runs every Codex's hooks with the environment of the Codex that started
// it, so a worker on it reported its status and replies on that Codex's pane.
test("a Codex worker gets an app-server of its own, not the shared one or its source pane's", () => {
  const pane = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const spawn = launchCommand => run(pane, "spawn", "Review the diff", "--launch-command", launchCommand, "--no-parent", "--dry-run");
  const current = spawn("codex --remote ws://127.0.0.1:4500 --no-daemon -m gpt-6-astra");
  assert.equal(current.ok, true, JSON.stringify(current));
  assert.deepEqual(current.result.launch.argv, ["codex", "--no-daemon", "-m", "gpt-6-astra", "Review the diff"]);
  const older = spawn(`${oldCodex} --remote=ws://127.0.0.1:4500 -m gpt-5.5`);
  assert.deepEqual(older.result.launch.argv, [oldCodex, "-m", "gpt-5.5", "Review the diff"]);
});

test("controls invoke takes --submit as a flag on its own", async () => {
  const runtimeDir = path.join(home, ".local", "share", "agents-coord-test", "app", "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "app-control.token"), "token");
  const invoked = [];
  const server = net.createServer(socket => {
    socket.setEncoding("utf8");
    socket.on("data", chunk => {
      const request = JSON.parse(chunk.split("\n")[0]);
      invoked.push(request.params);
      socket.end(`${JSON.stringify({ id: request.id, ok: true, result: {} })}\n`);
    });
  });
  await new Promise(resolve => server.listen(path.join(runtimeDir, "app-control.sock"), resolve));
  try {
    const pane = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
    const result = await runAsync(pane, "app", "surface", "send-text", "go on", "--pane", pane, "--submit");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(invoked[0].id, "surface.send-text");
    assert.equal(invoked[0].submit, "true");
    assert.equal(invoked[0].text, "go on");
  } finally {
    server.close();
  }
});

test("an ordinary pane starts no thread: there is no project here until the user starts one with New Project", () => {
  const plain = newAgentWindow("no-project");
  setOptions(plain, { "@agents_uuid": "no-project-agent" });
  const refused = run(plain, "spawn", "Fix the parser", "--task", "parser", "--title", "Fix the parser", "--launch-command", "pi", "--dry-run");
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error.code, "noProject");
  assert.match(refused.error.message, /New Project/);
  assert.equal(tmux("show-options", "-pqv", "-t", plain, "@agents_role"), "", "it did not become a coordinator");
  // An agent that is nobody's worker still starts.
  assert.equal(run(plain, "spawn", "Look around", "--no-parent", "--launch-command", "pi", "--dry-run").ok, true);
});

test("a thread titled in the user's language gets an ASCII task name made from its title", () => {
  const coordinator = newAgentWindow("swedish-titles");
  setOptions(coordinator, { "@agents_uuid": "swedish-titles-coordinator", "@agents_role": "coordinator" });
  const spawned = run(coordinator, "spawn", "Goal: build the till", "--title", "Lägg till bättre färger", "--language", "Swedish", "--launch-command", "pi", "--dry-run");
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  assert.equal(spawned.result.task, "lagg-till-battre-farger");
  assert.equal(spawned.result.title, "Lägg till bättre färger");
});

