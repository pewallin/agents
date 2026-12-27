// Owns the agents' processes for an app that has no terminal: starts them, shares one between the
// sessions that can, and ends them. An app that runs agents its own way uses the recipes and AcpPeer.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkAgent, findProgram, runner } from "./find.ts";
import { AcpPeer } from "./peer.ts";
import { prepare } from "./prepare.ts";
import { claude } from "./agents/claude.ts";
import { codex } from "./agents/codex.ts";
import { type AgentCheck, type AgentKind, type JsonObject, type Message, Problem, type Recipe, type Setup, type Unmet } from "./types.ts";
import { type Limits, LIMITS, Session } from "./session.ts";

export const KINDS: Record<string, AgentKind> = { claude, codex };

export interface HostOptions {
  /** The app's name, a slug. */
  app: string;
  /** A folder of the app's own. */
  stateDir: string;
  /** Agents beyond Claude and Codex, or others in their place (tests: a fake one). */
  kinds?: Record<string, AgentKind>;
  /** Per agent: another executable, another adapter command, more environment (a service's sign-in key). */
  agents?: Record<string, AgentOptions>;
  /** How long to wait for an agent that may never answer. */
  limits?: Partial<Limits>;
  /**
   * An agent that does not say which tools it has is tried before it runs locked, once for each version
   * (proof.ts). False leaves that out: for the trial itself, and for tests.
   */
  proveLock?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Raw ACP, both ways. */
  onWire?(agent: string, direction: "in" | "out", message: Message): void;
}

export interface AgentOptions {
  program?: string;
  adapter?: string[];
  /** As a function it is asked for each new session, so that a key made or changed later is used. */
  env?: Record<string, string> | (() => Record<string, string>);
}

export interface OpenOptions {
  agent: string;
  cwd: string;
  setup: Setup;
  /** The agent's own id of a session to go on with. */
  resume?: string;
  /**
   * Answers a question for permission: the id of the option chosen, or null to refuse. The package
   * never answers yes by itself. Without this, and always in a locked session, it is refused.
   */
  onPermission?(params: any): Promise<string | null>;
}

interface Running {
  peer: AcpPeer;
  child: ChildProcess;
  sessions: Map<string, Session>;
  initialized: Promise<any>;
  idle?: NodeJS.Timeout;
  kill(why: Problem): void;
}

type Held = { held: boolean; why?: string };

export class AgentHost {
  private readonly options: HostOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly running = new Map<string, Running>();
  private readonly prepared = new Set<string>();
  private readonly trials = new Map<string, Promise<Held>>();
  private readonly limits: Limits;

  constructor(options: HostOptions) {
    this.options = options;
    this.env = options.env ?? process.env;
    this.limits = { ...LIMITS, ...options.limits };
  }

  get agents(): string[] {
    return Object.keys({ ...KINDS, ...this.options.kinds });
  }

  /** Whether `agent` can be used here for `setup`. Spends no quota. */
  async check(agent: string, setup: Setup = {}): Promise<AgentCheck> {
    const kind = this.kind(agent);
    const own = this.options.agents?.[agent] ?? {};
    const program = own.program ?? findProgram(kind.program, this.env);
    if (!program) return checkAgent(kind, { base: this.env, stateDir: this.options.stateDir });
    // Asked the way the session will run: a locked Codex has a folder of its own.
    const recipe = this.recipe(agent, setup, process.cwd());
    this.prepare(recipe);
    return checkAgent(kind, { program, base: this.env, env: recipe.env, stateDir: this.options.stateDir });
  }

  /** What would be run, without running it: `refused` and `unmet` are known here. */
  recipe(agent: string, setup: Setup, cwd: string): Recipe {
    const kind = this.kind(agent);
    const { program, adapter, env } = this.installed(agent);
    const recipe = kind.recipe(setup, {
      app: this.options.app,
      stateDir: this.options.stateDir,
      cwd,
      home: this.env.HOME ?? homedir(),
      program,
      adapter,
      env: { ...this.env, ...env },
    });
    // With another key it is another process: the one that runs has the old one.
    return { ...recipe, env: { ...env, ...recipe.env }, processKey: hash([recipe.processKey, env]) };
  }

