// The record host on this computer's loopback (record contract, contract.ts): one project's pages
// for any client that holds its token, with no app in between. It serves
//
//   GET  /  and /assets/…       the page bundle (dist-web/acp-view); a page opens as
//                               /?page=record&program=<dir>&task=<task>#token=<token>
//   POST /api/record            a contract request → its reply
//   GET  /api/record/events     the stream's lines as server-sent events: hello, what the host
//                               holds, then each change (EventSource: the token in ?token=);
//                               ?record=&after= for one page's, from its last entry (streams.ts)
//   the chips' lookups          /api/resolve, /api/peek/…, as the chat view's host has them
//
// `agents project watch --serve` starts it beside the stream (the app's pages get their chips from
// it), and `agents project host --program <dir>` alone, for a client with no app. It listens on
// 127.0.0.1 with a token of its own, and ends with the process that started it: no daemon.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { tokensMatch } from "../acp-host.js";
import { getResourceRoot, isCompiledBinary } from "../paths.js";
import { answerHostRequest, givenToken, peekLookup, serveBundle } from "./http.js";
import { RecordSession, type SessionOptions } from "./session.js";
import { RecordStore } from "./store.js";
import { RecordStreams } from "./streams.js";

/** The app's record pages ask from their own scheme: the answers say they may read them. */
const PAGE_ORIGIN = "agents-page://local";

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
  const session: RecordSession = new RecordSession(program, store, { ...options, publish: (line) => { options.publish?.(line); streams.publish(line); } });
  const streams = new RecordStreams({ program, project: () => session.project(), store, ...(options.want ? { want: options.want } : {}) });
  const webRoot = path.resolve(options.webRoot ?? pageBundleRoot());
  const log = options.log ?? (() => {});
  const open = new Set<ServerResponse>();
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("Access-Control-Allow-Origin", PAGE_ORIGIN);
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (!url.pathname.startsWith("/api/")) { serveBundle(webRoot, url, request, response); return; }
    if (!tokensMatch(token, givenToken(request, url))) { response.writeHead(401, { "Cache-Control": "no-store" }).end(); return; }
    open.add(response);
    response.on("close", () => open.delete(response));
    answerHostRequest(request, response, url, {
      handle: (asked) => session.handle(asked),
      follow: (which, send) => streams.follow(which, send),
      lookup: peekLookup({ cwd: options.cwd, token, origin: `http://127.0.0.1:${port()}`, log }),
    });
  });
  const port = () => { const value = server.address(); return typeof value === "object" && value ? value.port : 0; };
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      url: `http://127.0.0.1:${port()}`, token, cwd: options.cwd, store, session, publish: (line) => streams.publish(line),
      close: () => { for (const response of open) response.end(); server.close(); },
    }));
  });
}
