// `agents serve` on a private tmux server, with a stand-in for the app's control socket that opens
// a tab as the app does: a window of its own, marked with the caller's spawn id.
import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendEntry, recordDir } from "./record.js";
import { parseProcessTable } from "./processes.js";
import { parseSockets, pagePane, runs, serverAddress } from "./serve.js";

const cli = path.join(path.dirname(new URL(import.meta.url).pathname), "../../dist/cli.js");
const view = (url: string) => Buffer.from(JSON.stringify({ surface: { web: { _0: { url: { _0: url } } } } })).toString("base64");

describe("what a server's address is read from", () => {
  it("is the one it prints, among the ports it listens to", () => {
    expect(serverAddress("  ➜  Local:   https://localhost:5173/", [5173, 24678])).toEqual({ port: 5173, url: "https://localhost:5173" });
    expect(serverAddress("proxying to http://localhost:9000", [8787])).toEqual({ port: 8787, url: "http://localhost:8787" });
    expect(serverAddress("building", [])).toBeUndefined();
  });

  it("reads lsof's fields: who listens, and both ends of a connection", () => {
    expect(parseSockets("p12\ncnode\nf20\nn*:8787\nf21\nn[::1]:8787->[::1]:50000\np40\ncSafari\nf3\nn127.0.0.1:50000->127.0.0.1:8787\n")).toEqual([
      { pid: 12, command: "node", local: 8787 },
      { pid: 12, command: "node", local: 8787, remote: 50000 },
      { pid: 40, command: "Safari", local: 50000, remote: 8787 },
    ]);
  });
});

describe("whether a pane's server runs", () => {
  const front = (...rows: string[]) => runs({ pid: 10 }, parseProcessTable(rows.join("\n")));
  it("tells a program from a shell at its prompt, whatever the shell keeps in the background", () => {
    expect(front("10 1 10 10 ttys1 Ss zsh -zsh", "11 10 11 10 ttys1 S gitstatusd gitstatusd -G v1")).toBe(false);
    expect(front("10 1 10 12 ttys1 Ss sh sh -c /bin/zsh", "12 10 12 12 ttys1 S+ zsh /bin/zsh -l")).toBe(false);
    expect(front("10 1 10 12 ttys1 Ss zsh -zsh", "12 10 12 12 ttys1 S+ node node server.js")).toBe(true);
    expect(front("10 1 10 12 ttys1 Ss zsh -zsh", "12 10 12 12 ttys1 S+ bash bash dev.sh")).toBe(true);
    expect(front("11 1 11 11 ttys1 Ss zsh -zsh")).toBe(false);
  });
});

describe("the page a thread's server goes behind", () => {
  const page = (query: string) => view(`agents-page://local/index.html?${query}`);
  const listing = (...rows: string[][]) => rows.map((row) => row.join("\t")).join("\n");
  const own = ["%3", "work", page("page=record&program=%2Fp%2Fshop&task=cart")];
  const threads = ["%2", "work", page("page=threads&program=%2Fp%2Fshop")];
  const coordinator = ["%1", "work", page("page=record&program=%2Fp%2Fshop")];

  it("is its own, else the project's Threads tab, never the coordinator's or another project's", () => {
    const cart = { program: "/p/shop", task: "cart" };
    expect(pagePane(cart, listing(coordinator, threads, own))).toBe("%3");
    expect(pagePane(cart, listing(coordinator, threads))).toBe("%2");
    // The project's own tab, as the app words it (ACPViewThreadsList.source).
    const tab = (program: string) => ["%5", "work", view(`agents-next-threads:${encodeURI(program)}`)];
    expect(pagePane(cart, listing(coordinator, tab("/p/shop")))).toBe("%5");
    expect(pagePane({ program: "/p/my shop", task: "cart" }, listing(tab("/p/my shop")))).toBe("%5");
    expect(pagePane(cart, listing(tab("/p/disk")))).toBeUndefined();
    expect(pagePane(cart, listing(coordinator))).toBeUndefined();
    expect(pagePane({ program: "/p/disk", task: "cart" }, listing(coordinator, threads, own))).toBeUndefined();
    // The app's own control session links the same windows: not where the user reads.
    expect(pagePane(cart, listing(["%3", "_agents_next_control_9", own[2]]))).toBeUndefined();
    expect(pagePane({ program: "/p/shop", task: "coordinator" }, listing(threads, coordinator))).toBe("%1");
    expect(pagePane({ program: "/p/shop", task: "coordinator" }, listing(threads))).toBeUndefined();
  });
});

