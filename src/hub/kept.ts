// The hub Agents Next keeps going for the devices added in it (Settings › Access): on while one has a key or a
// link waits to be opened, off when there is neither. `agents hub keep` brings it to that, whoever asks and
// however often; the hub ends by itself. Like a supervisor it is a process of its own, so it outlives the
// app. Nothing here runs before the user has added a first device: `kept.json` is made then.
//
// It listens on loopback, and Tailscale's HTTPS address leads to it (tailscale.ts). A hub the user started
// in a terminal is theirs: it is left alone.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { appControlArgv, appControlVersion } from "../app-control/self.js";
import { listProjects } from "../app-control/project-list.js";
import { supervisorEnvironment } from "../app-control/supervisor-control.js";
import { processIdentity } from "../app-control/watch.js";
import { cannotProve } from "../approvals/proof.js";
import { getProgramsDir } from "../paths.js";
import { HUB_PORT } from "./address.js";
import { Clients, hubFolder, INVITED_MS } from "./clients.js";
import { FolderProject } from "./project.js";
import { startHub } from "./server.js";
import { addressOf, Tailscale, type Problem } from "./tailscale.js";

/** Where a kept hub is, and what was set up for it. */
interface Kept { port: number; name: string; https: number; url: string; /** The address is ours to take down. */ made: boolean }
/** The hub that runs here, as it wrote itself down. */
export interface Serving { url: string; pid: number; kept?: boolean; version?: string }
export type HubProblem = Problem | { code: "by-hand" | "port" | "stopped"; message: string; url?: string };
export interface HubState { state: "off" | "running" | "by-hand"; problem?: HubProblem }

/** How often a kept hub looks whether it is still wanted, and how long it waits when it is not. */
const LOOK_MS = 5000;
const UNWANTED_MS = 30_000;
/** How long a hub may take to start, or to end. */
const START_MS = 10_000;
/** The records are looked at this seldom while nobody has a page open: the app looks after its agents. */
const ALONE_MS = 10_000;

const keptFile = () => path.join(hubFolder(), "kept.json");
const servingFile = () => path.join(hubFolder(), "serving.json");
const logFile = () => path.join(hubFolder(), "hub.log");

function read<T>(file: string): T | undefined {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; } catch { return undefined; }
}

