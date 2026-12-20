// The record host on this computer's loopback (record contract, contract.ts): one project's pages
// for any client that holds its token, with no app in between. It serves
//
//   GET  /  and /assets/…       the page bundle (dist-web/acp-view); a page opens as
//                               /?page=record&program=<dir>&task=<task>#token=<token>
//   POST /api/record            a contract request → its reply
//   GET  /api/record/events     the stream's lines as server-sent events: hello, what the host
//                               holds, then each change (EventSource: the token in ?token=)
//   the chips' lookups          /api/resolve, /api/peek/…, as the chat view's host has them
//
// `agents project watch --serve` starts it beside the stream (the app's pages get their chips from
// it), and `agents project host --program <dir>` alone, for a client with no app. It listens on
// 127.0.0.1 with a token of its own, and ends with the process that started it: no daemon.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { handlePeek, sendJson, tokensMatch } from "../acp-host.js";
import { getResourceRoot, isCompiledBinary } from "../paths.js";
import { hello, parseRequest, failed } from "./contract.js";
import { RecordSession, type SessionOptions } from "./session.js";
import { RecordStore } from "./store.js";

/** The app's record pages ask from their own scheme: the answers say they may read them. */
const PAGE_ORIGIN = "agents-page://local";

/** The biggest request body: a send carries pasted files' bytes. */
const LARGEST_BODY = 48 * 1024 * 1024;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".woff2": "font/woff2", ".wasm": "application/wasm",
};

/** Where the page bundle is: the binary's acp-view, else this checkout's dist-web. */
export function pageBundleRoot(): string {
  if (process.env.AGENTS_ACP_VIEW_ROOT) return process.env.AGENTS_ACP_VIEW_ROOT;
  const root = getResourceRoot();
  return isCompiledBinary() ? path.join(root, "acp-view") : path.join(root, "dist-web", "acp-view");
}

export interface RecordHost {
  url: string;
  token: string;
  cwd: string;
  store: RecordStore;
  session: RecordSession;
  /** Hands a line of the stream to every subscriber. */
  publish: (line: Record<string, unknown>) => void;
  close: () => void;
}

export interface RecordHostOptions extends SessionOptions {
  /** The project's folder, which the chips' lookups read in. */
  cwd: string;
  /** The store the host answers from; a stream that feeds one gives it, else the host's own. */
  store?: RecordStore;
  webRoot?: string;
  log?: (message: string) => void;
}

export function startRecordHost(program: string, options: RecordHostOptions): Promise<RecordHost> {
  const token = randomBytes(24).toString("hex");
  const store = options.store ?? new RecordStore(program);
  const subscribers = new Set<ServerResponse>();
  const publish = (line: Record<string, unknown>) => {
    const event = `data: ${JSON.stringify(line)}\n\n`;
    for (const subscriber of subscribers) subscriber.write(event);
  };
  const session = new RecordSession(program, store, { ...options, publish: (line) => { options.publish?.(line); publish(line); } });
  const webRoot = path.resolve(options.webRoot ?? pageBundleRoot());
  const log = options.log ?? (() => {});
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("Access-Control-Allow-Origin", PAGE_ORIGIN);
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (!url.pathname.startsWith("/api/")) { serveBundle(webRoot, url, request, response); return; }
    // An <img> and an EventSource carry the token in the query; a fetch in its header.
    const given = request.headers.authorization?.replace(/^Bearer\s+/i, "") ?? url.searchParams.get("token");
    if (!tokensMatch(token, given)) { response.writeHead(401, { "Cache-Control": "no-store" }).end(); return; }
    const fail = (status: number) => (error: unknown) => sendJson(response, status, { message: error instanceof Error ? error.message : String(error) });
    try {
      if (url.pathname === "/api/record" && request.method === "POST") {
        readBody(request).then(async (text) => {
          let body: unknown;
          try { body = JSON.parse(text); } catch { sendJson(response, 400, failed(undefined, "usage", "The body is not JSON.")); return; }
          const parsed = parseRequest(body);
          if (!parsed) { sendJson(response, 400, failed(undefined, "usage", "Not a request of the record contract.")); return; }
          sendJson(response, 200, await session.handle(parsed));
        }).catch(fail(400));
        return;
      }
      if (url.pathname === "/api/record/events" && request.method === "GET") {
        response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
        response.write(`data: ${JSON.stringify(hello(program, session.project()))}\n\n`);
        for (const line of store.snapshot()) response.write(`data: ${JSON.stringify(line)}\n\n`);
        subscribers.add(response);
        const beat = setInterval(() => response.write(": beat\n\n"), 15_000);
        request.on("close", () => { clearInterval(beat); subscribers.delete(response); });
        return;
      }
      const handled = handlePeek(request, response, url, {
        cwd: options.cwd, token, paneId: "", origin: `http://127.0.0.1:${port()}`, log, events: new Set(),
        // A record page has no pane of its own to open things in: those stay the app's.
        appControl: undefined as never, reviews: { put: () => "", get: () => undefined } as never,
      }, fail);
      if (!handled) sendJson(response, 404, { message: "not served here" });
    } catch (error) {
      fail(500)(error);
    }
  });
  const port = () => { const value = server.address(); return typeof value === "object" && value ? value.port : 0; };
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      url: `http://127.0.0.1:${port()}`, token, cwd: options.cwd, store, session, publish,
      close: () => { for (const subscriber of subscribers) subscriber.end(); server.close(); },
    }));
  });
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > LARGEST_BODY) { reject(new Error("The request is too big.")); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

/** The bundle's files, read-only, nothing outside it; every other address is the page's shell. */
function serveBundle(webRoot: string, url: URL, request: IncomingMessage, response: ServerResponse): void {
  const isAsset = url.pathname.startsWith("/assets/");
  const file = path.normalize(path.join(webRoot, isAsset ? decodeURIComponent(url.pathname) : "/index.html"));
  if (!file.startsWith(webRoot + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404, { "Cache-Control": "no-store" }).end("not found");
    return;
  }
  response.writeHead(200, {
    "Content-Type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
    "Cache-Control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...(isAsset ? {} : { "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" }),
  });
  if (request.method === "HEAD") { response.end(); return; }
  response.end(fs.readFileSync(file));
}
