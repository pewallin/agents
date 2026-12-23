// `agents serve`: an agent's long-running programs (a dev server, a watch command) where the user
// can see them (Peter, 2026-12-22). Each runs in a shell of its own, in a tab behind the agent's
// pane that never takes focus, named "<service> :<port>". A thread's agent is seldom on screen, so
// its server goes behind the thread's page; with no such page open it runs in the agents' home,
// and the link this answers shows it from the thread's post.
//
// What a server is lives on its pane (@agents_server), so any agent finds one that already runs
// and starts no second. The pane is an ordinary command pane to the app (@agents_command_*).
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { readToken, requestAppControl, requestID, sendRequest, socketPath, tokenPath } from "./app-socket.js";
import { ensureHome, HIDDEN_OPTION } from "./home.js";
import { assertOK, shellQuote } from "./launch.js";
import { fail } from "./output.js";
import { viewURL } from "./pane-lookup.js";
import { failIfTMuxUnreachable, localPaneRef, paneIDFromRef, resolveLocalSourcePane, runTMux, runTMuxRequired, runTMuxStart, startOrFail } from "./panes.js";
import { createPaneThroughApp, paneShellState, sleep, spawnTimeoutMs } from "./placement.js";
import { isShell, processTable, type ProcessTable } from "./processes.js";
import { readJSON, taskPaths } from "./program.js";
import { readRecord, recordDir, shownPosts } from "./record.js";
import type { CommandOf, CommandResponse, TaskMeta } from "./types.js";

export const SERVER_OPTION = "@agents_server";
/** A link to a server in a post: the app shows its tab, linked in from the home if it runs there. */
export const SERVER_LINK = "agents-server:";

/** What a server's pane says of it. */
interface ServerMark { id: string; name: string; command: string; cwd: string; port?: number; url?: string; users: string[] }

export interface Server extends ServerMark { pane: string; window: string; pid: number; /** Only in the agents' home: no tab of the user's shows it. */ hidden: boolean }

/** Who asks: its pane, the name it is kept by among a server's users, and its thread if it has one. */
export interface Caller { pane: string; key: string; program?: string; task?: string; home: boolean }

export const COORDINATOR_TASK = "coordinator";

const threadKey = (program: string, task: string) => `${path.resolve(program)}#${task}`;

export function servers(): Server[] {
  const listing = runTMux(["list-panes", "-a", "-F", `#{pane_id}\t#{window_id}\t#{pane_pid}\t#{pane_dead}\t#{session_name}\t#{${SERVER_OPTION}}`]) || "";
  const found = new Map<string, Server>();
  for (const line of listing.split("\n")) {
    const [pane, window, pid, dead, session, mark] = line.split("\t");
    if (!mark || dead === "1") continue;
    const hidden = session.startsWith("_agents_");
    const known = found.get(pane);
    if (known) { known.hidden &&= hidden; continue; }
    try {
      found.set(pane, { ...JSON.parse(Buffer.from(mark, "base64").toString("utf8")) as ServerMark, pane, window, pid: Number(pid), hidden });
    } catch { /* no mark of ours */ }
  }
  return [...found.values()];
}

/** A project's servers in its agents' home that no tab shows. */
export function hiddenServers(program: string) {
  const prefix = `${path.resolve(program)}#`;
  return servers().filter((server) => server.hidden && server.users.some((user) => user.startsWith(prefix)));
}

export function serverTitle(server: { name: string; port?: number }) {
  return server.port ? `${server.name} :${server.port}` : server.name;
}

function setMark(server: Server, change: Partial<ServerMark> = {}) {
  Object.assign(server, change);
  const { id, name, command, cwd, port, url, users } = server;
  const set = (option: string, value: string) => ["set-option", "-p", "-q", "-t", server.pane, option, value];
  runTMux([
    ...set(SERVER_OPTION, Buffer.from(JSON.stringify({ id, name, command, cwd, port, url, users })).toString("base64")), ";",
    ...set("@agents_command_id", `server-${id}`), ";",
    ...set("@agents_command_title", serverTitle(server)), ";",
    ...set("@agents_command_content_kind", "command"), ";",
    ...set("@agents_command_cwd", cwd), ";",
    ...set("@agents_command_launch", launchLine(server)),
  ]);
}

const launchLine = ({ cwd, command }: { cwd: string; command: string }) => `cd ${shellQuote(cwd)} && ${command}`;

