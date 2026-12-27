// Owns the agents' processes for an app that has no terminal: starts them, shares one between the
// sessions that can, and ends them. An app that runs agents its own way uses the recipes and AcpPeer.
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkAgent, findProgram } from "./find.ts";
import { AcpPeer } from "./peer.ts";
import { prepare } from "./prepare.ts";
import { claude } from "./agents/claude.ts";
import { codex } from "./agents/codex.ts";
import { type AgentCheck, type AgentKind, type JsonObject, type Message, Problem, type Recipe, type Setup, type Unmet } from "./types.ts";
import { Session } from "./session.ts";

export const KINDS: Record<string, AgentKind> = { claude, codex };

export interface HostOptions {
  /** The app's name, a slug. */
  app: string;
  /** A folder of the app's own. */
  stateDir: string;
  /** Agents beyond Claude and Codex, or others in their place (tests: a fake one). */
  kinds?: Record<string, AgentKind>;
  /** Per agent: another executable, another adapter command, more environment (a service's sign-in key). */
  agents?: Record<string, { program?: string; adapter?: string[]; env?: Record<string, string> }>;
  env?: NodeJS.ProcessEnv;
  /** Raw ACP, both ways. */
  onWire?(agent: string, direction: "in" | "out", message: Message): void;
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
}

export class AgentHost {
  private readonly options: HostOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly running = new Map<string, Running>();
  private readonly prepared = new Set<string>();

  constructor(options: HostOptions) {
    this.options = options;
    this.env = options.env ?? process.env;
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
    const own = this.options.agents?.[agent] ?? {};
    const program = own.program ?? findProgram(kind.program, this.env);
    if (!program) throw new Problem("missing", `${kind.name} is not installed on this computer.`);
    const recipe = kind.recipe(setup, {
      app: this.options.app,
      stateDir: this.options.stateDir,
      cwd,
      home: this.env.HOME ?? homedir(),
      program,
      adapter: own.adapter ?? (kind.adapterPackage ? adapterCommand(kind) : []),
      env: { ...this.env, ...own.env },
    });
    return { ...recipe, env: { ...own.env, ...recipe.env } };
  }

  async open(options: OpenOptions): Promise<Session> {
    const kind = this.kind(options.agent);
    const recipe = this.recipe(options.agent, options.setup, options.cwd);
    if (recipe.refused) throw new Problem("broke-lock", recipe.refused);
    this.prepare(recipe);
    const running = this.start(options.agent, recipe);
    await running.initialized;
    const answer = options.resume
      ? await running.peer.request("session/resume", { ...recipe.session, sessionId: options.resume })
      : await running.peer.request("session/new", recipe.session);
    const id: string = options.resume ?? answer.sessionId;
    const session = new Session({
      id,
      agent: options.agent,
      peer: running.peer,
      unmet: [...recipe.unmet, ...choicesNotTaken(recipe.session, answer)],
      options: answer.configOptions ?? [],
      guard: recipe.allowed && kind.toolsSaid ? (message) => strangers(kind.toolsSaid?.(message), recipe.allowed!) : undefined,
      onPermission: options.setup.lock ? undefined : options.onPermission,
      onClosed: () => running.sessions.delete(id),
    });
    running.sessions.set(id, session);
    return session;
  }

  /** Ends every agent process. Their sessions stay with the agents and can be resumed. */
  async close(): Promise<void> {
    await Promise.all([...this.running.values()].map(({ child }) => new Promise<void>((done) => {
      if (child.exitCode !== null || child.signalCode !== null) return done();
      child.once("exit", () => done());
      // Its input ends first: a signal alone leaves Codex's own server behind, with the session held.
      child.stdin!.end();
      setTimeout(() => child.kill(), 10_000).unref();
      setTimeout(() => child.kill("SIGKILL"), 12_000).unref();
    })));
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
    if (there) return there;
    const [command, ...args] = recipe.command;
    const child = spawn(command!, args, { env: { ...this.env, ...recipe.env }, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (text: string) => { stderr = (stderr + text).slice(-4_000); });
    const sessions = new Map<string, Session>();
    const peer = new AcpPeer(child.stdout!, child.stdin!, {
      onWire: (direction, message) => this.options.onWire?.(agent, direction, message),
      onNotification: (message) => { sessions.get(message.params?.sessionId)?.receive(message); },
      onRequest: (message) => message.method === "session/request_permission"
        ? sessions.get(message.params?.sessionId)?.permission(message.params) ?? Promise.resolve({ outcome: { outcome: "cancelled" } })
        : undefined,
      onEnd: () => { forget(); child.stdin!.end(); setTimeout(() => child.kill(), 10_000).unref(); },
    });
    // A process that is on its way out takes no new session.
    const forget = () => { if (this.running.get(recipe.processKey)?.child === child) this.running.delete(recipe.processKey); };
    const ended = (why: string) => {
      forget();
      peer.close(new Problem("stopped", [why, stderr.trim()].filter(Boolean).join("\n")));
    };
    child.on("error", (error) => ended(`The agent did not start: ${error.message}`));
    child.on("close", (code, signal) => ended(`The agent stopped (${signal ?? code}).`));
    const running: Running = {
      peer, child, sessions,
      initialized: peer.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: this.options.app, version: "1" } }),
    };
    running.initialized.catch(() => {});
    this.running.set(recipe.processKey, running);
    return running;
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

/** The tools a locked session says it has beyond those it may have. */
export function strangers(tools: string[] | undefined, allowed: NonNullable<Recipe["allowed"]>): string[] {
  return (tools ?? []).filter((tool) => !allowed.tools.includes(tool) && !allowed.toolPrefixes.some((prefix) => tool.startsWith(prefix)));
}
