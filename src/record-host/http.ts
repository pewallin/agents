// What a record host answers over HTTP, the same on this computer's loopback (loopback.ts) and from
// a hub (src/hub/server.ts): the page bundle, the contract's requests, its lines as server-sent
// events, and the chips' lookups in the project's folder. Who may ask is the caller's to have
// checked: nothing here reads a token.
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { handlePeek, sendJson } from "../acp-host.js";
import { failed, parseRequest, recordName, type RecordReply, type RecordRequest } from "./contract.js";
import type { Follow, Line } from "./streams.js";

/** The biggest request body: a send carries pasted files' bytes. */
const LARGEST_BODY = 48 * 1024 * 1024;
/** How much a stream may have waiting for a client. */
const LARGEST_BACKLOG = 16 * 1024 * 1024;
/** How often a stream with nothing to say says so, so each end knows the other is there. */
export const BEAT_MS = 15_000;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".woff2": "font/woff2", ".wasm": "application/wasm",
};

/** The token a request carries: a fetch's in its header; an <img> and an EventSource can only have
 *  it in the query. */
export function givenToken(request: IncomingMessage, url: URL): string | null {
  return request.headers.authorization?.replace(/^Bearer\s+/i, "") ?? url.searchParams.get("token");
}

export interface HostParts {
  handle: (request: RecordRequest) => Promise<RecordReply>;
  follow: (which: Follow, send: (line: Line) => void) => () => void;
  /** Asked before a stream says anything, and at every beat; false ends it (a client whose key was
   *  taken back). */
  still?: () => boolean;
  /** Answers what else a page asks (the files, commits and beads it names); false for none of its. */
  lookup: (request: IncomingMessage, response: ServerResponse, url: URL) => boolean;
}

/** The lookups as the app's pane host answers them, for a page on this computer. */
export function peekLookup(peek: { cwd: string; token: string; origin: string; log: (message: string) => void }): HostParts["lookup"] {
  return (request, response, url) => handlePeek(request, response, url, {
    ...peek, paneId: "", events: new Set(),
    // A record page has no pane of its own to open things in: those stay the app's.
    appControl: undefined as never, reviews: { put: () => "", get: () => undefined } as never,
  }, (status) => (error) => sendJson(response, status, { message: error instanceof Error ? error.message : String(error) }));
}

/** Answers a request under /api/ for one project; whoever asks has been let in already. */
export function answerHostRequest(request: IncomingMessage, response: ServerResponse, url: URL, parts: HostParts): void {
  try {
    if (url.pathname === "/api/record" && request.method === "POST") { answerRecord(request, response, parts.handle); return; }
    if (url.pathname === "/api/record/events" && request.method === "GET") {
      const record = url.searchParams.has("record") ? recordName(url.searchParams.get("record")) : undefined;
      if (url.searchParams.has("record") && !record) { sendJson(response, 400, failed(undefined, "usage", "record is \"coordinator\" or a thread's task.")); return; }
      const after = url.searchParams.get("after");
      streamLines(request, response, (send) => parts.follow({ ...(record ? { record } : {}), ...(after ? { after } : {}), ...(url.searchParams.has("rows") ? { rows: true } : {}) }, send), parts.still);
      return;
    }
    if (!parts.lookup(request, response, url)) sendJson(response, 404, { message: "not served here" });
  } catch (error) {
    sendJson(response, 500, { message: error instanceof Error ? error.message : String(error) });
  }
}

/** A contract request in a body, and its reply. */
export function answerRecord(request: IncomingMessage, response: ServerResponse, handle: HostParts["handle"]): void {
  readBody(request).then(async (text) => {
    let body: unknown;
    try { body = JSON.parse(text); } catch { sendJson(response, 400, failed(undefined, "usage", "The body is not JSON.")); return; }
    const parsed = parseRequest(body);
    if (!parsed) { sendJson(response, 400, failed(undefined, "usage", "Not a request of the record contract.")); return; }
    sendJson(response, 200, await handle(parsed));
  }).catch((error) => sendJson(response, 400, { message: error instanceof Error ? error.message : String(error) }));
}

/** Lines as server-sent events until either end goes. */
export function streamLines(request: IncomingMessage, response: ServerResponse, follow: (send: (line: Line) => void) => () => void, still: () => boolean = () => true): void {
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  // What the host holds goes out at once, before the client can have read any of it: however much a
  // big project has, that is no sign of a client that stopped reading.
  let allowed = Infinity;
  const end = follow((line) => {
    if (!still()) { response.end(); return; }
    response.write(`data: ${JSON.stringify(line)}\n\n`);
    // A client that stopped reading (a phone gone out of reach) is let go, not kept for: it goes
    // on from its last entry when it is back.
    if (response.writableLength > allowed) response.destroy();
  });
  allowed = response.writableLength + LARGEST_BACKLOG;
  const beat = setInterval(() => { if (still()) response.write(": beat\n\n"); else response.end(); }, BEAT_MS);
  response.on("close", () => { clearInterval(beat); end(); });
}

/** A request's whole body, as text; refused when it is bigger than `largest`. */
export function readBody(request: IncomingMessage, largest = LARGEST_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > largest) { reject(new Error("The request is too big.")); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

/** The bundle's files as they go over a network, made once each: they never change while served. */
const packed = new Map<string, Buffer>();
const PACKS = new Set([".js", ".mjs", ".css", ".json", ".svg"]);

/** The bundle's files, read-only, nothing outside it; every other address is the page's shell.
 *  `pack` sends its scripts and styles compressed, for a client that is not on this computer. */
export function serveBundle(webRoot: string, url: URL, request: IncomingMessage, response: ServerResponse, pack = false): void {
  const isAsset = url.pathname.startsWith("/assets/");
  let asked = "/index.html";
  if (isAsset) try { asked = decodeURIComponent(url.pathname); } catch { asked = "/assets/"; }
  const file = path.normalize(path.join(webRoot, asked));
  if (!file.startsWith(webRoot + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404, { "Cache-Control": "no-store" }).end("not found");
    return;
  }
  const small = pack && isAsset && PACKS.has(path.extname(file)) && /\bgzip\b/.test(String(request.headers["accept-encoding"] ?? ""));
  response.writeHead(200, {
    ...(small ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}),
    "Content-Type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
    "Cache-Control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...(isAsset ? {} : { "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" }),
  });
  if (request.method === "HEAD") { response.end(); return; }
  if (small && !packed.has(file)) packed.set(file, gzipSync(fs.readFileSync(file)));
  response.end(small ? packed.get(file) : fs.readFileSync(file));
}