function processesUnder(pids: number[], table: ProcessTable) {
  const all = new Set(pids);
  for (const pid of all) for (const child of table.children.get(pid) || []) all.add(child);
  return all;
}

/** Whether a program holds the pane's terminal, rather than a shell at its prompt: one with no
 *  script or command of its own (`-zsh`, `/bin/zsh -l`; `bash dev.sh` is a program). The shell need
 *  not be the pane's own process, and helpers it keeps in the background are none of it. */
export function runs(server: { pid: number }, table = processTable()) {
  const pane = table.byPid.get(server.pid);
  if (!pane || pane.tpgid <= 0) return false;
  const front = table.byPid.get(pane.tpgid);
  return !front || !isShell(front) || front.args.split(/\s+/).slice(1).some((word) => word === "-c" || !word.startsWith("-"));
}

export interface Socket { pid: number; command: string; local: number; remote?: number }

export function parseSockets(text: string): Socket[] {
  const sockets: Socket[] = [];
  let pid = 0;
  let command = "";
  for (const line of text.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "c") command = line.slice(1);
    else if (line[0] === "n") {
      const match = /:(\d+)(?:->.*:(\d+))?$/.exec(line);
      if (match) sockets.push({ pid, command, local: Number(match[1]), ...(match[2] ? { remote: Number(match[2]) } : {}) });
    }
  }
  return sockets;
}

/** TCP sockets as lsof lists them (exit status 1 is "none"); undefined where it cannot run. */
function sockets(...filter: string[]): Socket[] | undefined {
  for (const lsof of ["lsof", "/usr/sbin/lsof"]) {
    const result = spawnSync(lsof, ["-nP", "-a", ...filter, "-Fpcn"], { encoding: "utf8", timeout: 10_000 });
    if (!result.error) return parseSockets(result.stdout);
  }
  return undefined;
}

function answers(port: number) {
  const tryHost = (host: string) => new Promise<boolean>((resolve) => {
    const client = net.createConnection({ host, port });
    const done = (value: boolean) => { client.destroy(); resolve(value); };
    client.setTimeout(500, () => done(false)).on("connect", () => done(true)).on("error", () => done(false));
  });
  return Promise.all(["127.0.0.1", "::1"].map(tryHost)).then((found) => found.some(Boolean));
}

function screen(pane: string, lines = 80) {
  const text = runTMux(["capture-pane", "-p", "-J", "-t", pane, "-S", `-${Math.max(lines, 200)}`]) || "";
  return text.split("\n").slice(-lines).join("\n");
}

/** The address a server says it answers on, among the ports its programs listen to: a dev server
 *  often holds more than one (a debugger's, a reload socket's). */
export function serverAddress(log: string, ports: number[]) {
  const said = [...log.matchAll(/(https?):\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)/g)]
    .map(([, scheme, port]) => ({ port: Number(port), url: `${scheme}://localhost:${port}` }))
    .find(({ port }) => ports.includes(port));
  if (said) return said;
  return ports.length ? { port: ports[0], url: `http://localhost:${ports[0]}` } : undefined;
}

/** Finds the port a running server took, once it listens, and names its tab by it. */
function learnPort(server: Server, table = processTable()) {
  const pids = [...processesUnder([server.pid], table)];
  const ports = [...new Set((sockets("-iTCP", "-sTCP:LISTEN", "-p", pids.join(",")) || []).map((socket) => socket.local))].sort((a, b) => a - b);
  // The port asked for is the server's, whatever else it listens to.
  const address = serverAddress(screen(server.pane, 200), server.port && ports.includes(server.port) ? [server.port] : ports);
  if (address && (address.port !== server.port || address.url !== server.url)) setMark(server, address);
  return Boolean(address);
}

function callerOf(command: CommandOf<"agent-serve">): Caller {
  const pane = paneIDFromRef(resolveLocalSourcePane(command.params, "agents serve")) as string;
  const facts = runTMux(["display-message", "-p", "-t", pane, `#{${HIDDEN_OPTION}}\t#{@agents_program}\t#{@agents_task}\t#{@agents_uuid}`]);
  if (facts === undefined) failIfTMuxUnreachable("agents serve");
  const [hidden, program, task, uuid] = (facts || "").split("\t");
  const home = hidden === "1";
  // A pane beside a coordinator has its session's project too: only a thread or the home has a record.
  if (program && task) return { pane, key: threadKey(program, task), program: path.resolve(program), task, home };
  return { pane, key: uuid || pane, home };
}

/** Whether a user of a server is still there to need it: a thread that is open, an agent whose
 *  pane is. */
