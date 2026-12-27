import type { AcpPeer } from "./peer.ts";
import { type AgentEvent, type Message, Problem, type TurnEnd, type Unmet } from "./types.ts";

interface SessionParts {
  id: string;
  agent: string;
  peer: AcpPeer;
  unmet: Unmet[];
  options: any[];
  /** The tools in a message that a locked session may not have. */
  guard?: ((message: Message) => string[]) | undefined;
  onPermission?: ((params: any) => Promise<string | null>) | undefined;
  onClosed(): void;
}

const ENDS: Record<string, TurnEnd["reason"]> = { end_turn: "done", cancelled: "cancelled", refusal: "refused" };

export class Session {
  /** The agent's own id of the session: keep it to resume. */
  readonly id: string;
  readonly agent: string;
  /** What was asked for and is not so. */
  readonly unmet: Unmet[];
  /** The agent's own choices (model, effort, mode), as ACP gives them. */
  options: any[];
  private readonly parts: SessionParts;
  private turn: { onEvent: (event: AgentEvent) => void; broken?: Problem } | undefined;

  constructor(parts: SessionParts) {
    this.parts = parts;
    this.id = parts.id;
    this.agent = parts.agent;
    this.unmet = parts.unmet;
    this.options = parts.options;
  }

  get busy(): boolean {
    return this.turn !== undefined;
  }

  /** Asks, and tells what happens as it happens. One answer at a time; steer() adds to a running one. */
  async ask(prompt: string | unknown[], onEvent: (event: AgentEvent) => void = () => {}): Promise<TurnEnd> {
    if (this.turn) throw new Problem("failed", "The session is still answering.");
    const turn: NonNullable<Session["turn"]> = { onEvent };
    this.turn = turn;
    try {
      const raw = await this.parts.peer.request("session/prompt", { sessionId: this.id, prompt: blocks(prompt) });
      if (turn.broken) throw turn.broken;
      return { reason: ENDS[raw?.stopReason] ?? "limit", raw };
    } catch (error) {
      throw turn.broken ?? error;
    } finally {
      this.turn = undefined;
    }
  }

  /** Adds to the answer under way. False when none is, or when it can take nothing more: ask instead. */
  async steer(prompt: string | unknown[]): Promise<boolean> {
    if (!this.turn) return false;
    const { outcome } = await this.parts.peer.request("_session/steering", {
      sessionId: this.id, prompt: blocks(prompt), _meta: { steering: { idleBehavior: "promptRequired" } },
    });
    return outcome === "injected";
  }

  /** Stops the answer under way: ask() then ends as cancelled. */
  cancel(): void {
    this.parts.peer.notify("session/cancel", { sessionId: this.id });
  }

  /** Changes one of `options`, from the next answer. */
  async set(configId: string, value: string): Promise<void> {
    const { configOptions } = await this.parts.peer.request("session/set_config_option", { sessionId: this.id, configId, value });
    if (configOptions) this.options = configOptions;
  }

  /** Lets the session go. The agent keeps it, and it can be resumed. */
  async close(): Promise<void> {
    this.parts.onClosed();
    await this.parts.peer.request("session/close", { sessionId: this.id });
  }

  /** @internal A notification for this session. */
  receive(message: Message): void {
    const strangers = this.parts.guard?.(message) ?? [];
    if (strangers.length && this.turn && !this.turn.broken) {
      this.turn.broken = new Problem("broke-lock", `The agent has tools it should not have here: ${strangers.join(", ")}.`, message);
      this.cancel();
    }
    if (this.turn && !this.turn.broken) this.turn.onEvent(eventOf(message));
  }

  /** @internal The agent asks leave to do something. */
  async permission(params: any): Promise<unknown> {
    const chosen = await this.parts.onPermission?.(params) ?? null;
    return { outcome: chosen === null ? { outcome: "cancelled" } : { outcome: "selected", optionId: chosen } };
  }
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
        ...(update.rawInput !== undefined && { input: update.rawInput }),
        ...(update.rawOutput !== undefined && { output: update.rawOutput }),
      };
    default:
      return { type: "other", raw };
  }
}