describe("agents serve", () => {
  let root: string;
  let socket: string;
  let folder: string;
  let program: string;
  let port: number;
  let agent: string;
  let app: net.Server | undefined;
  let focused: string | undefined;
  let asked: Array<Record<string, string>>;
  let visitor: ChildProcess | undefined;
  const tmux = (...args: string[]) => execFileSync("tmux", ["-u", "-S", socket, ...args], { encoding: "utf8" }).trim();
  const option = (pane: string, name: string) => tmux("show-options", "-p", "-q", "-v", "-t", pane.replace("local:", ""), name);
  const paneIDs = () => [...new Set(tmux("list-panes", "-a", "-F", "#{pane_id}").split("\n"))];
  const server = () => `node ${path.join(folder, "server.js")} ${port}`;

  // As an agent whose pane is `pane` runs it.
  const run = (pane: string, ...args: string[]) => new Promise<any>((resolve) => {
    execFile(process.execPath, [cli, ...args, "--json"], { cwd: folder, encoding: "utf8", env: {
      ...process.env, TMUX: "", TMUX_PANE: "", AGENTS_APP_TMUX_SOCKET: socket, AGENTS_APP_TMUX_PANE_ID: pane,
      AGENTS_HOME: path.join(root, "home"), AGENTS_SHARED_HOME: path.join(root, "shared"), AGENTS_STATE_DIR: path.join(root, "state"),
      AGENTS_APP_RUNTIME_DIR: root, AGENTS_APP_SOCKET_PATH: path.join(root, "app.sock"), AGENTS_APP_TOKEN: "t", AGENTS_NO_AUTO_SETUP: "1",
    } }, (_error, stdout, stderr) => {
      const line = stdout.trim().split("\n").at(-1) || "";
      try { resolve(JSON.parse(line)); } catch { resolve({ stdout, stderr }); }
    });
  });

  const startApp = () => new Promise<void>((resolve) => {
    app = net.createServer((client) => client.on("data", (data) => {
      const { id, method, params } = JSON.parse(String(data));
      let result: unknown = {};
      if (method === "app.state") result = { sessions: [{ workspaces: [{ panes: focused ? [{ ref: focused, isFocused: true }] : [] }] }] };
      if (method === "control.list") result = [{ id: "pane.new-tab", arguments: [{ name: "pane" }, { name: "spawnID" }] }];
      if (method === "control.invoke") {
        asked.push(params);
        const pane = tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "work:", "/bin/sh");
        tmux("set-option", "-p", "-t", pane, "@agents_uuid", `uuid-${pane}`);
        tmux("set-option", "-p", "-t", pane, "@agents_spawn_id", params.spawnID);
      }
      client.write(`${JSON.stringify({ id, ok: true, result })}\n`);
    })).listen(path.join(root, "app.sock"), resolve);
  });

  /** A thread of the project, its agent in the agents' home; answers its pane. */
  const thread = (task: string) => {
    fs.mkdirSync(path.join(program, "tasks", task), { recursive: true });
    fs.writeFileSync(path.join(program, "tasks", task, "task.json"), JSON.stringify({ title: task }));
    if (spawnSync("tmux", ["-S", socket, "has-session", "-t", "=_agents_Shop · agents"]).status !== 0) {
      tmux("new-session", "-d", "-s", "_agents_Shop · agents", "cat");
      for (const [name, value] of [["@agents_hidden", "1"], ["@agents_internal", "1"], ["@agents_program", program]]) tmux("set-option", "-t", "=_agents_Shop · agents:", name, value);
    }
    const pane = tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "=_agents_Shop · agents:", "cat");
    tmux("set-option", "-p", "-t", pane, "@agents_task", task);
    return pane;
  };

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), "serve-")));
    socket = path.join(root, "s");
    folder = path.join(root, "shop-api");
    program = path.join(root, "programs", "shop");
    for (const dir of [folder, program, path.join(root, "state")]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder }));
    fs.writeFileSync(path.join(folder, "server.js"), "const port = Number(process.argv[2]); require('node:http').createServer((q, r) => r.end('ok')).listen(port, () => console.log(`Ready on http://localhost:${port}`));");
    port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, () => { const { port: free } = probe.address() as net.AddressInfo; probe.close(() => resolve(free)); });
    });
    asked = [];
    focused = undefined;
    execFileSync("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "work", "-x", "120", "-y", "30", "/bin/sh"], { env: { ...process.env, TMUX: "" } });
    tmux("set-option", "-g", "default-shell", "/bin/sh");
    tmux("set-option", "-g", "default-command", "/bin/sh");
    agent = tmux("display-message", "-p", "-t", "work", "#{pane_id}");
    tmux("set-option", "-p", "-t", agent, "@agents_uuid", "uuid-agent");
  });
  afterEach(() => {
    visitor?.kill();
    visitor = undefined;
    app?.close();
    app = undefined;
    spawnSync("tmux", ["-S", socket, "kill-server"]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("runs a server in a named tab behind the agent's pane, once, and closes it when it is done", async () => {
    await startApp();
    const { result, ...rest } = await run(agent, "serve", server());
    expect(result, JSON.stringify(rest)).toMatchObject({ name: "shop-api", url: `http://localhost:${port}`, port });
    expect(result.link).toBeUndefined();
    expect(asked).toMatchObject([{ id: "pane.new-tab", pane: `local:${agent}`, background: "true" }]);
    expect(option(result.pane, "@agents_command_title")).toBe(`shop-api :${port}`);
    expect(option(result.pane, "@agents_command_content_kind")).toBe("command");
    expect(await (await fetch(`http://127.0.0.1:${port}`, { headers: { connection: "close" } })).text()).toBe("ok");

    expect((await run(agent, "serve", server())).result).toMatchObject({ reused: true, pane: result.pane });
    // Another agent that asks for the port of this folder's server gets that one.
    const other = tmux("split-window", "-d", "-P", "-F", "#{pane_id}", "-t", "work", "cat");
    expect((await run(other, "serve", "npm start", "--port", String(port))).result).toMatchObject({ reused: true, pane: result.pane });
    expect(asked).toHaveLength(1);

    expect((await run(agent, "serve", "--log", "shop-api")).result.log).toContain("Ready on");
    // The other agent still uses it; then nobody does.
    expect((await run(agent, "serve", "--stop", "shop-api")).result.kept).toContain("uses it too");
    expect((await run(agent, "serve", "--stop", "shop-api")).error.code).toBe("notYours");
    expect((await run(other, "serve", "--stop", String(port))).result).toEqual({ name: "shop-api", stopped: true });
    expect(paneIDs()).not.toContain(result.pane.replace("local:", ""));
    await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
  }, 60_000);

  it("leaves a server the user has in front or something is connected to, and says why", async () => {
    await startApp();
    const { result } = await run(agent, "serve", server(), "--name", "api", "--port", String(port));
    focused = result.pane;
    const front = await run(agent, "serve", "--stop", "api");
    expect(front.result.kept).toBe("the user has its tab in front");
    expect(front.result.next).toContain("Say so to the user");
    focused = undefined;
    tmux("set-option", "-p", "-t", agent, "@agents_tab_shown", `uuid-${result.pane.replace("local:", "")}`);
    expect((await run(agent, "serve", "--stop", "api")).result.kept).toBe("the user has its tab in front");
    tmux("set-option", "-p", "-u", "-t", agent, "@agents_tab_shown");
    tmux("set-option", "-p", "-t", agent, "@agents_view", view(`http://localhost:${port}/cart`));
    expect((await run(agent, "serve", "--stop", "api")).result.kept).toBe("a page in the app shows it");
    tmux("set-option", "-p", "-u", "-t", agent, "@agents_view");
    visitor = spawn(process.execPath, ["-e", `require("node:net").connect(${port}, "127.0.0.1", () => console.log("in")); setInterval(() => {}, 1000)`]);
    await new Promise((resolve) => visitor!.stdout!.once("data", resolve));
    expect((await run(agent, "serve", "--stop", "api")).result.kept).toMatch(/is connected to it/);
    expect((await run(agent, "serve", "--stop", "api", "--force")).result.stopped).toBe(true);
  }, 60_000);

  it("answers what a server that ends at once printed, and leaves no tab", async () => {
    await startApp();
    const before = paneIDs();
    const { error } = await run(agent, "serve", "echo no such config; false", "--name", "api");
    expect(error.code).toBe("serverEnded");
    expect(error.log).toContain("no such config");
    expect(paneIDs()).toEqual(before);
  }, 60_000);

  it("names the program of another folder that has the port, and touches nothing", async () => {
    await startApp();
    const elsewhere = path.join(root, "disk");
    fs.mkdirSync(elsewhere);
    visitor = spawn(process.execPath, [path.join(folder, "server.js"), String(port)], { cwd: elsewhere });
    await new Promise((resolve) => visitor!.stdout!.once("data", resolve));
    const { error } = await run(agent, "serve", server(), "--port", String(port));
    expect(error.code).toBe("portTaken");
    expect(error.message).toContain(elsewhere);
    expect(asked).toEqual([]);
  }, 60_000);

  it("puts a thread's server behind the page the user reads it in", async () => {
    await startApp();
    const cart = thread("cart");
    const page = tmux("split-window", "-d", "-P", "-F", "#{pane_id}", "-t", "work", "cat");
    tmux("set-option", "-p", "-t", page, "@agents_view", view(`agents-page://local/index.html?page=threads&program=${encodeURIComponent(program)}`));
    const { result } = await run(cart, "serve", server(), "--name", "api");
    expect(asked).toMatchObject([{ pane: `local:${page}` }]);
    expect(result.where).toBe("in a tab the user can open");
    expect(result.link).toMatch(new RegExp(`^\\[api :${port}\\]\\(agents-server:[0-9a-f]{10}\\)$`));
  }, 60_000);

  it("runs a thread's server out of sight with its page closed or no app, for its post to link", async () => {
    const cart = thread("cart");
    const { result, ...rest } = await run(cart, "serve", server(), "--name", "api");
    expect(result, JSON.stringify(rest)).toMatchObject({ url: `http://localhost:${port}`, where: expect.stringContaining("in no tab") });
    const pane = result.pane.replace("local:", "");
    expect(tmux("display-message", "-p", "-t", pane, "#{session_name}")).toBe("_agents_Shop · agents");
    const id = /agents-server:(\w+)/.exec(result.link)![1];
    expect((await run(cart, "server-window", "--id", id)).result).toEqual({ window: tmux("display-message", "-p", "-t", pane, "#{window_id}"), pane });
    // Linked in as a tab, it is out of sight no more.
    tmux("link-window", "-d", "-s", pane, "-t", "work:");
    expect((await run(cart, "serve", "--list")).result.servers).toMatchObject([{ name: "api", running: true, yours: true }]);
    expect((await run(cart, "serve", "--list")).result.servers[0].where).toBe("in a tab the user can open");
    tmux("unlink-window", "-t", `work:${tmux("display-message", "-p", "-t", pane, "#{window_id}")}`);

    // The user was told its address: it stays when the thread is done with it, and when its
    // coordinator resolves the thread, which hears of it.
    appendEntry(recordDir(program, "cart"), { kind: "post", text: `The cart runs on ${result.link}.` } as never);
    expect((await run(cart, "serve", "--stop", "api")).result.kept).toBe("the user was given its address in a post");
    expect((await run(agent, "resolve", "cart", "--dropped", "no more", "--program", program)).result.servers).toMatchObject([{ name: "api", kept: expect.any(String) }]);
    expect(paneIDs()).toContain(pane);
  }, 60_000);

  it("stops a thread's servers nobody uses when the thread is resolved", async () => {
    const [cart, search] = [thread("cart"), thread("search")];
    const { result } = await run(cart, "serve", server(), "--name", "api");
    expect((await run(search, "serve", server())).result.reused).toBe(true);
    expect((await run(agent, "resolve", "cart", "--dropped", "no more", "--program", program)).result.servers).toMatchObject([{ kept: "search uses it too" }]);
    expect((await run(agent, "resolve", "search", "--dropped", "no more", "--program", program)).result.servers).toEqual([{ name: "api", stopped: true }]);
    expect(paneIDs()).not.toContain(result.pane.replace("local:", ""));
  }, 60_000);

  it("leaves an agent outside Agents Next to run its servers as it always has", async () => {
    const before = paneIDs();
    const { error } = await run(agent, "serve", server());
    expect(error.code).toBe("noApp");
    expect(paneIDs()).toEqual(before);
  }, 60_000);
});
