import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { askServer, listsSocket, missingServerSocket, newSession } from "./tmux-server.js";

let root = "";
let socket = "";
const saved = process.env.AGENTS_APP_TMUX_SOCKET;
const started = new Set<number>();
const tmux = (...args: string[]) => spawnSync("tmux", ["-S", socket, "-f", "/dev/null", ...args], { encoding: "utf8" });
const pid = () => Number(tmux("display-message", "-p", "#{pid}").stdout);

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ts-")));
  socket = path.join(root, "s");
  process.env.AGENTS_APP_TMUX_SOCKET = socket;
});
afterEach(() => {
  for (const server of started) try { process.kill(server, "SIGCONT"); process.kill(server, "SIGKILL"); } catch { /* gone */ }
  started.clear();
  if (saved === undefined) delete process.env.AGENTS_APP_TMUX_SOCKET; else process.env.AGENTS_APP_TMUX_SOCKET = saved;
  fs.rmSync(root, { recursive: true, force: true });
});
const startServer = () => { tmux("new-session", "-d", "-s", "work", "sleep 600"); const server = pid(); started.add(server); return server; };

it("reads which socket a client could not connect to", () => {
  expect(missingServerSocket("no server running on /private/tmp/tmux-501/default")).toBe("/private/tmp/tmux-501/default");
  expect(missingServerSocket("error connecting to /tmp/a (b)/s (No such file or directory)")).toBe("/tmp/a (b)/s");
  expect(missingServerSocket("error connecting to /tmp/s (Operation not permitted)")).toBeUndefined();
  expect(missingServerSocket("can't find session: x")).toBeUndefined();
  expect(listsSocket("a stream 0 0 /tmp/s\nb stream 0 0 /tmp/s2\n", "/tmp/s")).toBe(true);
  expect(listsSocket("b stream 0 0 /tmp/s2\n", "/tmp/s")).toBe(false);
});

it("starts a server where none runs, at once", () => {
  expect(askServer(["list-sessions"]).kind).toBe("none");
  const before = Date.now();
  expect(newSession(["-d", "-s", "first", "sleep 600"]).kind).toBe("ok");
  expect(Date.now() - before).toBeLessThan(1500);
  started.add(pid());
  expect(askServer(["has-session", "-t", "=other"]).kind).toBe("refused");
});

it("starts a server over the socket of one that was killed", () => {
  process.kill(startServer(), "SIGKILL");
  expect(newSession(["-d", "-s", "again", "sleep 600"])).toMatchObject({ kind: "ok" });
  started.add(pid());
  expect(tmux("list-sessions", "-F", "#{session_name}").stdout.trim()).toBe("again");
});

it("starts no second server while the first is paused, whether it refuses or only keeps silent", () => {
  const server = startServer();
  process.kill(server, "SIGSTOP");
  expect(newSession(["-d", "-s", "second"], { timeout: 700 }).kind).toBe("unanswered");
  if (process.platform !== "darwin") {
    // Linux refuses nobody: a client waits for room in the queue, and its time runs out as here.
    process.kill(server, "SIGCONT");
    expect(pid()).toBe(server);
    return;
  }
  const full = spawn(process.execPath, ["-e", `const net = require("node:net"); let n = 0; const next = () => { const s = net.connect(${JSON.stringify(socket)}, () => { if (++n < 1000) next(); }); s.on("error", () => undefined); }; next(); setInterval(() => {}, 1000);`], { stdio: "ignore" });
  try {
    for (const end = Date.now() + 10_000; !/no server running/.test(spawnSync("tmux", ["-S", socket, "list-sessions"], { encoding: "utf8", timeout: 500, killSignal: "SIGKILL" }).stderr) && Date.now() < end;) { /* filling */ }
    const inode = fs.statSync(socket).ino;
    expect(newSession(["-d", "-s", "third"]).kind).toBe("unanswered");
    expect(fs.statSync(socket).ino).toBe(inode);
  } finally {
    full.kill();
    process.kill(server, "SIGCONT");
  }
  expect(pid()).toBe(server);
}, 30_000);
