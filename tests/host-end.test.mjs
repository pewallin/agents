// A pane's session host (`agents acp-session --tui`) ends with its terminal: on the hang-up, when
// the terminal goes without a signal, and when a client keeps a connection open meanwhile.
//
//   npx tsc && node --test tests/host-end.test.mjs
//
// Each test has its own private tmux server and home under /tmp; the agent is a stand-in that
// waits, and does not end by itself when its terminal does. AGENTS_TEST_AGENTS_CLI names another
// CLI to test, such as the compiled one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { agentsCLIUnderTest } from "./cli-under-test.mjs";

const cli = agentsCLIUnderTest();
let root, socket, env, host;

beforeEach(() => {
  root = fs.mkdtempSync(path.join("/tmp", "aahe-"));
  socket = path.join(root, "s");
  for (const folder of ["bin", "home", "tmp", "state", "view"]) fs.mkdirSync(path.join(root, folder));
  fs.writeFileSync(path.join(root, "bin", "kiro-cli"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  // The page is not built here, and the host serves nothing without one.
  fs.writeFileSync(path.join(root, "view", "index.html"), "<!doctype html>");
  env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TMUX|AGENTS_)/.test(name))),
    HOME: path.join(root, "home"), AGENTS_HOME: path.join(root, "home", ".agents"), AGENTS_SHARED_HOME: path.join(root, "home", ".agents"),
    AGENTS_TMP_DIR: path.join(root, "tmp"), AGENTS_STATE_DIR: path.join(root, "state"), AGENTS_NO_AUTO_SETUP: "1", AGENTS_ACP_VIEW_ROOT: path.join(root, "view"),
    AGENTS_APP_SOCKET_PATH: path.join(root, "no-app"), AGENTS_APP_SOCKET_WAIT_MS: "0", AGENTS_TERMINAL_CHECK_MS: "300",
    PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
  };
  host = undefined;
});
afterEach(() => {
  spawnSync("tmux", ["-S", socket, "kill-server"], { env });
  if (host && alive(host.processId)) process.kill(host.processId, "SIGKILL");
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(what, check, ms = 20_000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline;) {
    const found = check();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`${what}: not within ${ms} ms`);
}

/** Starts a pane whose command is `words`, and waits for its host. */
async function startHost(words) {
  const quoted = words.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(" ");
  const made = spawnSync("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-P", "-F", "#{pane_id}", "-s", "work", `exec ${quoted}`], { env, encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const metadata = path.join(root, "tmp", "acp-session", `pane-${made.stdout.trim().slice(1)}.json`);
  host = await until("the host", () => {
    try { return JSON.parse(fs.readFileSync(metadata, "utf8")); } catch { return undefined; }
  });
  assert.ok(alive(host.processId));
  return metadata;
}
const session = [cli, "acp-session", "--agent", "kiro", "--tui", "kiro-cli"];
const killServer = () => spawnSync("tmux", ["-S", socket, "kill-server"], { env });

test("a host ends when its tmux server does", async () => {
  const metadata = await startHost(session);
  killServer();
  await until("the host's end", () => !alive(host.processId), 10_000);
  assert.ok(!fs.existsSync(metadata));
});

test("a host whose terminal goes without a hang-up signal ends too, and not before", async () => {
  // In a session of its own, a process has the terminal and gets no signal from it.
  const apart = `require("node:child_process").spawn(process.argv[1], process.argv.slice(2), { stdio: "inherit", detached: true })`;
  const metadata = await startHost([process.execPath, "-e", apart, ...session]);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.ok(alive(host.processId), "it lives while its terminal does");
  killServer();
  await until("the host's end", () => !alive(host.processId), 10_000);
  assert.ok(!fs.existsSync(metadata));
});

test("a request that never ends does not hold a closing host", async () => {
  await startHost(session);
  const client = net.connect(Number(new URL(host.url).port), "127.0.0.1");
  client.on("error", () => {});
  await new Promise((resolve) => client.once("connect", resolve));
  client.write("POST /api/nothing HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100\r\n\r\nhalf");
  await new Promise((resolve) => setTimeout(resolve, 300));
  process.kill(host.processId, "SIGTERM");
  await until("the host's end", () => !alive(host.processId), 4_500);
  client.destroy();
});
