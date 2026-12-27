// ACP over any pair of line streams. It does not own a process, it changes no message, and it answers
// nothing by itself: a request nobody here handles gets "method not found", as JSON-RPC asks.
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { type Message, Problem } from "./types.ts";

export interface PeerHandlers {
  /** A notification from the agent, whole. */
  onNotification?(message: Message): void;
  /** A request from the agent. Undefined means it is not handled. */
  onRequest?(message: Message): Promise<unknown> | undefined;
  /** Every message in both directions, as it was on the wire: for a log, or an app that wants raw ACP. */
  onWire?(direction: "in" | "out", message: Message): void;
  /** A line on the agent's stdout that is not JSON. */
  onNoise?(line: string): void;
  /** The agent's output ended. Who owns the process then closes the peer with the reason it knows. */
  onEnd?(): void;
}

export class AcpPeer {
  private readonly input: Writable;
  private readonly handlers: PeerHandlers;
  private readonly waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private nextId = 1;
  private closed: Problem | undefined;

  constructor(output: Readable, input: Writable, handlers: PeerHandlers = {}) {
    this.input = input;
    this.handlers = handlers;
    const ended = () => handlers.onEnd ? handlers.onEnd() : this.close(new Problem("stopped", "The agent stopped."));
    input.on("error", ended);
    createInterface({ input: output })
      .on("line", (line) => this.read(line))
      .on("close", ended);
  }

  request(method: string, params: unknown): Promise<any> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) this.send({ jsonrpc: "2.0", method, params });
  }

  /** Everything still waiting fails with `why`. */
  close(why: Problem): void {
    if (this.closed) return;
    this.closed = why;
    for (const { reject } of this.waiting.values()) reject(why);
    this.waiting.clear();
  }

  private send(message: Message): void {
    this.handlers.onWire?.("out", message);
    this.input.write(`${JSON.stringify(message)}\n`);
  }

  private read(line: string): void {
    if (!line.trim()) return;
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      this.handlers.onNoise?.(line);
      return;
    }
    this.handlers.onWire?.("in", message);
    if (message.method === undefined) {
      const waiting = this.waiting.get(message.id as number);
      this.waiting.delete(message.id as number);
      if (message.error) waiting?.reject(problemOf(message.error));
      else waiting?.resolve(message.result);
    } else if (message.id === undefined) {
      this.handlers.onNotification?.(message);
    } else {
      void this.answer(message);
    }
  }

  private async answer(message: Message): Promise<void> {
    const reply = (body: Partial<Message>) => { if (!this.closed) this.send({ jsonrpc: "2.0", id: message.id, ...body }); };
    try {
      const handled = this.handlers.onRequest?.(message);
      if (handled === undefined) reply({ error: { code: -32601, message: `Method not found: ${message.method}` } });
      else reply({ result: await handled });
    } catch (error) {
      reply({ error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  }
}

/** Both adapters use the same codes: -32000 signed out, -32003 out of quota, -32002 no such session. */
export function problemOf(error: { code: number; message: string; data?: unknown }): Problem {
  const text = error.message;
  if (error.code === -32000 || /not logged in|authentication required|invalid api key|please run \/login/i.test(text)) return new Problem("signed-out", text, error);
  if (error.code === -32003 || /usage limit|limit reached|out of .*credits/i.test(text)) return new Problem("used-up", text, error);
  if (error.code === -32002 || /session .*not found|no conversation found|unknown session/i.test(text)) return new Problem("gone", text, error);
  if (/session is in use/i.test(text)) return new Problem("in-use", text, error);
  return new Problem("failed", text, error);
}