function stillThere(key: string) {
  const at = key.lastIndexOf("#");
  if (at > 0) {
    const [program, task] = [key.slice(0, at), key.slice(at + 1)];
    if (task === COORDINATOR_TASK) return fs.existsSync(program);
    const meta = readJSON<TaskMeta | undefined>(taskPaths(program, task).meta, undefined);
    return Boolean(meta && !meta.resolved);
  }
  const listing = runTMux(["list-panes", "-a", "-F", "#{pane_id}\t#{@agents_uuid}"]) || "";
  return listing.split("\n").some((line) => line.split("\t").includes(key));
}

/** The pane that shows the caller's page: the thread's own, else the project's Threads tab, where
 *  the user reads it; the coordinator's own page. */
export function pagePane(caller: Pick<Caller, "program" | "task">, listing = runTMux(["list-panes", "-a", "-F", "#{pane_id}\t#{session_name}\t#{@agents_view}"]) || "") {
  const pages = listing.split("\n").flatMap((line) => {
    const [pane, session, view] = line.split("\t");
    const url = session?.startsWith("_agents_") ? undefined : viewURL(view);
    let parsed: URL | undefined;
    try { parsed = url ? new URL(url) : undefined; } catch { /* no address */ }
    if (!parsed) return [];
    // A project's tab is `agents-next-threads:<program>`, whichever of its pages it shows.
    const tab = parsed.protocol === "agents-next-threads:";
    const program = tab ? decodeURIComponent(parsed.pathname) : parsed.searchParams.get("program");
    if (path.resolve(program || "/") !== caller.program) return [];
    const page = tab ? "threads" : parsed.protocol === "agents-page:" ? parsed.searchParams.get("page") : undefined;
    return page ? [{ pane, page, task: parsed.searchParams.get("task") || COORDINATOR_TASK }] : [];
  });
  const own = pages.find((entry) => entry.page !== "threads" && entry.task === caller.task);
  return (own ?? (caller.task === COORDINATOR_TASK ? undefined : pages.find((entry) => entry.page === "threads")))?.pane;
}

/** Asks the app without failing: undefined when it does not run or does not answer. */
async function askApp(method: string): Promise<CommandResponse | undefined> {
  const socket = socketPath();
  if (!fs.existsSync(socket)) return undefined;
  try {
    const token = process.env.AGENTS_APP_TOKEN || fs.readFileSync(tokenPath(), "utf8").trim();
    return JSON.parse(await sendRequest(socket, { id: requestID("serve"), method, params: { token } }, 5_000));
  } catch { return undefined; }
}

/** A tab behind the pane the user sees of the caller, or a window of the agents' home. */
async function newPane(caller: Caller, name: string, cwd: string) {
  const running = Boolean(await askApp("app.state"));
  const behind = caller.home ? pagePane(caller) : caller.pane;
  if (running && behind) {
    const socket = socketPath();
    const token = readToken(socket);
    const controls = assertOK(await requestAppControl(socket, token, "control.list", { context: "focused-pane" }, "cli"), "controls list");
    const made = await createPaneThroughApp(socket, token, controls, "pane.new-tab", { id: "pane.new-tab", pane: localPaneRef(behind), background: "true" });
    return paneIDFromRef(made.newPane) as string;
  }
  if (!caller.home) {
    fail(2, "noApp", "Agents Next is not running here, so there is no tab to show a server in. Run it yourself, as you would anywhere else.");
  }
  const pane = startOrFail(() => runTMuxStart(["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", `=${ensureHome(caller.program!)}:`, "-n", name, "-c", cwd], "tmux new-window (a server in the agents' home)"));
  // The identity the app gives a pane it makes: a tab's place is kept by it once this is linked in.
  runTMux(["set-option", "-p", "-t", pane, "@agents_uuid", crypto.randomUUID().toLowerCase()]);
  return pane;
}

/** Types the command at the shell's prompt, so its folder's environment is the user's own and its
 *  output and a prompt stay when it ends. */
async function typeCommand(server: Server) {
  const deadline = Date.now() + spawnTimeoutMs();
  let stillSince = Date.now();
  let last: string | undefined;
  for (;;) {
    const shell = paneShellState(server.pane, Date.now() - stillSince);
    if (shell.state === "prompt") break;
    if (shell.screen !== last) { last = shell.screen; stillSince = Date.now(); }
    if (Date.now() > deadline) return false;
    await sleep(100);
  }
  runTMuxRequired(["send-keys", "-t", server.pane, "-l", launchLine(server)], "tmux send-keys");
  runTMuxRequired(["send-keys", "-t", server.pane, "Enter"], "tmux send-keys");
  return true;
}

