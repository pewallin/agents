// The memory of a project at Claude (claude.ai), as a source a project can follow. We never call
// claude.ai: a job in the user's Claude project copies its memory files to a private repository of
// the user's, and this reads that repository with the user's own Git login (Peter 2026-12-25).
//
//   <repository>, branch claude/notes
//     <folder>/manifest.json     { format: 1, project, method, copiedAt, files: [{ path, bytes, sha256, changedAt? }], leftOut: [] }
//     <folder>/memory/**         the files; MEMORY.md is their index
//     <folder>/threads/          its threads, when the job copies them too (claude-threads.ts)
//
// The copies are written out by an agent there, not copied by a program (it reads its memory only
// through a tool), so a file counts only when it is what the manifest says. Nothing is checked out:
// the files are read out of Git's own store, so no link, filter or hook in the repository does anything.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizedRemote, runGit } from "../program.js";
import { noteHead } from "./claude-notes.js";
import type { CopiedThread } from "./claude-threads.js";
import type { Source, SourceItem } from "./sources.js";

export const CLAUDE_PROJECT = "claude-project";
export const NOTES_BRANCH = "claude/notes";
const LARGEST_FILE = 1024 * 1024;
const LARGEST_THREAD = 8 * LARGEST_FILE;
const REF = "refs/notes-copy";

/** What sources.json keeps of a followed project at Claude. */
export interface Follow { url: string; branch: string; folder: string; fetchedAt: string; commit: string }
interface Manifest { format: 1; project: string; method?: string; copiedAt: string; files: Array<{ path: string; bytes: number; sha256: string; changedAt?: string }>; leftOut?: string[] }

/** Something the user can act on, with a code for the app. */
export class SourceError extends Error {
  constructor(readonly code: string, message: string, readonly details?: Record<string, unknown>) { super(message); }
}

const storeOf = (program: string) => path.join(program, "sources", `${CLAUDE_PROJECT}.git`);

function git(args: string[], env: NodeJS.ProcessEnv = {}, timeout = 60_000) {
  const result = spawnSync("git", args, {
    timeout, maxBuffer: 64 * LARGEST_FILE, windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https:ssh:file", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -oBatchMode=yes", LC_ALL: "C", ...env },
  });
  return { ok: result.status === 0, out: result.stdout ?? Buffer.alloc(0), error: String(result.stderr ?? "").trim() || result.error?.message || "" };
}

/** An address Git may be given: no option, no helper program, and no password that would be kept. */
export function checkedAddress(url: string): string {
  const address = url.trim();
  if (/^https:\/\/[^/@\s]+\/\S+$/i.test(address) || /^ssh:\/\/[^\s:/-][^\s:/]*(:\d+)?\/\S+$/i.test(address) || /^[\w.]+@[\w][\w.-]*:[^\s:-]\S*$/.test(address) || path.isAbsolute(address)) return address;
  if (/^https:\/\/[^/\s]*@/i.test(address)) throw new SourceError("badAddress", "Leave the user name and password out of the address: your own Git login is used.");
  throw new SourceError("badAddress", "The repository's address is an https:// or SSH one, as on its page.");
}

/**
 * Whether anyone can read it: asked without any login. The caller has just read it with the user's,
 * so being asked for one means private. undefined: could not tell.
 */
export function isPublic(address: string): boolean | undefined {
  const https = /^https:/i.test(address) ? address : /^(ssh:\/\/)?[\w.]+@/i.test(address) ? `https://${normalizedRemote(address).replace(/^([^/]+):\d+/, "$1")}` : undefined;
  if (!https) return undefined;
  const nowhere = fs.mkdtempSync(path.join(os.tmpdir(), "agents-nologin-"));
  try {
    const seen = git(["-c", "credential.helper=", "-c", "core.askPass=", "ls-remote", "--", https], {
      HOME: nowhere, USERPROFILE: nowhere, XDG_CONFIG_HOME: nowhere, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_CONFIG_PARAMETERS: "", GIT_ASKPASS: "", SSH_ASKPASS: "",
    }, 20_000);
    if (seen.ok) return true;
    return /could not read Username|Authentication failed|terminal prompts disabled/i.test(seen.error) ? false : undefined;
  } finally {
    fs.rmSync(nowhere, { recursive: true, force: true });
  }
}

