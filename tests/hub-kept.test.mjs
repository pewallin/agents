// The hub Agents Next keeps going for the devices added in it (src/hub/kept.ts), end to end: made with the
// first device, on while one has a key, and gone, with the address it set up, when none has. Tailscale is a
// stand-in that notes what it is told; HOME is temporary, so nothing reaches the user's own.
//
//   npx tsc && node --test tests/hub-kept.test.mjs

import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { agentsCLIUnderTest, skillFolder } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aack-"));
const home = path.join(root, "home");
const hubDir = path.join(home, ".local", "share", "agents-kept-test", "hub");
const tailscale = path.join(root, "tailscale");
const cli = agentsCLIUnderTest();
const env = { ...process.env, AGENTS_APP_SKILL_DIR: skillFolder(), HOME: home, AGENTS_PRODUCT_DIRNAME: "agents-kept-test", TMUX_TMPDIR: root, AGENTS_TAILSCALE_BIN: tailscale, AGENTS_HUB_UNWANTED_MS: "500" };
for (const name of ["TMUX", "TMUX_PANE", "AGENTS_APP_TMUX_PANE_ID", "AGENTS_USER_ACT", "AGENTS_USER_ACT_SOCKET", "AGENTS_HOME", "AGENTS_SHARED_HOME"]) delete env[name];

const hub = (...args) => {
  const { stdout, stderr, status } = spawnSync(cli, ["hub", ...args, "--json"], { encoding: "utf8", env });
  assert.ok(stdout.trim(), `hub ${args.join(" ")}: ${status} ${stderr}`);
  return JSON.parse(stdout.trim().split("\n").pop());
};
const file = (name) => { try { return JSON.parse(fs.readFileSync(path.join(hubDir, name), "utf8")); } catch { return undefined; } };
const served = () => { try { return JSON.parse(fs.readFileSync(path.join(root, "served.json"), "utf8")); } catch { return {}; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const local = (at, init) => fetch(`http://127.0.0.1:${file("kept.json").port}${at}`, init);
const pair = async (link, device) => (await local("/api/pair", { method: "POST", body: JSON.stringify({ invitation: link.split("#pair=")[1], device }) })).json();
const projects = async (key) => (await (await local("/api/record", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify({ op: "projects" }) })).json()).projects?.map((project) => project.name);

async function eventually(check, timeoutMs = 20000) {
  for (const from = Date.now(); Date.now() - from < timeoutMs;) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail("timed out");
}

function project(id, name, more = {}) {
  const folder = path.join(home, ".local", "share", "agents-kept-test", "projects", id);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "program.json"), JSON.stringify({ name, folder, ...more }));
}

before(() => {
  fs.mkdirSync(home, { recursive: true });
  project("shop", "Shop");
  project("garden", "Garden");
  project("old", "Old", { archived: true });
  fs.writeFileSync(tailscale, `#!${process.execPath}
const fs = require("node:fs"), args = process.argv.slice(2), at = ${JSON.stringify(path.join(root, "served.json"))};
const served = fs.existsSync(at) ? JSON.parse(fs.readFileSync(at, "utf8")) : {};
if (args[0] === "status") console.log(JSON.stringify({ BackendState: fs.existsSync(${JSON.stringify(path.join(root, "off"))}) ? "Stopped" : "Running", Self: { DNSName: "mini.tail1.ts.net." }, CertDomains: ["mini.tail1.ts.net"] }));
else if (args[1] === "status") console.log(JSON.stringify(served));
else {
  const port = args.find((arg) => arg.startsWith("--https=")).slice(8), name = "mini.tail1.ts.net:" + port;
  served.TCP ??= {}; served.Web ??= {};
  if (args.at(-1) === "off") { delete served.TCP[port]; delete served.Web[name]; }
  else { served.TCP[port] = { HTTPS: true }; served.Web[name] = { Handlers: { "/": { Proxy: args.at(-1) } } }; }
  fs.writeFileSync(at, JSON.stringify(served));
}
`, { mode: 0o755 });
});

