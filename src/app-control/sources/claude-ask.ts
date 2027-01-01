// Asks Claude for a new copy of a followed project (Peter 2026-12-31), so that Update from Claude
// needs no scheduled job there. One message goes to the cloud session that makes the copy, by the
// command Claude Code has for it (`claude -p <text> --cloud <session>`), with the user's own login;
// claude.ai is not called by us. The command gives no answer back, so the copy itself carries it: the
// threads' list names the session ("copyThread") and, once done, the request it answers ("answered").
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { changeJSON } from "../program.js";
import { findOnPath } from "../../shell.js";
import { findWindowsExecutable } from "../../windows-spawn.js";
import { copyState, type Follow } from "./claude-project.js";
import { ledgerFile, ledgerOf, type Ledger } from "./sources.js";

/** A request Claude has not answered is waited for this long before another is sent. */
const SAME_REQUEST_MS = 60 * 60_000;
export const WAIT_SECONDS = 600;

/** `asked`: false where the copy names no session to ask; `problem`: why the message did not go. */
export interface Fresh { asked: boolean; answered?: boolean; problem?: string }

export function requestText(folder: string, request: string): string {
  return `Agents Next on my computer asks for a new copy. Make it once, now, in the same repository, branch and folder and by the same steps as before: first this project's memory, then its threads. Do not make or change a scheduled job.

When both are done, set "answered": "${request}" at the top level of ${folder}/threads/manifest.json with the script, then commit and push, also when nothing else has changed. If you have to stop, do not set it, and tell me why here.`;
}

/** Sends the message; why it did not go, if it did not. */
export function sendToSession(session: string, text: string): string | undefined {
  const claude = process.platform === "win32" ? findWindowsExecutable("claude") : findOnPath("claude");
  if (!claude) return "Claude Code is not installed on this computer.";
  const sent = spawnSync(claude, ["-p", text, "--cloud", session, "--output-format", "json"], { cwd: os.tmpdir(), encoding: "utf8", timeout: 90_000, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let said: { ok?: boolean; error?: string } = {};
  try { said = JSON.parse(sent.stdout ?? ""); } catch { /* said below */ }
  if (said.ok === true) return undefined;
  return said.error || sent.error?.message || sent.stderr?.trim().split("\n").at(-1) || "Claude Code did not say why.";
}

/** Asks, and fetches until the copy that answers is here. `fetch` brings the newest copy. */
export async function askForCopy(program: string, fetch: () => Follow, seconds = WAIT_SECONDS, { send = sendToSession, every = 15_000, now = Date.now } = {}): Promise<Fresh> {
  const before = copyState(program, fetch());
  if (!before.session) return { asked: false };
  const was = ledgerOf(program).asked;
  let request = was && was.request !== before.answered && now() - Date.parse(was.at) < SAME_REQUEST_MS ? was.request : undefined;
  if (!request) {
    request = `r-${crypto.randomBytes(6).toString("hex")}`;
    const problem = send(before.session, requestText(ledgerOf(program).follow!.folder, request));
    if (problem) return { asked: false, problem };
    const asked = { request, at: new Date(now()).toISOString() };
    changeJSON<Ledger>(ledgerFile(program), (ledger) => ({ ...(ledger ?? { sources: {} }), asked }));
  }
  const until = now() + seconds * 1000;
  while (now() < until) {
    await sleep(Math.min(every, until - now()));
    if (copyState(program, fetch()).answered === request) return { asked: true, answered: true };
  }
  return { asked: true, answered: false };
}
