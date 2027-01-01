// How the agents CLI starts an agent, against a private tmux server and a mock app.
//
//   npx tsc && node --test tests/launch.test.mjs
//
// The Codex launch runs through the real `agents codex-session` of the CLI under test
// (cli-under-test.mjs). Each layer alone was right once, and together they still handed Codex
// both --remote and --no-daemon, which it refuses. Codex here is a script that refuses
// that pair as Codex 0.165 does, and otherwise records its arguments.
//
// HOME and TMUX_TMPDIR point at a temporary directory, so nothing reaches the user's tmux server
// or ~/.agents.

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { agentsCLIUnderTest, skillFolder } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aacl-"));
const home = path.join(root, "home");
const tmuxDir = path.join(root, "tmux");
const socket = path.join(tmuxDir, `tmux-${process.getuid()}`, "default");
const fakeBin = path.join(root, "bin");
const failing = path.join(root, "failing", "claude");
const lasting = path.join(root, "lasting", "claude");
// An agent with a shell in the foreground, as Kiro has while it runs a tool.
const shelled = path.join(root, "shelled", "kiro-cli");
const codexArgs = path.join(root, "codex-args.txt");
const product = "agents-launch-test";
const runtimeDir = path.join(home, ".local", "share", product, "app", "runtime");

const cli = agentsCLIUnderTest();
const skillDir = skillFolder();
const agentsCLI = cli;
const hasCodexSession = Boolean(agentsCLI)
  && /codex-session/.test(spawnSync(agentsCLI, ["codex-session", "--help"], { encoding: "utf8" }).stdout || "");

// AGENTS_TEST_TMUX=/path/to/tmux runs these tests on that tmux build; otherwise the one on PATH.
const testTmuxPath = process.env.AGENTS_TEST_TMUX ? `${path.dirname(process.env.AGENTS_TEST_TMUX)}:` : "";

const env = {
  ...process.env,
  AGENTS_APP_SKILL_DIR: skillDir,
  PATH: `${testTmuxPath}${fakeBin}:${process.env.PATH}`,
  HOME: home,
  TMUX_TMPDIR: tmuxDir,
  AGENTS_PRODUCT_DIRNAME: product,
  AGENTS_APP_AGENTS_BIN: agentsCLI,
  AGENTS_SKIP_CODEX_UPDATE_PREFLIGHT: "1",
  CODEX_ARGS_FILE: codexArgs,
};
delete env.TMUX;
delete env.TMUX_PANE;
delete env.AGENTS_APP_TMUX_PANE_ID;

function tmux(...args) {
  const result = spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8", env });
  assert.equal(result.status, 0, `tmux ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function paneExists(pane) {
  return spawnSync("tmux", ["-S", socket, "display-message", "-p", "-t", pane, "#{pane_id}"], { encoding: "utf8", env }).stdout.trim() === pane;
}

function run(pane, ...args) {
  return new Promise(resolve => {
    execFile(cli, [...args, "--json"], { env: { ...env, AGENTS_APP_TMUX_PANE_ID: pane } }, (error, stdout) => {
      resolve({ status: error?.code ?? 0, ...JSON.parse(stdout.trim().split("\n").pop()) });
    });
  });
}

// A pane with a shell at its prompt, as the app's new panes have.
function newShellWindow(name) {
  return tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "web:", "-n", name, "sh");
}

// The app as far as a spawn into an existing pane goes: it types text and reads the screen.
let server;
before(async () => {
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(path.join(fakeBin, "codex"), `#!/bin/sh
case "$*" in "app-server --help") exit 0 ;; esac
case "$1" in
  --help) echo '      --remote <ADDR>'; echo '      --no-daemon'; exit 0 ;;
  app-server) echo "  listening on: ws://127.0.0.1:43999" >&2; exec sleep 60 ;;
