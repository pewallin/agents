import type { AcpPeer } from "./peer.ts";
import { type AgentEvent, type AgentKind, type Message, Problem, type Recipe, type TurnEnd, type Unmet } from "./types.ts";

/** How long to wait, in seconds, for an agent that may never answer. */
export interface Limits {
  /** To start and to open a session; also for every other request but the answer itself. */
  open: number;
  /** For an answer to end once it is cancelled. Then its process is killed. */
  cancel: number;
  /**
   * How long an answer may go without a word from the agent before it is cancelled. None unless the app
   * says so: a tool of the app's own can be slow, and only the app knows how slow. Waiting for a person
   * to give leave does not count.
   */
  silence?: number;
  /** How long a process with no open session is kept. */
  idle: number;
}

export const LIMITS: Limits = { open: 60, cancel: 15, idle: 600 };

interface SessionParts {
  id: string;
  kind: Pick<AgentKind, "id" | "toolsSaid" | "failure" | "explain">;
  peer: AcpPeer;
  unmet: Unmet[];
  webAddresses: boolean;
  options: any[];
  limits: Limits;
  /** What a locked session may have. */
  allowed?: Recipe["allowed"];
  onPermission?: ((params: any) => Promise<string | null>) | undefined;
  onClosed(): void;
  /** Kills the process the session runs in. */
  kill(why: Problem): void;
}

interface Turn {
  onEvent: (event: AgentEvent) => void;
  /** It has said which tools it has. */
  toolsSaid: boolean;
  cancelled: boolean;
  /** Why it is stopped. */
  problem?: Problem;
  /** That it failed, said on the way. The error it ends with, if it does, knows more. */
  failure?: Problem;
  lastText: string;
  cancelTimer?: NodeJS.Timeout;
  silenceTimer?: NodeJS.Timeout;
}

const ENDS: Record<string, TurnEnd["reason"]> = {
  end_turn: "done", cancelled: "cancelled", refusal: "refused", max_tokens: "limit", max_turn_requests: "limit",
};

export class Session {
  /** The agent's own id of the session: keep it to resume. */
  readonly id: string;
  readonly agent: string;
  /** What was asked for and is not so. */
  readonly unmet: Unmet[];
  /** Whether a web search tells the app which addresses it found (`Recipe.webAddresses`). */
  readonly webAddresses: boolean;
  /** The agent's own choices (model, effort, mode), as ACP gives them. */
  options: any[];
  private readonly parts: SessionParts;
  private turn: Turn | undefined;
  /** It broke the lock: nothing more is asked of it. */
  private broken: Problem | undefined;

  constructor(parts: SessionParts) {
    this.parts = parts;
    this.id = parts.id;
    this.agent = parts.kind.id;
    this.unmet = parts.unmet;
    this.webAddresses = parts.webAddresses;
    this.options = parts.options;
  }

  get busy(): boolean {
    return this.turn !== undefined;
  }

  /**
   * Asks, and tells what happens as it happens. One answer at a time; steer() adds to a running one.
   * An answer that failed is thrown as a Problem, whatever way the agent says it.
   */
  async ask(prompt: string | unknown[], onEvent: (event: AgentEvent) => void = () => {}): Promise<TurnEnd> {
    if (this.broken) throw this.broken;
    if (this.turn) throw new Problem("failed", "The session is still answering.");
    const turn: Turn = { onEvent, toolsSaid: false, cancelled: false, lastText: "" };
    this.turn = turn;
    this.heard(turn);
    try {
      const raw = await this.parts.peer.request("session/prompt", { sessionId: this.id, prompt: blocks(prompt) });
      const reason = ENDS[raw?.stopReason];
      if (!reason) throw new Problem("failed", `The answer ended in a way that is not known: ${raw?.stopReason}.`, raw);
      // An answer cut short or cancelled says so in its reason.
      if (turn.problem && (reason === "done" || reason === "cancelled")) throw turn.problem;
      if (turn.failure && reason === "done") throw turn.failure;
      return { reason, raw };
    } catch (error) {
      if (turn.problem) throw turn.problem;
      if (turn.cancelled && error instanceof Problem && error.kind === "stopped") return { reason: "cancelled", raw: error.raw };
      throw error instanceof Problem ? this.parts.kind.explain?.(error, turn.lastText) ?? error : error;
    } finally {
      clearTimeout(turn.cancelTimer);
      clearTimeout(turn.silenceTimer);
      this.turn = undefined;
    }
  }

  /** Adds to the answer under way. False when none is, or when it can take nothing more: ask instead. */
  async steer(prompt: string | unknown[]): Promise<boolean> {
    if (!this.turn) return false;
    const { outcome } = await this.request("_session/steering", {
      prompt: blocks(prompt), _meta: { steering: { idleBehavior: "promptRequired" } },
    });
    return outcome === "injected";
  }

  /**
   * Stops the answer under way: ask() then ends as cancelled. It always ends: an agent that does not
   * stop in time (`limits.cancel`) is killed.
   */
  cancel(): void {
    this.parts.peer.notify("session/cancel", { sessionId: this.id });
    const turn = this.turn;
    if (!turn) return;
    turn.cancelled = true;
    const { cancel } = this.parts.limits;
    turn.cancelTimer ??= setTimeout(() => this.parts.kill(new Problem("stopped", `The agent did not stop within ${cancel} s and was killed.`)), cancel * 1_000);
  }

