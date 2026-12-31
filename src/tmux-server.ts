// Whether a tmux server runs, when it does not answer. A server whose queue of connections is full
// refuses them in the words of one that is not there ("no server running"), and tmux then starts
// another in its place: `new-session` takes the first one's socket away, and everything open on it is
// out of reach (a Mac at a load of 800, 2026-12-31). So "none runs" is said only where the system
// lists no socket at that path either.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";

// AGENTS_APP_TMUX_SOCKET names the tmux server (the per-agent scripts of earlier versions set it):
// some harnesses run an agent's commands with another environment than its pane's. `-u`: without a UTF-8 locale in that
// environment tmux prints the tabs between format fields as `_`.
export function tmuxArgs(args: string[]) {
  const socket = process.env.AGENTS_APP_TMUX_SOCKET ? ["-S", process.env.AGENTS_APP_TMUX_SOCKET] : [];
  return ["-u", ...socket, ...args];
}

// A tmux server that stops answering must not hold a command, or the supervisor, forever.
const TMUX_TIMEOUT_MS = 20000;

/** How every call to tmux ends at its limit. Killed outright: a client that got through to a server that
 *  stands still can wait for it on SIGTERM for ever. */
export const TMUX_LIMIT = { timeout: TMUX_TIMEOUT_MS, killSignal: "SIGKILL" } as const;

/** How long a server that refuses is asked again: a queue is often full for a moment only, and one
 *  that was just told to stop holds its socket for a moment too. */
const REFUSED_WAIT_MS = 2000;

/** tmux could not be asked: nothing is known of what runs there, which is not that nothing does. */
export class TMuxUnanswered extends Error {
  /** `busy`: it runs and does not answer. Else it cannot be reached from here (a sandbox). */
  constructor(message = "this computer is too busy to answer now. Try again in a moment", readonly busy = true) {
    super(message);
    this.name = "TMuxUnanswered";
  }
}

export type TMuxAnswer =
  | { kind: "ok"; output: string }
  /** The server answered no: it has no such session, window or option. */
  | { kind: "refused"; detail: string }
  /** No server runs. */
  | { kind: "none"; detail: string }
  /** It runs and does not answer, or could not be reached to tell. */
  | { kind: "unanswered"; error: TMuxUnanswered };

/** The socket a tmux client says it could not connect to, where that may mean that no server runs. */
export function missingServerSocket(detail: string): string | undefined {
  return /^no server running on (.+)$/m.exec(detail)?.[1] ?? /^error connecting to (.+) \(No such file or directory\)$/m.exec(detail)?.[1];
}

/** Whether a listing of the system's Unix sockets (/proc/net/unix, `netstat -f unix`) has one bound at `socket`. */
export function listsSocket(listing: string, socket: string): boolean {
  return listing.split("\n").some((line) => line.trimEnd().endsWith(` ${socket}`));
}

/** Whether a process holds the socket, answering or not; undefined when the system cannot say. */
function socketHeld(socket: string): boolean | undefined {
  if (process.platform === "win32") return false;
  if (process.platform === "linux") {
    try { return listsSocket(fs.readFileSync("/proc/net/unix", "utf8"), socket); } catch { return undefined; }
  }
  const result = spawnSync("/usr/sbin/netstat", ["-an", "-f", "unix"], { encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? listsSocket(result.stdout, socket) : undefined;
}

/** Asks tmux, and tells "no" from "no server" from "no answer". */
export function askServer(args: string[], { timeout = TMUX_TIMEOUT_MS, waitMs = REFUSED_WAIT_MS } = {}): TMuxAnswer {
  for (const until = Date.now() + waitMs; ;) {
    const result = spawnSync("tmux", tmuxArgs(args), { encoding: "utf8", ...TMUX_LIMIT, timeout });
    // Stopped by a signal it handles tmux exits with status 0 and says nothing: no answer, not an empty one.
    if (result.status === 0 && !result.error) return { kind: "ok", output: result.stdout.trim() };
    // No tmux on this computer: nothing runs in one.
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { kind: "none", detail: "tmux is not installed" };
    // Out of time, or the computer could not even start it.
    const failed = (result.error as NodeJS.ErrnoException | undefined)?.code;
    if (failed && failed !== "ETIMEDOUT") return { kind: "unanswered", error: new TMuxUnanswered(`this computer could not start tmux now (${failed}). Try again in a moment`) };
    if (result.error || result.signal) return { kind: "unanswered", error: new TMuxUnanswered() };
    const detail = (result.stderr || result.stdout || "unknown error").trim();
    const socket = missingServerSocket(detail);
    if (!socket) {
      // A sandbox keeps it from the socket.
      if (/^error connecting to /m.test(detail)) return { kind: "unanswered", error: new TMuxUnanswered(`tmux could not be reached: ${detail}`, false) };
      // The connection was lost midway.
      if (/^(lost server|server exited)/m.test(detail)) return { kind: "unanswered", error: new TMuxUnanswered(`tmux went away before it answered (${detail}). Try again in a moment`) };
      return { kind: "refused", detail };
    }
    if (socketHeld(socket) === false) return { kind: "none", detail };
    if (Date.now() >= until) return { kind: "unanswered", error: new TMuxUnanswered() };
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

/** What tmux answers, undefined where it says there is no such thing or no server runs. Throws
 *  TMuxUnanswered where it cannot tell: for whoever starts something when there is none. */
export function askTMux(args: string[]): string | undefined {
  const answer = askServer(args);
  if (answer.kind === "unanswered") throw answer.error;
  return answer.kind === "ok" ? answer.output : undefined;
}

/** `new-session`, which starts a server only when none runs. With `-N` tmux never starts one, so a
 *  server that gets too busy between a look and this is not replaced either. */
export function newSession(args: string[], { timeout = TMUX_TIMEOUT_MS } = {}): TMuxAnswer {
  // psmux has no such flag, and a server per session: there is none to replace.
  if (process.platform === "win32") return askServer(["new-session", ...args], { timeout });
  const there = askServer(["-N", "new-session", ...args], { timeout });
  return there.kind === "none" ? askServer(["new-session", ...args], { timeout }) : there;
}