/** The files of a commit under a folder ("" for all), by their path below it. Links are left out. */
function filesAt(store: string, commit: string, folder: string): Map<string, { object: string; bytes: number }> {
  const listed = git(["-C", store, "ls-tree", "-r", "-l", "-z", "--full-tree", commit, ...(folder ? ["--", `:(literal)${folder}/`] : [])]);
  if (!listed.ok) throw new SourceError("sourceUnreadable", `The copy of the notes could not be read: ${listed.error}`);
  const files = new Map<string, { object: string; bytes: number }>();
  for (const line of listed.out.toString("utf8").split("\0")) {
    const found = /^100\d{3} blob ([0-9a-f]+) +(\d+)\t([\s\S]+)$/.exec(line);
    if (found) files.set(folder ? found[3].slice(folder.length + 1) : found[3], { object: found[1], bytes: Number(found[2]) });
  }
  return files;
}

function contents(store: string, objects: string[]): Buffer[] {
  if (!objects.length) return [];
  const result = spawnSync("git", ["-C", store, "cat-file", "--batch"], { input: `${objects.join("\n")}\n`, maxBuffer: 256 * LARGEST_FILE, timeout: 60_000, windowsHide: true });
  if (result.status !== 0) throw new SourceError("sourceUnreadable", "The copy of the notes could not be read.");
  let at = 0;
  return objects.map(() => {
    const end = result.stdout.indexOf(10, at);
    const bytes = Number(result.stdout.subarray(at, end).toString().split(" ")[2]);
    const text = result.stdout.subarray(end + 1, end + 1 + bytes);
    at = end + 1 + bytes + 1;
    return text;
  });
}

function manifestOf(text: Buffer): Manifest {
  let found: Partial<Manifest> | undefined;
  try { found = JSON.parse(text.toString("utf8")) as Partial<Manifest>; } catch { /* said below */ }
  const files = found?.files;
  if (found?.format !== 1 || typeof found.project !== "string" || typeof found.copiedAt !== "string" || !Array.isArray(files) || !files.every((file) => file && typeof file.path === "string" && typeof file.sha256 === "string")) {
    throw new SourceError("badManifest", "The list of the copied files (manifest.json) is not one this version can read.");
  }
  return found as Manifest;
}

