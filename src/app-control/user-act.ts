// Whether a command is the user's own act: only the app can vouch for that.

import fs from "node:fs";
import net from "node:net";
import { fail } from "./output.js";
import { appRequestIfRunning } from "./user-input.js";
import type { GivenBy } from "../approvals/rule.js";

/** How long the app may take to answer: a busy Mac took over 3 s, and the message was refused. */
const ANSWER_WAIT_MS = 15_000;

// The app runs what the user does on a page (`agents project send`, and the like) with a token of
// its own (AGENTS_USER_ACT) and confirms it over its control socket; anything else that claims to be
// the user is refused. Answers what whoever acts has shown access to: this computer, or, where a hub
// vouches for a client of its own (hub/project.ts), the project alone (approvals/rule.ts).
export async function requireUserAct(): Promise<GivenBy> {
  // On a remote host the app forwards a socket of its own over the command's ssh
  // (AGENTS_USER_ACT_SOCKET), which answers only whether the act is one it gave. The act comes on
  // stdin there, never in the environment or the command line, which others on the host can read
  // (or in the request `agents project request` read from stdin: givenAct).
  const forwarded = process.env.AGENTS_USER_ACT_SOCKET;
  const act = forwarded ? givenAct ?? await firstLineOfStdin() : process.env.AGENTS_USER_ACT || "";
  const answer = !act ? undefined
    : forwarded ? await verifyOverSocket(forwarded, act).finally(() => { try { fs.unlinkSync(forwarded); } catch { /* sshd's to clean */ } })
      : await appRequestIfRunning("user.act.verify", { act }, ANSWER_WAIT_MS);
  if (answer?.verified !== true) fail(2, "userActRefused", "Only Agents Next sends a message as the user's; nothing was sent.");
  return (answer as { by?: unknown }).by === "project" ? "project" : "computer";
}

let givenAct: string | undefined;
/** The act a command run in-process was given with its request (record-host/request.ts), which
 *  read stdin already: requireUserAct checks it over the forwarded socket as it would one read there. */
export function giveUserAct(act: string) { givenAct = act; }

let given: { password?: string; ask?: string } = {};
/** The computer's password an app asked the user for, and the name of what it showed them, from the request
 *  (record-host/request.ts). Never from a command line, the environment or a hub's client. */
export function givePassword(password: string, ask: string | undefined) { given = { password, ask }; }
export const givenPassword = () => given;

/** The first line the app wrote on stdin (the act), or "" when none comes within a few seconds. */
export function firstLineOfStdin(timeoutMs = 5000, input = process.stdin) {
  return new Promise<string>((resolve) => {
    let text = "";
    const done = (value: string) => { clearTimeout(timer); input.removeListener("data", onData); input.removeListener("end", onEnd); input.pause?.(); resolve(value); };
    const onData = (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const end = text.indexOf("\n");
      if (end >= 0) done(text.slice(0, end).trim());
    };
    const onEnd = () => done(text.trim());
    const timer = setTimeout(() => done(""), timeoutMs);
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume?.();
  });
}

/** Asks the app's act socket (one JSON line each way) whether `act` is one it gave. */
export function verifyOverSocket(socketPath: string, act: string, timeoutMs = ANSWER_WAIT_MS) {
  return new Promise<unknown>((resolve) => {
    let settled = false;
    let text = "";
    const done = (value: unknown) => { if (!settled) { settled = true; clearTimeout(timer); socket.destroy(); resolve(value); } };
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => done(undefined), timeoutMs);
    socket.on("connect", () => socket.write(`${JSON.stringify({ act })}\n`));
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      const end = text.indexOf("\n");
      if (end < 0) return;
      try { done(JSON.parse(text.slice(0, end))); } catch { done(undefined); }
    });
    socket.on("error", () => done(undefined));
    socket.on("end", () => done(undefined));
  });
}
