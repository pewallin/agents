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
export interface Asked { card: string; text: string; options?: string[]; kinds?: string[]; tool?: unknown; rule?: unknown }

export function requestHash(program: string, asked: Asked, option: string): string {
  const { card, text, options, kinds, tool, rule } = asked;
  return crypto.createHash("sha256").update(JSON.stringify([2, fs.realpathSync(program), card, text, options ?? null, kinds ?? null, tool ?? null, rule ?? null, option])).digest("hex");
}

/** A folder of this user's that root alone writes. */
export function rootFolder(name: "approvals" | "always-allowed", uid = os.userInfo().uid, platform = process.platform): string {
  return path.join(platform === "darwin" ? "/private/var/db/agents-next" : "/var/lib/agents-next", String(uid), name);
}
/** The one of the proofs. */
export const proofFolder = (): string => rootFolder("approvals");

/** Whether root alone could have written it: the file, and every folder it lies in. */
export function rootsAlone(file: string, owner: number): boolean {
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
  if (!HASH.test(hash) || !alone(file)) return false;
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

/** What root runs: makes the folders, lets go of old proofs, and writes the new one, with a rule for always when one is given. */
const WRITE = 'umask 022 && mkdir -p "$1" && find "$1" -type f -mmin +60 -exec rm -f {} + && : > "$1/$2" && if [ -n "$3" ]; then mkdir -p "$3" && printf %s "$5" > "$3/$4"; fi';
const PROMPT = "Password of %p on %h: ";
const HASH = /^[0-9a-f]{64}$/;
const ourSudo = () => SUDO.find((file) => fs.existsSync(file)) ?? SUDO[0];

/** A rule of the list only root writes (always.ts): its folder, its name and its text. */
export interface RootRule { folder: string; hash: string; text: string }

/** Runs a program as root, asking for the password every time: what sudo remembers from before does not
 *  count, and it remembers nothing of this. At this terminal, or with the password an app asked for, which
 *  goes on sudo's stdin, never in a command line or the environment, where others here can read it. */
function asRoot(sudo: string, words: string[], password: string | undefined): boolean {
  const asked = password === undefined
    ? spawnSync(sudo, ["-k", "-p", PROMPT, ...words], { stdio: "inherit" })
    // One line is one try: a password with more in it would be taken for a second.
    : /[\r\n]/.test(password) ? undefined : spawnSync(sudo, ["-k", "-S", "-p", "", ...words], { input: `${password}\n`, stdio: ["pipe", "ignore", "ignore"] });
  return asked?.status === 0;
}

/** Asks for the password (or a finger) and writes the proof; false when it was not given. */
export function prove(hash: string, { sudo = ourSudo(), folder = proofFolder(), always = undefined as RootRule | undefined, password = undefined as string | undefined } = {}): boolean {
  if (!HASH.test(hash) || (always && !HASH.test(always.hash))) return false;
  const rule = always ? [always.folder, always.hash, always.text] : [];
  return asRoot(sudo, ["/bin/sh", "-c", WRITE, "sh", folder, hash, ...rule], password) && proven(hash, { folder });
}

/** The user's choice that every yes takes the password: a file only root writes, so no agent turns it off. */
const askAlwaysFile = (): string => path.join(path.dirname(proofFolder()), "ask-always");
export const asksAlways = (file = askAlwaysFile(), alone = (each: string) => rootsAlone(each, 0)): boolean => alone(file);

/** Turns it on or off, with the password; false when it was not given. */
export function setAsksAlways(on: boolean, { sudo = ourSudo(), file = askAlwaysFile(), password = undefined as string | undefined } = {}): boolean {
  const words = on ? ["/bin/sh", "-c", 'umask 022 && mkdir -p "$1" && : > "$2"', "sh", path.dirname(file), file] : ["/bin/rm", "-f", file];
  return asRoot(sudo, words, password) && asksAlways(file) === on;
}

/** An approval level an agent of a project may be given, as a request that is proven. */
export function levelHash(program: string, level: string): string {
  return crypto.createHash("sha256").update(JSON.stringify(["level", 1, fs.realpathSync(program), level])).digest("hex");
}

/** Puts a rule on the list only root writes, outside any request: as this computer joins a project with a link
 *  that only the user has (docs/runner.md). With the password, where this computer asks for one. */
export function allowAsRoot({ folder, hash, text }: RootRule, { sudo = ourSudo(), password = undefined as string | undefined } = {}): boolean {
  return HASH.test(hash) && asRoot(sudo, ["/bin/sh", "-c", 'umask 022 && mkdir -p "$1" && printf %s "$3" > "$1/$2"', "sh", folder, hash, text], password);
}

/** Takes a rule off the list only root writes, with the password. */
export function forgetAsRoot(hash: string, folder: string, { sudo = ourSudo(), password = undefined as string | undefined } = {}): boolean {
  return HASH.test(hash) && asRoot(sudo, ["/bin/rm", "-f", path.join(folder, hash)], password);
}