  /**
   * Whether this agent, in the version installed now, keeps the lock. An agent that says which tools it
   * has is watched while it runs instead. Another is tried against a pretend model, which takes some
   * seconds and no quota, and the outcome is kept for that version. open() does this by itself; an app
   * can do it first, when it starts.
   */
  async proveLock(agent: string, setup: Setup): Promise<Held> {
    const kind = this.kind(agent);
    const web = setup.lock?.web ?? false;
    if (kind.toolsSaid || this.options.proveLock === false) return { held: true };
    if (!kind.proof) return { held: false, why: `${kind.name} does not say which tools it has, and there is no way to try it.` };
    const { program, adapter } = this.installed(agent);
    const recipe = this.recipe(agent, { lock: { web }, ...(setup.model && { model: setup.model }) }, "/");
    const catalog = kind.proof.models?.(recipe);
    const [version] = (await runner(program, this.env)(["--version"], {})).stdout.trim().split("\n");
    const key = hash([kind.id, version, adapterVersion(adapter), setup.model, web, recipe.env.CODEX_CONFIG, recipe.allowed, catalog]);
    const kept = this.lockTrials()[key];
    if (kept) return kept;
    const running = this.trials.get(key);
    if (running) return running;
    const trial = (async () => {
      const { tryLock } = await import("./proof.ts");
      const why = await tryLock({
        kind, program, adapter, web, folder: this.options.stateDir,
        ...(setup.model && { model: setup.model }), ...(catalog && { catalog }), ...(this.env.PATH && { path: this.env.PATH }),
      });
      const outcome: Held = why === undefined ? { held: true } : { held: false, why: `${kind.name} (${version}) cannot be held to this app's own tools: ${why}.` };
      writeFileSync(this.lockTrialsFile, `${JSON.stringify({ ...this.lockTrials(), [key]: { ...outcome, version, at: new Date().toISOString() } }, null, 2)}\n`);
      return outcome;
    })().finally(() => this.trials.delete(key));
    this.trials.set(key, trial);
    return trial;
  }

  private get lockTrialsFile(): string {
    return join(this.options.stateDir, "lock-trials.json");
  }

  private lockTrials(): Record<string, Held> {
    return existsSync(this.lockTrialsFile) ? JSON.parse(readFileSync(this.lockTrialsFile, "utf8")) : {};
  }

  async open(options: OpenOptions): Promise<Session> {
    const kind = this.kind(options.agent);
    const recipe = this.recipe(options.agent, options.setup, options.cwd);
    if (recipe.refused) throw new Problem("broke-lock", recipe.refused);
    this.prepare(recipe);
    if (options.setup.lock) {
      const { held, why } = await this.proveLock(options.agent, options.setup)
        .catch((error: Error): Held => ({ held: false, why: `The lock of ${kind.name} could not be tried: ${error.message}` }));
      if (!held) throw new Problem("broke-lock", why!);
    }
    const running = this.start(options.agent, recipe);
    let answer: any;
    try {
      await running.initialized;
      answer = options.resume
        ? await running.peer.request("session/resume", { ...recipe.session, sessionId: options.resume }, this.limits.open)
        : await running.peer.request("session/new", recipe.session, this.limits.open);
    } catch (error) {
      // One that does not even open a session is of no use, unless others are in the middle of theirs.
      if (error instanceof Problem && error.kind === "stopped" && !running.sessions.size) running.kill(error);
      this.idle(running);
      throw error;
    }
    const id: string = options.resume ?? answer.sessionId;
    const session = new Session({
      id,
      kind,
      peer: running.peer,
      unmet: [...recipe.unmet, ...choicesNotTaken(recipe.session, answer)],
      webAddresses: recipe.webAddresses,
      options: answer.configOptions ?? [],
      limits: this.limits,
      ...(recipe.allowed && { allowed: recipe.allowed }),
      onPermission: options.setup.lock ? undefined : options.onPermission,
      onClosed: () => { running.sessions.delete(id); this.idle(running); },
      kill: running.kill,
    });
    running.sessions.set(id, session);
    return session;
  }

  /**
   * Ends every agent process, and gives each up to 10 s to do it well. Their sessions stay with the
   * agents and can be resumed.
   */
  async close(): Promise<void> {
    await Promise.all([...this.running.values()].map(end));
  }

  /** Ends every agent process at once. */
  kill(): void {
    for (const running of [...this.running.values()]) running.kill(new Problem("stopped", "The agent was killed."));
  }

  private installed(agent: string): { program: string; adapter: string[]; env: Record<string, string> } {
    const kind = this.kind(agent);
    const own = this.options.agents?.[agent] ?? {};
    const program = own.program ?? findProgram(kind.program, this.env);
    if (!program) throw new Problem("missing", `${kind.name} is not installed on this computer.`);
    return {
      program,
      adapter: own.adapter ?? (kind.adapterPackage ? adapterCommand(kind) : []),
      env: (typeof own.env === "function" ? own.env() : own.env) ?? {},
    };
  }

