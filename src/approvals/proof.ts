// The proof that whoever says yes has access to this computer: its own password, or a finger where
// the Mac asks for one, through sudo (docs/approvals.md). Being signed in is no proof against an
// agent, which runs as the same user and can open a terminal; the password it does not have.
//
// sudo writes an empty file whose name is the hash of the exact request and its answer, in folders
// only root can write. The agent's host takes a yes only with that file there, and fresh. Nothing but
// the system's own programs runs as root, never this CLI, which the user's agents could change.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** How long a yes is good for: its host takes it within a second or so. */
const GOOD_MS = 5 * 60_000;
const SUDO = ["/usr/bin/sudo", "/run/wrappers/bin/sudo"];

/** What is asked, all of it as the user is shown it, and the answer. */
export interface Asked { card: string; text: string; options?: string[]; kinds?: string[]; tool?: unknown }

export function requestHash(program: string, asked: Asked, option: string): string {
  const { card, text, options, kinds, tool } = asked;
  return crypto.createHash("sha256").update(JSON.stringify([1, fs.realpathSync(program), card, text, options ?? null, kinds ?? null, tool ?? null, option])).digest("hex");
}

/** The folder of this user's proofs, which root alone writes. */
export function proofFolder(uid = os.userInfo().uid, platform = process.platform): string {
  return path.join(platform === "darwin" ? "/private/var/db/agents-next" : "/var/lib/agents-next", String(uid), "approvals");
}

/** Whether root alone could have written it: the file, and every folder it lies in. */
function rootsAlone(file: string, owner: number): boolean {
  for (let at = file; ; at = path.dirname(at)) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(at); } catch { return false; }
    if (stat.uid !== owner || (stat.mode & 0o022) !== 0 || stat.isSymbolicLink() || (at === file ? !stat.isFile() : !stat.isDirectory())) return false;
    if (at === path.dirname(at)) return true;
  }
}

/** Whether this answer to this request was given with the computer's password. */
export function proven(hash: string, { folder = proofFolder(), now = Date.now(), alone = (file: string) => rootsAlone(file, 0) } = {}): boolean {
  const file = path.join(folder, hash);
  if (!/^[0-9a-f]{64}$/.test(hash) || !alone(file)) return false;
  const age = now - fs.lstatSync(file).mtimeMs;
  return age < GOOD_MS && age > -GOOD_MS;
}

/** Why this computer cannot ask for a password, so that it takes only a no; undefined when it can. */
export function cannotProve({ platform = process.platform, uid = process.getuid?.(), sudo = SUDO.find((file) => fs.existsSync(file)), unasked = (file: string) => spawnSync(file, ["-k", "-n", "true"], { stdio: "ignore" }).status === 0 } = {}): string | undefined {
  if (platform === "win32") return "Windows has no way here to ask for a password.";
  if (uid === 0) return "You are root here, who is asked for no password.";
  if (!sudo) return "This computer has no sudo to ask for your password with.";
  if (unasked(sudo)) return "sudo asks you for no password here, so a yes would prove nothing.";
  return undefined;
}

/** What root runs: makes the folders, lets go of old proofs, and writes the new one. */
const WRITE = 'umask 022 && mkdir -p "$1" && find "$1" -type f -mmin +60 -exec rm -f {} + && : > "$1/$2"';

/** Asks for the password (or a finger) at this terminal and writes the proof; false when it was not
 *  given. Asked every time: what sudo remembers from before does not count, and it remembers nothing of this. */
export function prove(hash: string, { sudo = SUDO.find((file) => fs.existsSync(file)) ?? SUDO[0], folder = proofFolder() } = {}): boolean {
  if (!/^[0-9a-f]{64}$/.test(hash)) return false;
  const done = spawnSync(sudo, ["-k", "-p", "Password of %p on %h: ", "/bin/sh", "-c", WRITE, "sh", folder, hash], { stdio: "inherit" });
  return done.status === 0 && proven(hash, { folder });
}