function write(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/** The hub that runs here now. A pid left behind by one that died may be any other process by now. */
export function serving(): Serving | undefined {
  const found = read<Serving>(servingFile());
  return found?.pid && processIdentity(found.pid)?.command.includes("hub serve") ? found : undefined;
}

/** Notes this process as the hub that runs here; answers what takes the note away again. */
export function noteServing(url: string, more: Partial<Serving> = {}): () => void {
  write(servingFile(), { url, pid: process.pid, ...more });
  return () => { if (read<Serving>(servingFile())?.pid === process.pid) fs.rmSync(servingFile(), { force: true }); };
}

/** Where devices reach the hub of this computer, whether it runs now or not. */
export const reachedAt = (): string | undefined => serving()?.url ?? read<Kept>(keptFile())?.url;

const isWanted = (clients: Clients) => clients.list().length > 0 || clients.invited().length > 0;

/** What the hub runs for its clients is the user's, not that of the pane or command it was started in. */
export function forgetCaller(): void {
  for (const name of ["AGENTS_APP_AGENT_UUID", "AGENTS_APP_TMUX_PANE_ID", "AGENTS_USER_ACT", "AGENTS_USER_ACT_SOCKET", "TMUX_PANE"]) delete process.env[name];
}

/** Every project of this computer that is not archived, as they come and go. */
class AllProjects {
  private readonly made = new Map<string, FolderProject>();

  constructor(private readonly clients: Clients) { this.look(); }

  readonly now = () => [...this.made.values()];

  look(): void {
    const listed = listProjects(getProgramsDir());
    const wanted = new Set(listed.filter((project) => !project.archived).map((project) => project.program));
    for (const [program, project] of this.made) if (!wanted.has(program)) { project.close(); this.made.delete(program); }
    listed.forEach(({ program }, position) => {
      if (wanted.has(program) && !this.made.has(program)) this.made.set(program, new FolderProject(program, { position, clients: this.clients, aloneMs: ALONE_MS }));
    });
  }
}

/** `agents hub serve --kept`: the hub itself. */
export async function serveKept(): Promise<never> {
  const kept = read<Kept>(keptFile());
  if (!kept) process.exit(0);
  forgetCaller();
  const clients = new Clients();
  const projects = new AllProjects(clients);
  const hub = await startHub({ projects: projects.now, clients, address: "127.0.0.1", port: kept.port, at: () => read<Kept>(keptFile())?.url, terminal: cannotProve() === undefined }).catch((error: NodeJS.ErrnoException) => {
    console.error(error.code === "EADDRINUSE" ? `Another program uses port ${kept.port} on this computer.` : error.message);
    process.exit(75);
  });
  const forget = noteServing(kept.url, { kept: true, version: appControlVersion() });
  const end = () => { forget(); hub.close(); process.exit(0); };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, end);
  let wantedAt = Date.now();
  const unwantedMs = Number(process.env.AGENTS_HUB_UNWANTED_MS) || UNWANTED_MS;
  const looking = setInterval(() => {
    // Another hub was started, by hand or of a newer version: this one gives way.
    if (read<Serving>(servingFile())?.pid !== process.pid) { end(); return; }
    try { projects.look(); } catch { /* a folder that could not be read now: the next look */ }
    if (isWanted(clients)) wantedAt = Date.now();
    else if (Date.now() - wantedAt >= unwantedMs) {
      clearInterval(looking);
      void takeDown().finally(end);
    }
  }, LOOK_MS);
  return new Promise<never>(() => { /* until it is not wanted, or a signal */ });
}

/** Ends what was set up for the kept hub, and only that. */
async function takeDown(tailscale = new Tailscale()): Promise<void> {
  const kept = read<Kept>(keptFile());
  if (!kept) return;
  if (kept.made) await tailscale.end(kept.name, kept.https, kept.port);
  fs.rmSync(keptFile(), { force: true });
}

function startDetached(): { ended: () => boolean } {
  fs.mkdirSync(hubFolder(), { recursive: true, mode: 0o700 });
  const log = fs.openSync(logFile(), "w", 0o600);
  const [command, ...words] = appControlArgv();
  const { AGENTS_USER_ACT: _act, AGENTS_USER_ACT_SOCKET: _socket, ...env } = supervisorEnvironment();
  const child = spawn(command, [...words, "hub", "serve", "--kept"], { detached: true, stdio: ["ignore", log, log], env });
  fs.closeSync(log);
  let ended = false;
  child.on("exit", () => { ended = true; });
  child.on("error", () => { ended = true; });
  child.unref();
  return { ended: () => ended };
}