  /**
   * Kills the agent's process at once. Every session in the same process ends with it, and can be
   * resumed in a new one (`AgentHost.together` says which they are).
   */
  kill(): void {
    this.parts.kill(new Problem("stopped", "The agent was killed."));
  }

  /** Changes one of `options`, from the next answer. */
  async set(configId: string, value: string): Promise<void> {
    const { configOptions } = await this.request("session/set_config_option", { configId, value });
    if (configOptions) this.options = configOptions;
  }

  /** Lets the session go. The agent keeps it, and it can be resumed. */
  async close(): Promise<void> {
    this.parts.onClosed();
    await this.request("session/close", {});
  }

  private request(method: string, params: object): Promise<any> {
    return this.parts.peer.request(method, { sessionId: this.id, ...params }, this.parts.limits.open);
  }

  /** @internal A notification for this session. */
  receive(message: Message): void {
    const turn = this.turn;
    if (!turn) return;
    this.heard(turn);
    const event = eventOf(message);
    if (this.parts.allowed) this.watch(turn, message, event);
    if (this.broken) return;
    const failure = this.parts.kind.failure?.(message);
    if (failure) turn.failure = failure;
    if (event.type === "text") turn.lastText = event.text;
    turn.onEvent(event);
  }

  /** @internal The agent asks leave to do something. */
  async permission(params: any): Promise<unknown> {
    clearTimeout(this.turn?.silenceTimer);
    const chosen = await this.parts.onPermission?.(params) ?? null;
    if (this.turn) this.heard(this.turn);
    return { outcome: chosen === null ? { outcome: "cancelled" } : { outcome: "selected", optionId: chosen } };
  }

  /** Holds a locked session to what it may have: it says its tools before anything else, or it is stopped. */
  private watch(turn: Turn, message: Message, event: AgentEvent): void {
    const { kind, allowed } = this.parts;
    if (this.broken || !kind.toolsSaid || !allowed) return;
    const tools = kind.toolsSaid(message);
    if (tools) turn.toolsSaid = true;
    const extra = strangers(tools, allowed);
    if (extra.length) this.breakOff(turn, `The agent has tools it should not have here: ${extra.join(", ")}.`, message);
    else if (!turn.toolsSaid && event.type !== "other") this.breakOff(turn, "The agent did not say which tools it has before it answered.", message);
  }

  private breakOff(turn: Turn, why: string, message: Message): void {
    this.broken = new Problem("broke-lock", why, message);
    turn.problem = this.broken;
    this.cancel();
  }

  private heard(turn: Turn): void {
    const { silence } = this.parts.limits;
    if (silence === undefined) return;
    clearTimeout(turn.silenceTimer);
    turn.silenceTimer = setTimeout(() => {
      turn.problem ??= new Problem("stopped", `The agent said nothing for ${silence} s.`);
      this.cancel();
    }, silence * 1_000);
  }
}

/** The tools a locked session says it has beyond those it may have. */
export function strangers(tools: string[] | undefined, allowed: NonNullable<Recipe["allowed"]>): string[] {
  return (tools ?? []).filter((tool) => !allowed.tools.includes(tool) && !allowed.toolPrefixes.some((prefix) => tool.startsWith(prefix)));
}

function blocks(prompt: string | unknown[]): unknown[] {
  return typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt;
}

export function eventOf(raw: Message): AgentEvent {
  const update = raw.method === "session/update" ? raw.params?.update : undefined;
  switch (update?.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
      if (update.content?.type !== "text") return { type: "other", raw };
      return { type: update.sessionUpdate === "agent_message_chunk" ? "text" : "thought", text: update.content.text, raw };
    case "tool_call":
    case "tool_call_update":
      return {
        type: "tool", id: update.toolCallId, raw,
        ...(update.title !== undefined && { title: update.title }),
        ...(update.status !== undefined && { status: update.status }),
        ...(update.rawInput !== undefined && { input: inputOf(update.rawInput) }),
        ...(update.rawOutput !== undefined && { output: outputOf(update.rawOutput) }),
      };
    default:
      return { type: "other", raw };
  }
}

/** Codex puts the input of an MCP tool beside the names of its server and tool. */
function inputOf(raw: any): unknown {
  return typeof raw?.server === "string" && typeof raw.tool === "string" && "arguments" in raw ? raw.arguments : raw;
}

/** The text of a result: as it is, in MCP's blocks, or as Codex wraps them. */
function outputOf(raw: any): string {
  if (typeof raw === "string") return raw;
  if (raw?.error) return raw.error.message ?? JSON.stringify(raw.error);
  const blocks = Array.isArray(raw) ? raw : raw?.result?.content;
  if (!Array.isArray(blocks)) return JSON.stringify(raw);
  return blocks.map((block) => block.type === "text" ? block.text : block.type === "image" ? "" : JSON.stringify(block)).join("");
}