/** Waits until the server listens, ends, or has run `seconds` without listening (a watch command,
 *  or a server that builds first). */
async function waitUntilUp(server: Server, port: number | undefined, seconds: number) {
  const started = Date.now();
  let ran = false;
  let quiet = 0;
  while (Date.now() - started < seconds * 1000) {
    await sleep(300);
    const table = processTable();
    if (runs(server, table)) { ran = true; quiet = 0; } else quiet += 1;
    if (quiet >= 2 && (ran || Date.now() - started > 2_000)) return "ended";
    if (!ran) continue;
    if (port !== undefined ? await answers(port) : learnPort(server, table)) {
      if (port !== undefined) { learnPort(server, table); if (!server.url) setMark(server, { port, url: `http://localhost:${port}` }); }
      return "up";
    }
  }
  return "waiting";
}

function describe(server: Server, caller: Caller, more: Record<string, unknown> = {}) {
  return {
    name: server.name,
    ...(server.url ? { url: server.url, port: server.port } : {}),
    pane: localPaneRef(server.pane),
    // A thread names its server in its post: the link shows it wherever it runs.
    ...(caller.home ? { link: `[${serverTitle(server)}](${SERVER_LINK}${server.id})` } : {}),
    where: server.hidden ? "in no tab, as the user's page is closed: `link` opens one" : "in a tab the user can open",
    ...more,
  };
}

const within = (inner: string, outer: string) => inner === outer || inner.startsWith(`${outer}/`);
const real = (folder: string) => { try { return fs.realpathSync(folder); } catch { return path.resolve(folder); } };

/** Another program on the port: one of this folder is the server asked for, any other a clash. */
function onPort(port: number, cwd: string) {
  const listener = (sockets(`-iTCP:${port}`, "-sTCP:LISTEN") || [])[0];
  if (!listener) return undefined;
  const table = processTable();
  const server = servers().find((entry) => processesUnder([entry.pid], table).has(listener.pid));
  const result = spawnSync("lsof", ["-a", "-p", String(listener.pid), "-d", "cwd", "-Fn"], { encoding: "utf8", timeout: 10_000 });
  const folder = server?.cwd ?? /^n(.+)$/m.exec(result.stdout || "")?.[1];
  const same = Boolean(folder && (within(real(folder), real(cwd)) || within(real(cwd), real(folder))) && real(folder) !== "/");
  return { listener, server, folder, same };
}

async function start(command: CommandOf<"agent-serve">, caller: Caller) {
  const { params } = command;
  const cwd = path.resolve(params.cwd || process.cwd());
  if (!fs.existsSync(cwd)) fail(2, "folderUnavailable", `No folder ${cwd}.`);
  const text = command.text.trim();
  const port = params.port === undefined ? undefined : Number(params.port);
  const joined = (server: Server) => { if (!server.users.includes(caller.key)) setMark(server, { users: [...server.users, caller.key] }); };

  const here = servers().filter((server) => real(server.cwd) === real(cwd));
  let server = here.find((entry) => entry.command === text) ?? (params.name ? here.find((entry) => entry.name === params.name) : undefined);
  if (server && runs(server)) {
    learnPort(server);
    joined(server);
    return describe(server, caller, { reused: true, ...(server.command !== text ? { command: server.command } : {}) });
  }
  if (port !== undefined) {
    const taken = onPort(port, cwd);
    if (taken?.same && taken.server) {
      joined(taken.server);
      return describe(taken.server, caller, { reused: true, command: taken.server.command });
    }
    const who = taken && `${taken.listener.command} (pid ${taken.listener.pid}${taken.folder ? `, in ${taken.folder}` : ""})`;
    if (taken?.same) return { reused: true, url: `http://localhost:${port}`, port, runs: `${who}, which you did not start with agents serve` };
    if (taken) fail(1, "portTaken", `Port ${port} is taken by ${who}, not this folder's server. Leave it running and use another port.`);
  }

  const made = !server;
  if (server) setMark(server, { command: text, port, url: undefined, users: [...new Set([...server.users, caller.key])] });
  else {
    const name = String(params.name || path.basename(cwd));
    const pane = await newPane(caller, name, cwd);
    const [window, pid] = (runTMux(["display-message", "-p", "-t", pane, "#{window_id}\t#{pane_pid}"]) || "").split("\t");
    server = { id: crypto.randomBytes(5).toString("hex"), name, command: text, cwd, port, users: [caller.key], pane, window, pid: Number(pid), hidden: false };
    setMark(server);
    server.hidden = servers().find((entry) => entry.pane === pane)?.hidden ?? false;
  }
  const typed = await typeCommand(server);
  const state = typed ? await waitUntilUp(server, port, Number(params.wait) || (port === undefined ? 10 : 30)) : "ended";
  if (state === "ended") {
    const log = screen(server.pane, 40).trim();
    if (made) closePane(server);
    fail(1, "serverEnded", typed ? `The server ended as it started: ${text}` : "The new tab's shell never came to its prompt.", { log });
  }
  return describe(server, caller, state === "waiting" ? { note: `It runs, but nothing listens yet. Read its output with agents serve --log ${shellQuote(server.name)}.` } : {});
}