async function until(done: () => boolean, forMs: number): Promise<boolean> {
  for (const from = Date.now(); Date.now() - from < forMs;) {
    if (done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return done();
}

export interface KeepOptions { tailscale?: Tailscale; clients?: Clients; start?: () => { ended: () => boolean } }

/** Has the hub run when a device may come, and not when none may; says how it stands. */
export async function keepHub({ tailscale = new Tailscale(), clients = new Clients(), start = startDetached }: KeepOptions = {}): Promise<HubState> {
  const runs = serving();
  if (runs && !runs.kept) return { state: "by-hand" };
  const kept = read<Kept>(keptFile());
  if (!kept) return { state: "off" };
  if (!isWanted(clients)) {
    // One that runs ends what it is for by itself, a little later: a device may be added again at once.
    if (!runs) await takeDown(tailscale);
    return { state: "off" };
  }
  if (runs?.version !== appControlVersion()) {
    if (runs) {
      try { process.kill(runs.pid, "SIGTERM"); } catch { /* gone already */ }
      await until(() => serving()?.pid !== runs.pid, START_MS);
    }
    const child = start();
    const up = () => serving()?.kept === true;
    await until(() => up() || child.ended(), START_MS);
    // Two that started one at once: the other's is as good.
    if (!up()) return { state: "off", problem: { code: "stopped", message: lastWords() ?? "The project server did not start." } };
  }
  const problem = await reach(kept, tailscale);
  return { state: "running", ...(problem ? { problem } : {}) };
}

function lastWords(): string | undefined {
  try { return fs.readFileSync(logFile(), "utf8").trim().split("\n").at(-1)?.slice(0, 300) || undefined; } catch { return undefined; }
}

/** Whether devices reach the kept hub at its address, which is set up again when it has gone. */
async function reach(kept: Kept, tailscale: Tailscale): Promise<HubProblem | undefined> {
  const found = await tailscale.name();
  if ("problem" in found) return found.problem;
  const { ours } = await tailscale.ports(found.name, kept.port);
  if (ours !== undefined) {
    if (found.name !== kept.name || ours !== kept.https) write(keptFile(), { ...kept, name: found.name, https: ours, url: addressOf(found.name, ours) });
    return undefined;
  }
  // The same address as before: a browser's key belongs to it.
  const failed = await tailscale.serve(kept.https, kept.port);
  if (failed) return failed;
  write(keptFile(), { ...kept, name: found.name, url: addressOf(found.name, kept.https), made: true });
  return undefined;
}

async function freePort(): Promise<number | undefined> {
  for (let port = HUB_PORT; port < HUB_PORT + 20; port += 1) {
    const free = await new Promise<boolean>((resolve) => {
      const probe = net.createServer();
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
    if (free) return port;
  }
  return undefined;
}

export type Invited = { id: string; link: string; until: string } | { problem: HubProblem } | { setUp: { address: string } };

/** A link for a device of the user's, on a hub that runs. The first one has this computer get an address
 *  on the tailnet, which the user is asked about before: `setUp` answers what, and `mayGetAddress` is
 *  their yes. */
export async function inviteDevice({ projects, approve, mayGetAddress, linkTo, ...options }: KeepOptions & { projects?: string[]; approve?: boolean; mayGetAddress: boolean; linkTo: (url: string, invitation: string) => string }): Promise<Invited> {
  const { tailscale = new Tailscale(), clients = new Clients() } = options;
  const runs = serving();
  if (runs && !runs.kept) return { problem: { code: "by-hand", message: "A project server started in a terminal runs on this computer. Stop it there to add devices here." } };
  if (!read<Kept>(keptFile())) {
    const found = await tailscale.name();
    if ("problem" in found) return found;
    const port = await freePort();
    if (port === undefined) return { problem: { code: "port", message: `Other programs use the ports from ${HUB_PORT} on this computer.` } };
    const { ours, free } = await tailscale.ports(found.name, port);
    const https = ours ?? free;
    if (https === undefined) return { problem: { code: "failed", message: "Tailscale has no address free on this computer: other programs use them all." } };
    if (ours === undefined) {
      if (!mayGetAddress) return { setUp: { address: addressOf(found.name, https) } };
      const failed = await tailscale.serve(https, port);
      if (failed) return { problem: failed };
    }
    write(keptFile(), { port, name: found.name, https, url: addressOf(found.name, https), made: ours === undefined } satisfies Kept);
  }
  const now = Date.now();
  const invitation = clients.invite("New device", now, { asks: true, ...(projects ? { projects } : {}), ...(approve ? { approve } : {}) });
  const id = invitation.slice(0, invitation.indexOf("."));
  const { problem } = await keepHub({ ...options, tailscale, clients });
  if (problem) { clients.remove(id); return { problem }; }
  return { id, link: linkTo(read<Kept>(keptFile())!.url, invitation), until: new Date(now + INVITED_MS).toISOString() };
}