after(() => {
  const pid = file("serving.json")?.pid;
  if (pid) { try { process.kill(pid); } catch { /* gone */ } }
  if (!process.env.KEEP) fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

let phone;

test("nothing runs or is set up before the user has said yes to it", () => {
  assert.deepEqual(hub("keep"), { ok: true, result: { state: "off" } });
  fs.writeFileSync(path.join(root, "off"), "");
  assert.equal(hub("invite").result.problem.code, "tailscale-off");
  fs.rmSync(path.join(root, "off"));
  // Something else has the first address.
  fs.writeFileSync(path.join(root, "served.json"), JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: { "mini.tail1.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } }));
  assert.deepEqual(hub("invite").result, { setUp: { address: "https://mini.tail1.ts.net:8443" } });
  assert.equal(file("kept.json"), undefined);
  assert.equal(file("serving.json"), undefined);
});

test("a device is added: the hub runs, on loopback, and the device opens the projects it was given", async () => {
  const { result } = hub("invite", "--get-address", "--project", "shop");
  assert.match(result.link, /^https:\/\/mini\.tail1\.ts\.net:8443\/\?page=projects#pair=/);
  assert.equal(served().Web["mini.tail1.ts.net:8443"].Handlers["/"].Proxy, `http://127.0.0.1:${file("kept.json").port}`);
  assert.deepEqual(hub("clients").result.invited.map((link) => link.id), [result.id]);

  phone = await pair(result.link, "Safari on iPhone");
  assert.equal(phone.name, "Safari on iPhone");
  assert.deepEqual(await projects(phone.key), ["Shop"]);
  const listed = hub("clients").result;
  assert.deepEqual(listed.clients.map(({ name, projects }) => ({ name, projects })), [{ name: "Safari on iPhone", projects: ["shop"] }]);
  assert.deepEqual(listed.projects.map((project) => project.id).sort(), ["garden", "shop"]);
  assert.equal(hub("open", listed.clients[0].id, "--all").ok, true);
  assert.deepEqual((await projects(phone.key)).sort(), ["Garden", "Shop"]);
});

test("a project made later is served too, and keep changes nothing while all is well", async () => {
  const { pid } = file("serving.json");
  assert.deepEqual(hub("keep").result, { state: "running" });
  assert.equal(file("serving.json").pid, pid);
  project("boat", "Boat");
  await eventually(async () => (await projects(phone.key)).includes("Boat"));
});

test("a hub that died, or of another version, is started again, and an address that went is set up again", async () => {
  const { pid } = file("serving.json");
  process.kill(pid, "SIGKILL");
  await eventually(() => !alive(pid));
  assert.deepEqual(hub("keep").result, { state: "running" });
  const next = file("serving.json");
  assert.notEqual(next.pid, pid);
  fs.writeFileSync(path.join(hubDir, "serving.json"), JSON.stringify({ ...next, version: "older" }));
  fs.rmSync(path.join(root, "served.json"));
  assert.deepEqual(hub("keep").result, { state: "running" });
  assert.notEqual(file("serving.json").pid, next.pid);
  assert.ok(served().Web["mini.tail1.ts.net:8443"]);
  assert.ok((await projects(phone.key)).includes("Shop"));
  fs.writeFileSync(path.join(root, "off"), "");
  assert.equal(hub("keep").result.problem.code, "tailscale-off");
  fs.rmSync(path.join(root, "off"));
});

test("a device approves only once the app has vouched that the user turned it on", async () => {
  const [{ id }] = hub("clients").result.clients;
  const refused = { ok: false, code: "userActRefused" };
  const vouched = async (words, answer) => {
    const socket = path.join(root, "act");
    const app = net.createServer((connection) => connection.on("data", () => connection.end(`${JSON.stringify(answer)}\n`)));
    await new Promise((resolve) => app.listen(socket, resolve));
    const { stdout } = await new Promise((resolve) => {
      const child = execFile(cli, ["hub", ...words, "--json"], { env: { ...env, AGENTS_USER_ACT_SOCKET: socket } }, (_error, stdout) => resolve({ stdout }));
      child.stdin.end("act\n");
    });
    app.close();
    const said = JSON.parse(stdout.trim().split("\n").pop());
    return said.ok ? { ok: true, result: said.result } : { ok: false, code: said.error.code };
  };
  const may = async (to, answer) => { const { ok, code } = await vouched(["may", id, to], answer); return ok ? { ok } : { ok, code }; };
  const approves = () => hub("clients").result.clients[0].approves;
  assert.equal(hub("clients").result.mayApprove, true);
  assert.equal(hub("may", id, "approve").error.code, "userActRefused");
  assert.deepEqual(await may("approve", { verified: false }), refused);
  assert.deepEqual(await may("approve", { verified: true, by: "project" }), refused);
  assert.equal(approves(), undefined);
  assert.deepEqual(await may("approve", { verified: true }), { ok: true });
  assert.equal(approves(), true);
  assert.deepEqual(await may("reply", { verified: true }), { ok: true });
  assert.equal(approves(), undefined);
  // Or as it is added.
  assert.equal(hub("invite", "--approve").error.code, "userActRefused");
  const { result } = await vouched(["invite", "--approve"], { verified: true });
  const tablet = await pair(result.link, "Safari on iPad");
  assert.equal(hub("clients").result.clients.find((client) => client.name === tablet.name).approves, true);
  assert.equal(hub("unlink", tablet.name).ok, true);
});

test("with its last device gone the hub ends, and takes down the address it set up and no other", async () => {
  fs.writeFileSync(path.join(root, "served.json"), JSON.stringify({ ...served(), TCP: { ...served().TCP, 443: { HTTPS: true } } }));
  const { pid } = file("serving.json");
  assert.equal(hub("unlink", hub("clients").result.clients[0].id).ok, true);
  await eventually(() => !alive(pid));
  assert.deepEqual(served(), { TCP: { 443: { HTTPS: true } }, Web: {} });
  assert.equal(file("kept.json"), undefined);
  assert.equal(file("serving.json"), undefined);
  assert.deepEqual(hub("keep").result, { state: "off" });
});

test("a hub started in a terminal is left alone", async () => {
  const own = spawn(cli, ["hub", "serve", "--project", "Shop", "--port", "0"], { env });
  try {
    await eventually(() => file("serving.json"));
    assert.deepEqual(hub("keep").result, { state: "by-hand" });
    assert.equal(hub("invite", "--get-address").result.problem.code, "by-hand");
    assert.ok(alive(file("serving.json").pid));
  } finally { own.kill(); }
});
