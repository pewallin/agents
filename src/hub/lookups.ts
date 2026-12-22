// What a hub's client may look up of a project beside its record: the files, pictures, commits and
// beads its pages name. An address not listed here is not served.
//
// The app's own page host (acp-host.ts handlePeek) answers a view on the same computer and reads
// what that computer's user can point it at. A hub's client is somewhere else and was let in to
// some projects, so here a file is one of the project's own (ProjectFiles), a name that is none of
// them is unknown, whether or not something is there, and the hub fetches no web page for a client:
// it would reach servers of this computer and its network that the client cannot.
import { execFile } from "node:child_process";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { sendJson } from "../acp-host.js";
import { commitInfo, IMAGE_EXTENSIONS, inside, insideAttachments, peekFile, programsRoot, readBeads, readText, resolveNames, saveAttachment } from "../acp-peek.js";
import { USER_ATTACHMENT_MAX_BYTES } from "../app-control/post.js";
import { readBody } from "../record-host/http.js";
import { hubFolder } from "./clients.js";

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".bmp": "image/bmp", ".ico": "image/x-icon", ".tif": "image/tiff", ".tiff": "image/tiff", ".heic": "image/heic",
};
const LARGEST_IMAGE = 32 * 1024 * 1024;
const MOST_NAMES = 400;

/** The files of a project that its clients may read: those in its working folder and in its record's
 *  folder. Never another project's, also when the working folder has them all below it. */
export class ProjectFiles {
  constructor(readonly cwd: string, readonly program: string) {}

  /** The real path of a file of the project's, from an absolute path or one relative to its working
   *  folder (links followed first); undefined for anything else. */
  own(name: string): string | undefined {
    const found = inside(this.cwd, name) ?? (path.isAbsolute(name) ? inside(this.program, name) : null);
    if (!found) return undefined;
    // The record's folder but for what runs its agents; no other project's, and not the hub's own.
    if (inside(this.program, found)) return inside(path.join(this.program, ".run"), found) ? undefined : found;
    return inside(programsRoot(), found) || inside(hubFolder(), found) ? undefined : found;
  }

  /** As `own`, and a file sent with a message from a page (kept beside the projects). */
  shown(name: string): string | undefined {
    return this.own(name) ?? insideAttachments(name) ?? undefined;
  }
}

const listed = new Map<string, { at: number; files: Promise<string[]> }>();

/** The working folder's files as git lists them, kept ten seconds: where a bare name is looked for. */
function gitFiles(cwd: string): Promise<string[]> {
  const kept = listed.get(cwd);
  if (kept && Date.now() - kept.at < 10_000) return kept.files;
  const files = new Promise<string[]>((resolve) => {
    execFile("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd, maxBuffer: 32 * 1024 * 1024, timeout: 5000 }, (error, stdout) => resolve(error ? [] : stdout.split("\n").filter(Boolean)));
  });
  listed.set(cwd, { at: Date.now(), files });
  return files;
}

/** What names on a page stand for, of this project alone. */
export async function resolveOwn(names: string[], files: ProjectFiles): Promise<Record<string, unknown>> {
  const found = await resolveNames(names, { cwd: files.cwd, files: () => gitFiles(files.cwd), bases: async () => [files.program] });
  return Object.fromEntries(Object.entries(found).map(([name, target]) => [name, target && "path" in target && !files.shown(target.path) ? null : target]));
}

/** Answers a lookup; false for an address that is none. */
export function answerLookup(request: IncomingMessage, response: ServerResponse, url: URL, files: ProjectFiles): boolean {
  const asked = `${request.method} ${url.pathname}`;
  const param = (name: string) => url.searchParams.get(name) ?? "";
  const none = (message: string) => sendJson(response, 404, { message });
  const failed = (error: unknown) => sendJson(response, 400, { message: error instanceof Error ? error.message : String(error) });
  switch (asked) {
    case "POST /api/resolve":
      readBody(request, 256 * 1024).then(async (text) => {
        const names: unknown = JSON.parse(text)?.names;
        if (!Array.isArray(names)) throw new Error("names are needed");
        sendJson(response, 200, { resolved: await resolveOwn(names.filter((name): name is string => typeof name === "string").slice(0, MOST_NAMES), files) });
      }).catch(failed);
      return true;
    case "GET /api/peek/file": {
      const file = files.own(param("path"));
      const peek = file && peekFile(files.cwd, file, Number(param("line")) || undefined);
      if (peek) sendJson(response, 200, peek); else none("no such text file in the project");
      return true;
    }
    case "GET /api/text": {
      const file = files.own(param("path"));
      const text = file ? readText(files.cwd, file) : null;
      if (text !== null) sendJson(response, 200, { text }); else none("no such text file in the project");
      return true;
    }
    case "GET /api/raw": {
      const file = files.shown(param("path"));
      const extension = file ? path.extname(file).toLowerCase() : "";
      const stat = file ? fs.statSync(file, { throwIfNoEntry: false }) : undefined;
      if (!file || !IMAGE_EXTENSIONS.has(extension) || !IMAGE_TYPES[extension] || !stat?.isFile() || stat.size > LARGEST_IMAGE) { none("no such picture in the project"); return true; }
      response.writeHead(200, {
        "Content-Type": IMAGE_TYPES[extension], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        // A drawing (SVG) opened by itself runs nothing and loads nothing.
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "Cross-Origin-Resource-Policy": "same-origin",
      });
      response.end(fs.readFileSync(file));
      return true;
    }
    case "POST /api/attachment":
      readBody(request, 40 * 1024 * 1024).then((text) => {
        const { name, data } = (JSON.parse(text) ?? {}) as { name?: unknown; data?: unknown };
        if (typeof data !== "string") throw new Error("data is needed");
        const bytes = Buffer.from(data, "base64");
        if (bytes.length > USER_ATTACHMENT_MAX_BYTES) throw new Error("The file is too big (20 MB at most).");
        sendJson(response, 200, { path: saveAttachment(typeof name === "string" ? name : "pasted", bytes) });
      }).catch(failed);
      return true;
    case "GET /api/link": {
      let site = "";
      try { site = new URL(param("url")).host.replace(/^www\./, ""); } catch { /* no address */ }
      sendJson(response, 200, { title: null, site });
      return true;
    }
  }
  const commit = asked.match(/^GET \/api\/commit\/([0-9a-f]{7,40})$/);
  if (commit) {
    commitInfo(files.cwd, commit[1]).then((value) => { if (value) sendJson(response, 200, value); else none("no such commit"); }, () => none("no such commit"));
    return true;
  }
  const bead = asked.match(/^GET \/api\/bead\/([A-Za-z0-9._-]+)$/);
  if (bead) {
    const found = readBeads(files.cwd).get(bead[1]);
    if (found) sendJson(response, 200, found); else none("no such bead");
    return true;
  }
  return false;
}
