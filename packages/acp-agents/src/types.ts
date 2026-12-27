// The interface: what an app asks for, and what it is told back. Nothing here names an agent.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** What an app wants of a session, in words no agent owns. */
export interface Setup {
  /** Told to the agent before the conversation. `replace` asks for them in place of the agent's own. */
  instructions?: { text: string; replace?: boolean };
  /** The app's own tools, as MCP servers over HTTP. A header carries the key. */
  tools?: ToolServer[];
  /** The app's own skills: `<folder>/<name>/SKILL.md` for each name (skillsIn() lists them). */
  skills?: { folder: string; names: string[] };
  /**
   * For the app's own tools. `seconds`: how long one call may take. `tokens`: how long a result may be
   * before the agent cuts it or puts it aside. Each agent has its own limits without them.
   */
  toolLimits?: { seconds?: number; tokens?: number };
  model?: string;
  effort?: string;
  /**
   * Hold the agent to the app's own tools and skills, and web search when `web` is set: no files, no
   * commands, none of the owner's settings, skills or connectors. An agent that cannot be held to it
   * is refused before it starts (`Recipe.refused`).
   */
  lock?: { web: boolean };
}

export interface ToolServer {
  name: string;
  url: string;
  headers?: Record<string, string>;
}

/** Something asked for that this agent does not do. The session still starts, without it. */
export interface Unmet {
  what: "instructions.replace" | "model" | "effort" | "skills" | "tools";
  why: string;
}

export type AgentState = "ready" | "missing" | "too-old" | "signed-out" | "unknown";

/** Whether an agent on this computer can be used, found without spending any quota. */
export interface AgentCheck {
  agent: string;
  state: AgentState;
  /** One plain sentence for a person. */
  message: string;
  path?: string;
  version?: string;
  /** How the owner signs in: a command to run in a terminal. */
  signIn?: SignIn;
}

export interface SignIn {
  command: string[];
  env: Record<string, string>;
  /** For an app that runs as a service, with no keychain or browser of its own. */
  service: string;
}

/**
 * How to start one agent for one setup: a pure value. Whoever owns the process runs it, be it this
 * package's AgentHost, a terminal pane, or ssh.
 */
export interface Recipe {
  agent: string;
  /** Set when the agent cannot be held to the lock: do not start it. */
  refused?: string;
  unmet: Unmet[];
  command: string[];
  /** Added to the environment the process gets. */
  env: Record<string, string>;
  /** Folders and links that must exist first (see prepare()). */
  needs: Need[];
  /** The params of session/new; session/resume takes the same with `sessionId`. */
  session: JsonObject;
  /** Sessions with the same key can share one process. */
  processKey: string;
  /** Whether the `output` of a web search has the addresses it found. Without, an app only learns what was searched for. */
  webAddresses: boolean;
  /** What a locked session may show of itself, for the guard that watches it. */
  allowed?: { tools: string[]; toolPrefixes: string[] };
}

export type Need =
  | { kind: "folder"; path: string }
  /** `path` links to `to`, when `to` exists and `path` does not. */
  | { kind: "link"; path: string; to: string }
  /** The app's skills, laid out the way each agent looks for them. */
  | { kind: "skills"; path: string; from: string; names: string[]; app: string };

/** Where things are on the computer the agent runs on. */
export interface Place {
  /** The app's name: a slug, used for the skills' plugin and for clientInfo. */
  app: string;
  /** A folder of the app's own, that this package may write to. */
  stateDir: string;
  /** The folder the session works in. */
  cwd: string;
  /** The home folder of the person whose agent it is. */
  home: string;
  /** The agent's executable. */
  program: string;
  /** The command that starts the agent's ACP adapter. */
  adapter: string[];
  env: Record<string, string | undefined>;
}

/** What one agent needs to be known: everything agent-specific is behind this. */
export interface AgentKind {
  id: string;
  name: string;
  program: string;
  minimumVersion: string;
  adapterPackage: string;
  /** Reads the agent's own sign-in, without a model call. */
  signedIn(run: Run, env: Record<string, string>): Promise<boolean | undefined>;
  signIn(place: Pick<Place, "stateDir" | "home" | "env" | "program">): SignIn;
  recipe(setup: Setup, place: Place): Recipe;
  /**
   * The tools a session says it has, at the start of each answer. With this a locked session is
   * watched while it runs, and one that answers before it has said it is stopped.
   */
  toolsSaid?(message: Message): string[] | undefined;
  /** For an agent that does not say it: how its lock is proven before it is relied on (proof.ts). */
  proof?: LockProof;
  /** A message that says the answer failed, for an agent that may end it as if it had not. */
  failure?(message: Message): Problem | undefined;
  /** The real cause, for an agent whose error does not say it but whose last words do. */
  explain?(problem: Problem, lastText: string): Problem | undefined;
}

/** What it takes to run an agent against a pretend model and see what it lets the model do. */
export interface LockProof {
  /** The same recipe, asking the model at `url`. `catalog` is a file made by `models`. */
  towards(recipe: Recipe, url: string, catalog?: string): Recipe;
  /** What this agent last heard of its models from its maker, if it has: it decides the tools too. */
  models?(recipe: Recipe): string | undefined;
  /** Makes the sign-in a pretend one, in a home folder that is not the owner's. */
  signIn(home: string): void;
  /** What the pretend model tries: to read `secret` and to make `made`, in every way known. */
  attempts(files: { secret: string; made: string }): ProofStep[];
  /** Tools can be out of sight of a request: when the tool `when` is there, these steps bring them out. */
  hidden: Array<{ when: string; steps: ProofStep[] }>;
}

/** An answer of the pretend model. */
export type ProofStep =
  | { text: string }
  /** `namespace` is Codex's. */
  | { tool: string; namespace?: string; input: object }
  /** A tool that takes text and not JSON: Codex's `exec`, which runs JavaScript, unless named. */
  | { script: string; tool?: string }
  /** Codex's `tool_search`: asks for tools it was not shown at once. */
  | { search: string }
  /** A web search the model's maker runs, with what it found. */
  | { found: Array<{ title: string; url: string }> }
  | { status: number; error: object };

export type Run = (args: string[], env: Record<string, string>) => Promise<{ code: number; stdout: string }>;

/** A JSON-RPC message as it was on the wire. Unknown fields and `_meta` are kept. */
export interface Message {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

/** `missing`: the agent or its adapter is not installed. `gone`: the agent has no such session. `in-use`: another process of the agent has it open. */
export type ProblemKind = "missing" | "signed-out" | "used-up" | "gone" | "in-use" | "broke-lock" | "stopped" | "failed";

/** What went wrong, sorted the same way for every agent. `message` is the agent's own words. */
export class Problem extends Error {
  readonly kind: ProblemKind;
  readonly raw?: unknown;
  constructor(kind: ProblemKind, message: string, raw?: unknown) {
    super(message);
    this.name = "Problem";
    this.kind = kind;
    this.raw = raw;
  }
}

/** What happens during an answer. `raw` is the ACP message it was read from. */
export type AgentEvent =
  | { type: "text"; text: string; raw: Message }
  | { type: "thought"; text: string; raw: Message }
  /**
   * A tool call began, or more is known of it. Its input can come after it is announced, and field by
   * field. `output` is the text of its result; pictures are in `raw`.
   */
  | { type: "tool"; id: string; title?: string; status?: string; input?: unknown; output?: string; raw: Message }
  /** Any other session update: usage, plan, commands, and what this version does not know. */
  | { type: "other"; raw: Message };

export interface TurnEnd {
  reason: "done" | "cancelled" | "limit" | "refused";
  raw: unknown;
}