/**
 * What shows that somebody other than its agents uses a server: its tab is in front in its place (it
 * opens behind, so the user chose it) or the pane the user is in, a page of the app shows it, or a program that is none of `mine` is connected to it. A page read
 * and left open in a browser may hold no connection, so an address the user was given counts too
 * (`given`), and what cannot be looked up counts as use: a server is closed only when it is known
 * to be nobody's.
 */
export async function serverUse(server: Server, mine: number[], { given = false, state = () => askApp("app.state") } = {}): Promise<string[]> {
  const reasons: string[] = [];
  type Shown = { sessions?: Array<{ workspaces?: Array<{ panes?: Array<{ ref: string; isFocused?: boolean }> }> }> };
  const shown = (await state())?.result as Shown | undefined;
  const panes = (shown?.sessions || []).flatMap((session) => session.workspaces || []).flatMap((workspace) => workspace.panes || []);
  const uuid = runTMux(["display-message", "-p", "-t", server.pane, "#{@agents_uuid}"]);
  const inFront = (runTMux(["list-panes", "-a", "-F", "#{@agents_tab_shown}"]) || "").split("\n");
  if ((uuid && inFront.includes(uuid)) || panes.some((pane) => pane.isFocused && paneIDFromRef(pane.ref) === server.pane)) reasons.push("the user has its tab in front");
  if (!server.port) return reasons;
  const views = runTMux(["list-panes", "-a", "-F", "#{@agents_view}"]) || "";
  if (views.split("\n").some((view) => new RegExp(`^https?://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${server.port}(/|$)`).test(viewURL(view) || ""))) reasons.push("a page in the app shows it");
  const connected = sockets(`-iTCP:${server.port}`, "-sTCP:ESTABLISHED");
  if (!connected) reasons.push("who is connected to it cannot be told here");
  const own = processesUnder([server.pid, ...mine], processTable());
  const others = new Set((connected || []).filter((socket) => socket.remote === server.port && !own.has(socket.pid)).map((socket) => socket.command));
  if (others.size) reasons.push(`${[...others].join(", ")} is connected to it`);
  if (given) reasons.push("the user was given its address in a post");
  return reasons;
}

/** Whether a post of the thread (or the coordinator) gave the user the server's address or link. */
function wasGiven(server: Server, program: string | undefined, task: string | undefined) {
  if (!program || !task) return false;
  const posts = shownPosts(readRecord(recordDir(program, task === COORDINATOR_TASK ? undefined : task)));
  const address = server.port ? new RegExp(`:${server.port}(?!\\d)`) : undefined;
  return posts.some((post) => post.text.includes(`${SERVER_LINK}${server.id}`) || address?.test(post.text));
}

function closePane(server: Server) {
  // A tab whose neighbours are tabs of its own place keeps the place: only its program ends.
  const uuid = runTMux(["display-message", "-p", "-t", server.pane, "#{@agents_uuid}"]);
  const tabs = (runTMux(["list-panes", "-a", "-F", "#{@agents_tab_of}"]) || "").split("\n");
  if (!uuid || !tabs.includes(uuid)) { runTMux(["kill-pane", "-t", server.pane]); return; }
  for (const option of [SERVER_OPTION, ...["id", "title", "content_kind", "cwd", "launch"].map((name) => `@agents_command_${name}`)]) {
    runTMux(["set-option", "-p", "-u", "-q", "-t", server.pane, option]);
  }
}