esac
remote=; standalone=
for arg; do case "$arg" in --remote) remote=1 ;; --no-daemon) standalone=1 ;; esac; done
if [ -n "$remote" ] && [ -n "$standalone" ]; then echo "ERROR: --no-daemon cannot be used with --remote." >&2; exit 1; fi
printf '%s\\n' "$@" > "$CODEX_ARGS_FILE"
exec cat
`, { mode: 0o755 });
  fs.mkdirSync(path.dirname(failing), { recursive: true });
  fs.writeFileSync(failing, "#!/bin/sh\necho \"error: unknown option '--bogus'\" >&2\nexit 2\n", { mode: 0o755 });
  fs.mkdirSync(path.dirname(lasting), { recursive: true });
  fs.writeFileSync(lasting, "#!/bin/sh\nexec cat\n", { mode: 0o755 });
  fs.mkdirSync(path.dirname(shelled), { recursive: true });
  fs.writeFileSync(shelled, "#!/bin/sh\nexec sh -i\n", { mode: 0o755 });
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "app-control.token"), "token");
  tmux("new-session", "-d", "-s", "web", "-n", "main", "-x", "200", "-y", "50", "cat");

  server = net.createServer(connection => {
    connection.setEncoding("utf8");
    connection.on("data", chunk => {
      const request = JSON.parse(chunk.split("\n")[0]);
      const pane = String(request.params?.pane || "").replace(/^local:/, "");
      let result = {};
      if (request.method === "surface.send_text") {
        tmux("send-keys", "-t", pane, "-l", request.params.text);
        if (request.params.submit) tmux("send-keys", "-t", pane, "Enter");
      } else if (request.method === "surface.read_text") {
        result = { output: tmux("capture-pane", "-p", "-J", "-t", pane, "-S", "-50") };
      } else if (request.method === "control.list") {
        result = [];
      }
      connection.end(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
    });
  });
  await new Promise(resolve => server.listen(path.join(runtimeDir, "app-control.sock"), resolve));
});

after(() => {
  server?.close();
  spawnSync("pkill", ["-f", `supervise --program ${home}/`]);
  if (process.env.KEEP) return;
  spawnSync("tmux", ["-S", socket, "kill-server"], { env });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("the command a Codex spawn types runs through the real codex-session, and Codex takes it", { skip: !hasCodexSession && "no agents CLI with codex-session" }, () => {
  const main = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  // A configured command with both server options, as a source pane may have.
  const planned = spawnSync(cli, ["spawn", "Count the lines", "--no-parent", "--launch-command",
    "codex --remote ws://127.0.0.1:4500 --no-daemon -m gpt-test -c model_reasoning_effort=high", "--dry-run", "--json"],
  { encoding: "utf8", env: { ...env, AGENTS_APP_TMUX_PANE_ID: main } });
  const plan = JSON.parse(planned.stdout.trim().split("\n").pop());
  assert.equal(plan.ok, true, planned.stdout);
  assert.equal(plan.result.launch.via, "codex-session");
  fs.rmSync(codexArgs, { force: true });
  const launched = spawnSync("sh", ["-c", plan.result.launch.command], {
    encoding: "utf8",
    env: { ...env, TMUX_PANE: "%900" },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20000,
  });
  assert.equal(launched.status, 0, `${plan.result.launch.command}\n${launched.stderr}`);
  const args = fs.readFileSync(codexArgs, "utf8").trim().split("\n");
  assert.deepEqual(args.slice(0, 2), ["--remote", "ws://127.0.0.1:43999"], "the TUI is on the pane's own app-server");
  assert.ok(!args.includes("--no-daemon"));
  assert.ok(!args.includes("ws://127.0.0.1:4500"), "not on the source pane's server");
  // Codex's update notice is turned off so the TUI does not stop on it.
  assert.deepEqual(args.slice(2), ["-c", "check_for_update_on_startup=false", "-m", "gpt-test", "-c", "model_reasoning_effort=high", "Count the lines"]);
});

test("a Codex started directly keeps --no-daemon", async () => {
  const main = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const direct = await new Promise(resolve => execFile(cli, ["spawn", "Count", "--no-parent",
    "--launch-command", "codex -m gpt-test", "--dry-run", "--json"],
  { env: { ...env, AGENTS_APP_TMUX_PANE_ID: main, AGENTS_APP_AGENTS_BIN: "/nonexistent/agents" } },
  (_, stdout) => resolve(JSON.parse(stdout.trim().split("\n").pop()))));
  assert.equal(direct.result.launch.via, undefined);
  assert.deepEqual(direct.result.launch.argv, ["codex", "--no-daemon", "-m", "gpt-test", "Count"]);
});

test("an agent that ends as it starts fails the spawn, with its exit status, its output and how to start it again", async () => {
  const source = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const pane = newShellWindow("fails-to-start");
  const result = await run(source, "spawn", "Review the diff", "--no-parent", "--into", pane,
    "--launch-command", `${failing} --bogus`, "--model", "opus-test", "--startup-wait", "5");
  assert.equal(result.status, 1, JSON.stringify(result));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "agentStartFailed");
  assert.equal(result.error.startup.started, false);
  assert.equal(result.error.startup.exitStatus, 2);
  assert.match(result.error.startup.output, /unknown option '--bogus'/);
  assert.match(result.error.message, /unknown option/);
  assert.match(fs.readFileSync(result.error.startup.log, "utf8"), /Exit status: 2[\s\S]*unknown option '--bogus'/);
  assert.equal(result.error.harness.agent, "claude");
  assert.match(result.error.recovery, /--launch-command .*claude --bogus.* --model opus-test/);
  assert.equal(paneExists(pane), false, "the dead pane is closed");
});

test("an agent that runs past the wait is a started spawn, and its pane closes again when it ends", async () => {
  const source = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const pane = newShellWindow("starts");
  const result = await run(source, "spawn", "Review the diff", "--no-parent", "--into", pane,
    "--launch-command", lasting, "--startup-wait", "2");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.result.startup.started, true);
  assert.equal(tmux("show-options", "-p", "-q", "-v", "-t", pane, "remain-on-exit"), "");
  tmux("send-keys", "-t", pane, "C-d");
  for (let attempt = 0; attempt < 40 && paneExists(pane); attempt += 1) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(paneExists(pane), false);
});

test("a new agent of each harness drops the options that continue another session, and only those", async () => {
  const main = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const plan = launchCommand => new Promise(resolve => execFile(cli, ["spawn", "Go", "--no-parent",
    "--launch-command", launchCommand, "--dry-run", "--json"], { env: { ...env, AGENTS_APP_TMUX_PANE_ID: main } },
  (_, stdout) => resolve(JSON.parse(stdout.trim().split("\n").pop()).result.launch.argv)));
  assert.deepEqual(await plan("claude -c --resume abc --dangerously-skip-permissions"), ["claude", "--dangerously-skip-permissions", "Go"]);
  assert.deepEqual(await plan("claude -r --model opus"), ["claude", "--model", "opus", "Go"]);
  // Pi's --resume takes no value: the option after it stays.
  assert.deepEqual(await plan("pi --resume --model sonnet --session /tmp/s.jsonl"), ["pi", "--model", "sonnet", "Go"]);
  assert.deepEqual(await plan("opencode -c -s ses_1 --model anthropic/opus"), ["opencode", "--model", "anthropic/opus", "--prompt", "Go"]);
  assert.deepEqual(await plan("copilot --continue --resume=abc --allow-all-tools"), ["copilot", "--allow-all-tools", "-i", "Go"]);
  assert.deepEqual(await plan("kiro-cli chat --resume --trust-all-tools"), ["kiro-cli", "chat", "--trust-all-tools", "Go"]);
});

test("an agent started from a resumed one takes over its settings, never its session", async () => {
  const caller = newShellWindow("resumed-caller");
  const plan = launchCommand => {
    tmux("set-option", "-p", "-t", caller, "@agents_command_launch", launchCommand);
    return run(caller, "spawn", "Go", "--no-parent", "--dry-run").then(({ result }) => result);
  };
  for (const [resumed, own] of [
    ["claude --model opus --permission-mode auto --session-id SESSION", ["claude", "--model", "opus", "--permission-mode", "auto", "Go"]],
    ["claude --resume SESSION --fork-session --effort high", ["claude", "--effort", "high", "Go"]],
    ["kiro-cli chat -r --trust-all-tools", ["kiro-cli", "chat", "--trust-all-tools", "Go"]],
    ["pi --thinking high --session-id SESSION", ["pi", "--thinking", "high", "Go"]],
    ["pi --fork SESSION --model sonnet", ["pi", "--model", "sonnet", "Go"]],
    ["opencode --auto -s SESSION", ["opencode", "--auto", "--prompt", "Go"]],
    ["copilot --allow-all-tools --resume SESSION", ["copilot", "--allow-all-tools", "-i", "Go"]],
    ["codex -m gpt-test fork -a never SESSION", ["codex", "-m", "gpt-test", "-a", "never", "Go"]],
  ]) {
    const { launch, harness } = await plan(resumed);
    assert.deepEqual(launch.argv.filter(word => word !== "--no-daemon"), own, resumed);
    assert.ok(!harness.originalLaunchCommand.includes("SESSION"), resumed);
  }
  tmux("kill-pane", "-t", caller);
});

// Every agent with an ACP view but Codex runs under acp-session --tui when spawned, so its pane
// can switch to its view (a Kiro coordinator's workers too), whatever Open agents in says.
test("a spawned agent with an ACP view runs under acp-session, whichever harness", async () => {
  const main = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const fakeCLI = path.join(root, "acp-cli", "agents");
  fs.mkdirSync(path.dirname(fakeCLI), { recursive: true });
  // Which agents have an ACP view is the real CLI's to say; it starts nothing here.
  fs.writeFileSync(fakeCLI, `#!/bin/sh\n[ "$1" = acp-agents ] && exec ${JSON.stringify(agentsCLI)} acp-agents\nexit 1\n`, { mode: 0o755 });
  const launch = launchCommand => new Promise(resolve => execFile(cli, ["spawn", "Go", "--no-parent",
    "--launch-command", launchCommand, "--dry-run", "--json"], { env: { ...env, AGENTS_APP_AGENTS_BIN: fakeCLI, AGENTS_APP_TMUX_PANE_ID: main } },
  (_, stdout) => resolve(JSON.parse(stdout.trim().split("\n").pop()).result.launch)));
  for (const [command, agent] of [["claude", "claude-acp"], ["kiro-cli chat -a --v3", "kiro"], ["opencode", "opencode"], ["pi", "pi-acp"], ["copilot", "github-copilot-cli"]]) {
    const planned = await launch(command);
    assert.equal(planned.via, "acp-session", command);
    assert.match(planned.command, new RegExp(`acp-session --agent ${agent} --tui `), command);
  }
});