  /** A process with no session is kept for a while, for the next one. */
  private idle(running: Running): void {
    clearTimeout(running.idle);
    if (!running.sessions.size) running.idle = setTimeout(() => { if (!running.sessions.size) void end(running); }, this.limits.idle * 1_000).unref();
  }

  private kind(agent: string): AgentKind {
    const kind = this.options.kinds?.[agent] ?? KINDS[agent];
    if (!kind) throw new Problem("failed", `No agent is called ${agent}.`);
    return kind;
  }

  private prepare(recipe: Recipe): void {
    const key = JSON.stringify(recipe.needs);
    if (this.prepared.has(key)) return;
    prepare(recipe.needs);
    this.prepared.add(key);
  }

  private start(agent: string, recipe: Recipe): Running {
    const there = this.running.get(recipe.processKey);
    if (there) {
      clearTimeout(there.idle);
      return there;
    }
    const [command, ...args] = recipe.command;
    const child = spawn(command!, args, {
      env: { ...this.env, ...recipe.env }, stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32", // A group of its own, so that all it started can be killed.
    });
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (text: string) => { stderr = (stderr + text).slice(-4_000); });
    const sessions = new Map<string, Session>();
    const peer = new AcpPeer(child.stdout!, child.stdin!, {
      onWire: (direction, message) => this.options.onWire?.(agent, direction, message),
      onNotification: (message) => { sessions.get(message.params?.sessionId)?.receive(message); },
      onRequest: (message) => message.method === "session/request_permission"
        ? sessions.get(message.params?.sessionId)?.permission(message.params) ?? Promise.resolve({ outcome: { outcome: "cancelled" } })
        : undefined,
      onEnd: () => { forget(); void end(running); },
    });
    // A process that is on its way out takes no new session.
    const forget = () => { if (this.running.get(recipe.processKey)?.child === child) this.running.delete(recipe.processKey); };
    const ended = (why: string) => {
      forget();
      peer.close(new Problem("stopped", [why, stderr.trim()].filter(Boolean).join("\n")));
    };
    child.on("error", (error) => ended(`The agent did not start: ${error.message}`));
    // What it leaves behind gets a moment to finish: Claude Code still writes when its adapter has ended.
    if (process.platform !== "win32") child.on("exit", () => setTimeout(() => killGroup(child.pid!), 3_000).unref());
    child.on("close", (code, signal) => ended(`The agent stopped (${signal ?? code}).`));
    const running: Running = {
      peer, child, sessions,
      initialized: peer.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: this.options.app, version: "1" } }, this.limits.open),
      kill: (why) => { forget(); peer.close(why); killAll(child); },
    };
    running.initialized.catch(() => {});
    this.running.set(recipe.processKey, running);
    return running;
  }
}

/** Its input ends first: a signal to the adapter alone leaves Codex's own server behind, with the session held. */
function end({ child }: Pick<Running, "child">): Promise<void> {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) return done();
    const timer = setTimeout(() => killAll(child), 10_000);
    child.once("exit", () => { clearTimeout(timer); done(); });
    child.stdin!.end();
  });
}

/** The process and all it started. */
function killAll(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else killGroup(child.pid);
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // None of it is left.
  }
}

const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

/** The version in the package.json of the adapter, or else its command. */
function adapterVersion(command: string[]): string {
  try {
    return (JSON.parse(readFileSync(join(command.at(-1)!, "..", "..", "package.json"), "utf8")) as { version: string }).version;
  } catch {
    return command.join(" ");
  }
}

/** The adapter as npm installed it beside the app. */
function adapterCommand(kind: AgentKind): string[] {
  try {
    const manifest = createRequire(import.meta.url).resolve(`${kind.adapterPackage}/package.json`);
    return [process.execPath, join(manifest, "..", "dist", "index.js")];
  } catch {
    throw new Problem("missing", `${kind.adapterPackage} is not installed: ${kind.name} needs it.`);
  }
}

/** An agent skips a model or effort it does not offer without a word: what it has is in its answer. */
function choicesNotTaken(sent: JsonObject, answer: any): Unmet[] {
  const wanted = (sent.configOptions ?? []) as Array<{ configId: string; value: string }>;
  return wanted.flatMap(({ configId, value }) => {
    const what = configId === "model" ? "model" : "effort";
    const option = (answer.configOptions ?? []).find((entry: any) => entry.id === configId);
    if (option?.currentValue === value) return [];
    return [{ what, why: option ? `${value} is not offered; it is ${option.currentValue}` : `the agent offers no ${what} setting` } as const];
  });
}
