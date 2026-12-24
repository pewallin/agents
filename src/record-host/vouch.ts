// How a client that started a record host over its own ssh connection vouches for what the user
// does on a page (the phone, `agents project host --vouch`). The host still vouches for nobody:
//
//   1. the page asks the app around it for a one-time act and sends it with the action;
//   2. the host hands the act to the action's command over a private socket (the same
//      AGENTS_USER_ACT_SOCKET a Mac forwards to a remote host), and the command asks there;
//   3. the host passes the question to its client, on stdout: {"type":"vouch","id":"1","act":"…"};
//   4. the client answers on stdin whether it gave that act: {"vouch":"1","verified":true}.
//
// The exchange is the host process's own with the client that started it, not one of the record
// contract's messages: a page over loopback never sees it. A client that does not answer in time,
// or whose stdin has ended, has not vouched.
import fs from "node:fs";
import { createServer, type Server } from "node:net";
import os from "node:os";
import path from "node:path";
import type { GivenBy } from "../approvals/rule.js";

/** Whether the client gave this act to its user. */
export type Vouch = (act: string) => Promise<boolean>;

/** Asks the client that started the host, one question per act, over the host's stdio. */
export class ClientVouch {
  private next = 1;
  private readonly waiting = new Map<string, (verified: boolean) => void>();

  constructor(private readonly write: (line: Record<string, unknown>) => void, private readonly timeoutMs = 5000) {}

  readonly verify: Vouch = (act) => new Promise((resolve) => {
    const id = String(this.next++);
    const timer = setTimeout(() => done(false), this.timeoutMs);
    const done = (verified: boolean) => { clearTimeout(timer); this.waiting.delete(id); resolve(verified); };
    this.waiting.set(id, done);
    this.write({ type: "vouch", id, act });
  });

  /** A line of the client's; anything that is not an answer to an open question is left alone. */
  take(line: string): void {
    let answer: { vouch?: unknown; verified?: unknown };
    try { answer = JSON.parse(line); } catch { return; }
    if (answer && typeof answer === "object" && typeof answer.vouch === "string") this.waiting.get(answer.vouch)?.(answer.verified === true);
  }
}

/** A socket of its own for one command, in a folder only this user can open: it answers whether
 *  the client gave the act it is asked about (user-act.ts, verifyOverSocket), and what whoever did
 *  it has access to: this computer, or `by` "project" the project alone. */
export async function vouchSocket(vouch: Vouch, by: GivenBy = "computer"): Promise<{ path: string; close: () => void }> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "agents-act-"));
  const socket = path.join(folder, "s");
  const server: Server = createServer((connection) => {
    let text = "";
    connection.setEncoding("utf8");
    connection.on("error", () => { /* the command has gone */ });
    connection.on("data", (chunk: string) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) return;
      let act: unknown;
      try { act = JSON.parse(text.slice(0, end)).act; } catch { act = undefined; }
      text = "";
      const asked = typeof act === "string" && act ? vouch(act) : Promise.resolve(false);
      void asked.catch(() => false).then((verified) => connection.end(`${JSON.stringify({ verified, ...(by === "project" ? { by } : {}) })}\n`));
    });
  });
  const close = () => { server.close(); fs.rmSync(folder, { recursive: true, force: true }); };
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error) => { close(); reject(error); });
    server.listen(socket, resolve);
  });
  return { path: socket, close };
}

/** Hands whole lines of a stream on, whatever pieces they come in. */
export function lines(take: (line: string) => void): (chunk: Buffer | string) => void {
  let text = "";
  return (chunk) => {
    text += chunk.toString("utf8");
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
      take(text.slice(0, end));
      text = text.slice(end + 1);
    }
  };
}