// AGENTS_TEST_LIVE_CODEX=1 starts the Codex on PATH (its login in ~/.codex) the same way, with a
// harmless prompt: a spawn and a respawn that start, and one with a flag Codex refuses that fails.
const liveCodex = process.env.AGENTS_TEST_LIVE_CODEX === "1"
  ? spawnSync("sh", ["-c", "command -v codex"], { encoding: "utf8" }).stdout.trim()
  : "";
const codexHome = process.env.CODEX_HOME || path.join(process.env.HOME, ".codex");

test("live: a real Codex worker starts on its own app-server, is respawned, and a refused flag fails the spawn", { skip: (!liveCodex || !hasCodexSession) && "set AGENTS_TEST_LIVE_CODEX=1, with an agents CLI that has codex-session" }, async () => {
  tmux("set-environment", "-g", "CODEX_HOME", codexHome);
  const work = fs.mkdtempSync(path.join(root, "work-"));
  const coordinator = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const first = newShellWindow("live-codex");
  const spawned = await run(coordinator, "spawn", "Reply with the single word OK and do nothing else.", "--task", "live-ok", "--title", "Live ok",
    "--into", first, "--cwd", work, "--launch-command", `${liveCodex} --no-daemon`, "--startup-wait", "12");
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  assert.equal(spawned.result.startup.started, true);
  const endpointFile = pane => path.join(home, ".local", "share", product, "runtime", "tmp", "codex-app-server", `pane-${pane.slice(1)}.json`);
  const endpoint = JSON.parse(fs.readFileSync(endpointFile(first), "utf8"));
  assert.match(endpoint.url, /^ws:\/\/127\.0\.0\.1:\d+$/);
  const tree = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).stdout;
  assert.ok(tree.includes(`--remote ${endpoint.url}`), "the TUI runs on this pane's app-server");
  assert.ok(!new RegExp(`--remote ${endpoint.url}.*--no-daemon`).test(tree));

  const second = newShellWindow("live-codex-again");
  const respawned = await run(coordinator, "respawn", "live-ok", "--replace", "--into", second, "--startup-wait", "12");
  assert.equal(respawned.ok, true, JSON.stringify(respawned));
  assert.equal(paneExists(first), false);
  const again = JSON.parse(fs.readFileSync(endpointFile(second), "utf8"));
  assert.notEqual(again.url, endpoint.url, "the new pane has an app-server of its own");
  tmux("kill-pane", "-t", second);

  const refused = newShellWindow("live-codex-refused");
  const failed = await run(coordinator, "spawn", "Reply OK.", "--no-parent", "--into", refused, "--cwd", work,
    "--launch-command", `${liveCodex} --no-such-flag`, "--startup-wait", "12");
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.error.code, "agentStartFailed");
  assert.match(failed.error.startup.output, /no-such-flag/);
  assert.equal(failed.error.harness.agent, "codex");
});