/** Brings the branch here, and says which of its folders hold a project's notes. */
function fetchInto(store: string, address: string, branch: string): { commit: string; folders: string[] } {
  if (!git(["check-ref-format", `refs/heads/${branch}`]).ok) throw new SourceError("badAddress", `'${branch}' is no branch name.`);
  fs.mkdirSync(path.dirname(store), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(store)) {
    const made = git(["init", "-q", "--bare", "--", store]);
    if (!made.ok) throw new SourceError("sourceUnreadable", made.error);
    if (process.platform !== "win32") fs.chmodSync(store, 0o700);
  }
  const fetched = git(["-C", store, "-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "-q", "--no-tags", "--no-recurse-submodules", "--depth", "1", "--", address, `+refs/heads/${branch}:${REF}`]);
  if (!fetched.ok) {
    if (/couldn't find remote ref/i.test(fetched.error)) throw new SourceError("noNotes", `The repository has no branch ${branch}. Claude makes it when it copies the memory.`);
    throw new SourceError("noAccess", `The repository could not be read with your Git login: ${fetched.error.split("\n").at(-1)}`);
  }
  const commit = runGit(store, ["rev-parse", REF]);
  const folders = [...filesAt(store, commit, "").keys()].filter((file) => /^[^/]+\/manifest\.json$/.test(file)).map((file) => path.posix.dirname(file));
  return { commit, folders };
}

/** Follows a repository with notes. `isPrivate`: the user has said so, where it cannot be seen. */
export function followClaudeProject(program: string, given: { url: string; branch?: string; folder?: string; isPrivate?: boolean }, codeFolders: string[], now = new Date()): Follow {
  const url = checkedAddress(given.url);
  const branch = given.branch || NOTES_BRANCH;
  const same = (folder: string) => runGit(folder, ["config", "--get-regexp", "^remote\\..*\\.(push)?url$"]).split("\n").some((line) => line && normalizedRemote(line.slice(line.indexOf(" ") + 1)) === normalizedRemote(url));
  if (codeFolders.some(same)) throw new SourceError("codeRepository", "That is this project's code repository. Notes need a private repository of their own.");
  // Into a store of its own until everything about it is right.
  const store = storeOf(program);
  const trial = `${store}.${process.pid}.new`;
  try {
    const { commit, folders } = fetchInto(trial, url, branch);
    const open = isPublic(url);
    if (open) throw new SourceError("publicRepository", "Anyone can read that repository. Notes are private: make it private, or use another.");
    if (open === undefined && !given.isPrivate) throw new SourceError("maybePublic", "It cannot be seen whether that repository is private. Check it, and add --private if it is.");
    const folder = given.folder ?? (folders.length === 1 ? folders[0] : undefined);
    if (!folders.length) throw new SourceError("noNotes", `No folder on ${branch} has a manifest.json.`);
    if (!folder || !folders.includes(folder)) throw new SourceError("whichFolder", `Name the project's folder with --folder: ${folders.join(", ")}.`, { folders });
    const follow = { url, branch, folder, fetchedAt: now.toISOString(), commit };
    claudeProject(trial, follow);
    fs.rmSync(store, { recursive: true, force: true });
    fs.renameSync(trial, store);
    return follow;
  } finally {
    fs.rmSync(trial, { recursive: true, force: true });
  }
}

/** What following it would give, before there is a project for it: nothing of it stays here. */
export function lookAtClaudeProject<T>(given: Parameters<typeof followClaudeProject>[1], codeFolders: string[], look: (source: Source, follow: Follow) => T): T {
  const nowhere = fs.mkdtempSync(path.join(os.tmpdir(), "agents-look-"));
  try {
    const follow = followClaudeProject(nowhere, given, codeFolders);
    return look(followedClaudeProject(nowhere, follow), follow);
  } finally {
    fs.rmSync(nowhere, { recursive: true, force: true });
  }
}

/** The newest copy of a followed project. A repository made public since is not read on. */
export function fetchClaudeProject(program: string, follow: Follow, now = new Date()): Follow {
  if (isPublic(follow.url)) throw new SourceError("publicRepository", "Anyone can read the repository with the notes now. Make it private again.");
  const store = storeOf(program);
  const { commit } = fetchInto(store, follow.url, follow.branch);
  const next = { ...follow, commit, fetchedAt: now.toISOString() };
  // A copy that cannot be read does not take the place of one that can.
  claudeProject(store, next);
  return next;
}

export const forgetClaudeProject = (program: string) => fs.rmSync(storeOf(program), { recursive: true, force: true });

/** The followed notes as they were last fetched; nothing is asked of the network. */
export function followedClaudeProject(program: string, follow: Follow): Source {
  return claudeProject(storeOf(program), follow);
}

/** Of the copy as it was last fetched: the cloud session that makes it, and the request it answers last. */
export function copyState(program: string, follow: Follow): { session?: string; answered?: string } {
  const store = storeOf(program);
  const list = filesAt(store, follow.commit, follow.folder).get("threads/manifest.json");
  if (!list) return {};
  let listed: { copyThread?: { session?: unknown }; answered?: unknown } | undefined;
  try { listed = JSON.parse(contents(store, [list.object])[0].toString("utf8")); } catch { /* copiedThreads says it */ }
  const session = listed?.copyThread?.session;
  return {
    ...(typeof session === "string" && /^(cse|session)_\w+$/.test(session) ? { session } : {}),
    ...(typeof listed?.answered === "string" ? { answered: listed.answered } : {}),
  };
}

/** The threads in the copy as it was last fetched; none when its job copies only the memory. One
 *  that is not what the list says has no text. */
export function copiedThreads(program: string, follow: Follow): CopiedThread[] {
  const store = storeOf(program);
  const files = filesAt(store, follow.commit, follow.folder);
  const list = files.get("threads/manifest.json");
  if (!list) return [];
  let listed: unknown;
  try { listed = JSON.parse(contents(store, [list.object])[0].toString("utf8")); } catch { /* said below */ }
  const { format, threads } = (listed ?? {}) as { format?: number; threads?: Array<Partial<Record<"id" | "title" | "createdAt" | "resolvedAt" | "sha256", string | null>>> };
  if (format !== 1 || !Array.isArray(threads)) throw new SourceError("badManifest", "The list of the copied threads (threads/manifest.json) is not one this version can read.");
  const there = threads.filter((thread) => /^\w+$/.test(thread?.id ?? "") && typeof thread.sha256 === "string");
  const readable = there.filter((thread) => (files.get(`threads/${thread.id}.txt`)?.bytes ?? Infinity) <= LARGEST_THREAD);
  const texts = new Map(contents(store, readable.map((thread) => files.get(`threads/${thread.id}.txt`)!.object)).map((text, at) => [readable[at].id, text]));
  return there.map((thread) => {
    const text = texts.get(thread.id);
    const same = text && crypto.createHash("sha256").update(text).digest("hex") === thread.sha256;
    const said = (key: "title" | "createdAt" | "resolvedAt") => (typeof thread[key] === "string" ? { [key]: thread[key] } : {});
    return { id: thread.id!, sha256: thread.sha256!, text: same ? text.toString("utf8") : undefined, ...said("title"), ...said("createdAt"), ...said("resolvedAt") };
  });
}

function claudeProject(store: string, follow: Follow): Source {
  const files = filesAt(store, follow.commit, follow.folder);
  const list = files.get("manifest.json");
  if (!list || list.bytes > LARGEST_FILE) throw new SourceError("badManifest", "The list of the copied files (manifest.json) is missing.");
  const manifest = manifestOf(contents(store, [list.object])[0]);
  const listed = new Map(manifest.files.map((file) => [file.path, file]));
  const there = [...files].filter(([name, file]) => name.startsWith("memory/") && name.endsWith(".md") && file.bytes <= LARGEST_FILE).map(([name, file]) => ({ id: name.slice("memory/".length), object: file.object }));
  const texts = new Map<string, Buffer>();
  const bodies = contents(store, there.map((file) => file.object));
  const items = there.map(({ id }, at): SourceItem => {
    const text = bodies[at];
    texts.set(id, text);
    const said = listed.get(id);
    const sha256 = crypto.createHash("sha256").update(text).digest("hex");
    const head = noteHead(text.toString("utf8"));
    return {
      id, kind: id === "MEMORY.md" ? "index" : "note", title: head.title ?? path.posix.basename(id, ".md"), ...(head.summary ? { summary: head.summary } : {}), ...(head.type ? { type: head.type } : {}),
      updatedAt: said?.changedAt ?? manifest.copiedAt, bytes: text.length, sha256,
      ...(said?.sha256 === sha256 ? {} : { problem: said ? "differs" as const : "unlisted" as const }),
    };
  });
  // In the list but not there (or too large to be a note): said, so that nobody takes the copy for whole.
  for (const file of manifest.files) {
    if (file.path.endsWith(".md") && !texts.has(file.path)) items.push({ id: file.path, kind: "note", title: path.posix.basename(file.path, ".md"), updatedAt: file.changedAt ?? manifest.copiedAt, bytes: file.bytes, sha256: file.sha256, problem: "missing" });
  }
  items.sort((a, b) => a.id.localeCompare(b.id));
  const leftOut = Array.isArray(manifest.leftOut) ? manifest.leftOut.filter((file) => typeof file === "string") : [];
  return {
    kind: CLAUDE_PROJECT, ref: `${follow.url}#${follow.branch}:${follow.folder}`, title: `${manifest.project} at Claude`, mode: "follow", items,
    copiedAt: manifest.copiedAt, fetchedAt: follow.fetchedAt, ...(leftOut.length ? { leftOut } : {}),
    read: (id) => texts.get(id)!.toString("utf8"),
  };
}