async function stopServer(server: Server) {
  if (runs(server)) {
    runTMux(["send-keys", "-t", server.pane, "C-c"]);
    for (let tries = 0; tries < 20 && runs(server); tries += 1) await sleep(150);
  }
  closePane(server);
}

/** Lets a caller go of a server: stopped when nobody else needs or uses it, else left with why. */
async function release(server: Server, key: string, { mine = [] as number[], given = false, force = false } = {}) {
  const others = server.users.filter((user) => user !== key && stillThere(user));
  if (!force) {
    const reasons = [
      ...(others.length ? [`${others.map((user) => user.split("#").at(-1)).join(", ")} uses it too`] : []),
      ...await serverUse(server, mine, { given }),
    ];
    if (others.length) setMark(server, { users: others });
    if (reasons.length) return { name: server.name, ...(server.url ? { url: server.url } : {}), kept: reasons.join("; ") };
  }
  await stopServer(server);
  return { name: server.name, stopped: true };
}

/**
 * The servers of a thread that is resolved: stopped, but for those in use. When the user resolved
 * it, an address they were given long ago does not hold a server; when its coordinator did, it
 * does, and the coordinator says so.
 */
export async function releaseThreadServers(program: string, task: string, by: "user" | "agent") {
  const key = threadKey(program, task);
  const own = servers().filter((server) => server.users.includes(key));
  const mine = own.map((server) => server.pid);
  const outcomes = [];
  for (const server of own) outcomes.push(await release(server, key, { mine, given: by === "agent" && wasGiven(server, program, task) }));
  return outcomes.length ? outcomes : undefined;
}

function named(wanted: string, caller: Caller) {
  const word = wanted.replace(/^local:/, "");
  const all = servers().filter((server) => server.name === word || server.pane === word || server.id === word || serverTitle(server) === word || String(server.port) === word);
  const own = all.filter((server) => server.users.includes(caller.key));
  const found = own.length ? own : all;
  if (found.length === 1) return found[0];
  const known = servers().map((server) => `${serverTitle(server)} (${localPaneRef(server.pane)})`).join(", ");
  if (found.length === 0) fail(2, "serverUnavailable", `No server '${wanted}'. ${known ? `Running: ${known}.` : "None runs."}`);
  fail(2, "serverAmbiguous", `More than one server is '${wanted}'; name it by its pane: ${known}.`);
}

export async function runAgentServe(command: CommandOf<"agent-serve">): Promise<CommandResponse> {
  const { params } = command;
  const caller = callerOf(command);
  const answer = (result: unknown): CommandResponse => ({ id: requestID("cli"), ok: true, result });
  if (params.list) {
    const table = processTable();
    return answer({ servers: servers().map((server) => {
      const running = runs(server, table);
      if (running) learnPort(server, table);
      return { ...describe(server, caller), cwd: server.cwd, command: server.command, running, yours: server.users.includes(caller.key) };
    }) });
  }
  if (params.log !== undefined) {
    const server = named(String(params.log), caller);
    const running = runs(server);
    if (running) learnPort(server);
    return answer({ ...describe(server, caller), running, log: screen(server.pane, Number(params.lines) || 80).trim() });
  }
  if (params.stop !== undefined) {
    const server = named(String(params.stop), caller);
    if (!server.users.includes(caller.key) && !params.force) {
      fail(2, "notYours", `Another agent started ${serverTitle(server)}; it stops it. Only when the user asked you to: --force.`);
    }
    const shells = (runTMux(["display-message", "-p", "-t", caller.pane, "#{pane_pid}"]) || "").split("\n").map(Number);
    const mine = [...shells, ...servers().filter((entry) => entry.users.includes(caller.key)).map((entry) => entry.pid)];
    const outcome = await release(server, caller.key, { mine, given: wasGiven(server, caller.program, caller.task), force: Boolean(params.force) });
    return answer({ ...outcome, ...("kept" in outcome ? { next: "It was left running. Say so to the user; stop it with --force only when they ask." } : {}) });
  }
  return answer(await start(command, caller));
}

/** `agents server-window --id <id>` (a server's link in a post): where the app finds it. */
export function runServerWindow(args: string[]): CommandResponse {
  const at = args.indexOf("--id");
  const id = at < 0 ? undefined : args[at + 1];
  if (!id) fail(64, "usage", "agents server-window --id <id>");
  const server = servers().find((entry) => entry.id === id);
  if (!server) fail(2, "serverUnavailable", "This server is not running any more.");
  return { id: requestID("cli"), ok: true, result: { window: server.window, pane: server.pane } };
}