test("an agent whose terminal belongs to a shell it runs has started", async () => {
  const source = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const pane = newShellWindow("shell-in-front");
  const result = await run(source, "spawn", "Read the brief", "--no-parent", "--into", pane,
    "--launch-command", shelled, "--startup-wait", "2");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.result.startup.started, true);
  assert.equal(paneExists(pane), true);
  tmux("kill-pane", "-t", pane);
});

// A pane whose terminal a proxy holds, as Kiro's shell integration makes every zsh: kiro-cli-term
// runs the user's shell on a terminal of its own, so the pane's process and the command tmux names
// stay the proxy's whatever that shell runs. `script` is such a proxy.
function newProxiedShellWindow(name) {
  const proxy = process.platform === "darwin" ? "script -q /dev/null sh" : "script -q -c sh /dev/null";
  return tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "web:", "-n", name, proxy);
}

test("an agent started behind a terminal proxy has started", async () => {
  const source = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const pane = newProxiedShellWindow("proxied");
  const result = await run(source, "spawn", "Read the brief", "--no-parent", "--into", pane,
    "--launch-command", lasting, "--startup-wait", "2");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.result.startup.started, true);
  assert.equal(paneExists(pane), true);
  tmux("kill-pane", "-t", pane);
});

test("a launch that never replaces the shell behind a terminal proxy fails the spawn", async () => {
  const source = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const pane = newProxiedShellWindow("proxied-cd-fails");
  const result = await run(source, "spawn", "Go", "--no-parent", "--into", pane,
    "--launch-command", lasting, "--cwd", path.join(root, "no-such-dir"), "--startup-wait", "2");
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, "agentStartFailed");
  assert.match(result.error.startup.reason, /still runs/);
});

test("a launch that never replaces the pane's shell fails the spawn", async () => {
  const source = tmux("display-message", "-p", "-t", "web:main", "#{pane_id}");
  const pane = newShellWindow("cd-fails");
  const result = await run(source, "spawn", "Go", "--no-parent", "--into", pane,
    "--launch-command", lasting, "--cwd", path.join(root, "no-such-dir"), "--startup-wait", "2");
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, "agentStartFailed");
  assert.match(result.error.startup.reason, /still runs/);
});
