// The hub's HTTP server (docs/hub.md): the projects it was started with, for clients that each hold
// a key (clients.ts). The record contract is the one the loopback host speaks, per project:
//
//   GET  /                              the page bundle, on the list of projects
//   GET  /p/<project>/?page=record&…    a page of a project
//   GET  /assets/…                      the bundle's files
//   GET  /api/record/events             the list of projects as lines: {type: "projects"} at once and
//                                       whenever it changes
//   …    /p/<project>/api/…             what a record host answers (record-host/http.ts)
//
// The bundle is the same for everyone and is served to anyone who can reach the hub; everything under
// an /api/ needs a key. There are no cookies: a browser sends a computer's cookies to every port of
// it, so a page an agent serves there would be handed the key.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { sendJson } from "../acp-host.js";
import { failed, RECORD_CONTRACT, type RecordRequest } from "../record-host/contract.js";
import { answerHostRequest, answerRecord, givenToken, serveBundle, streamLines } from "../record-host/http.js";
import { pageBundleRoot } from "../record-host/loopback.js";
import type { Line } from "../record-host/streams.js";
import type { Clients } from "./clients.js";
import { urlOf } from "./address.js";
import type { HubListing, HubProject } from "./project.js";

export interface HubOptions {
  projects: HubProject[];
  clients: Clients;
  address: string;
  port: number;
  webRoot?: string;
  /** How often the list of projects is looked at while a client follows it. */
  listMs?: number;
  log?: (message: string) => void;
}

export interface Hub { url: string; server: Server; close: () => void }

export function startHub(options: HubOptions): Promise<Hub> {
  const webRoot = path.resolve(options.webRoot ?? pageBundleRoot());
  const projects = new Map(options.projects.map((project) => [project.id, project]));
  const list = new ProjectList(options.projects, options.listMs ?? 1000);
  const log = options.log ?? (() => {});
  const open = new Set<ServerResponse>();
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let url: URL;
    try { url = new URL(request.url ?? "/", "http://hub"); } catch { response.writeHead(400).end(); return; }
    const named = url.pathname.match(/^\/p\/([^/]+)(\/.*)?$/);
    const inside = named ? named[2] ?? "/" : url.pathname;
    if (!inside.startsWith("/api/")) {
      if (request.method !== "GET" && request.method !== "HEAD") { response.writeHead(405).end(); return; }
      if (inside === "/" && !url.search) { response.writeHead(302, { Location: named ? "?page=record" : "/?page=projects", "Cache-Control": "no-store" }).end(); return; }
      url.pathname = inside;
      serveBundle(webRoot, url, request, response, true);
      return;
    }
    const key = givenToken(request, url);
    const client = options.clients.find(key);
    if (!client || !key) { response.writeHead(401, { "Cache-Control": "no-store" }).end(); return; }
    open.add(response);
    response.on("close", () => open.delete(response));
    const still = () => options.clients.find(key) !== undefined;
    if (!named) {
      if (inside === "/api/record/events" && request.method === "GET") { streamLines(request, response, (send) => list.follow(send), still); return; }
      if (inside === "/api/record" && request.method === "POST") { answerRecord(request, response, async (asked) => list.handle(asked)); return; }
      sendJson(response, 404, { message: "not served here" });
      return;
    }
    let project: HubProject | undefined;
    try { project = projects.get(decodeURIComponent(named[1])); } catch { /* no name of ours */ }
    if (!project) { sendJson(response, 404, failed(undefined, "unknownProgram", "The hub has no such project.")); return; }
    const own = project;
    url.pathname = inside;
    answerHostRequest(request, response, url, {
      handle: (asked) => own.handle(asked),
      follow: (which, send) => own.follow(which, send),
      still,
      peek: { cwd: own.cwd, token: key, origin: "", log },
    });
  });
  // An idle connection of a phone gone out of reach is noticed by the system, not kept for good.
  server.on("connection", (socket) => socket.setKeepAlive(true, 30_000));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.address, () => {
      const at = server.address();
      resolve({
        url: urlOf(options.address, typeof at === "object" && at ? at.port : options.port),
        server,
        close: () => {
          list.close();
          for (const project of options.projects) project.close();
          for (const response of open) response.end();
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });
}

/** The hub's projects as lines, looked at only while a client follows them. */
class ProjectList {
  private readonly followers = new Set<(line: Line) => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private last = "";

  constructor(private readonly projects: HubProject[], private readonly everyMs: number) {}

  private read(): HubListing[] {
    return this.projects.flatMap((project) => project.listing() ?? []);
  }

  private line(): Line {
    return { type: "projects", record: "", projects: this.read() };
  }

  follow(send: (line: Line) => void): () => void {
    send({ type: "hello", record: "", contract: RECORD_CONTRACT, ops: ["projects"], actions: [] });
    const now = this.line();
    send(now);
    // Those who follow already are told of a change at the next look, whoever came meanwhile.
    if (!this.followers.size) this.last = JSON.stringify(now);
    this.followers.add(send);
    this.timer ??= setInterval(() => {
      const line = this.line();
      const text = JSON.stringify(line);
      if (text === this.last) return;
      this.last = text;
      for (const follower of this.followers) follower(line);
    }, this.everyMs);
    return () => {
      this.followers.delete(send);
      if (!this.followers.size) this.close();
    };
  }

  handle(request: RecordRequest) {
    if (request.op === "projects") return { type: "reply" as const, record: "" as const, ...(request.id ? { id: request.id } : {}), ok: true, projects: this.read() };
    return failed(request, "usage", "The hub itself lists its projects (op \"projects\"); a project's records are under /p/<project>/.");
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
