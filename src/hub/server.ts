// The hub's HTTP server (docs/hub.md): the projects it was started with, for clients that each hold
// a key (clients.ts). The record contract is the one the loopback host speaks, per project:
//
//   GET  /                              the page bundle, on the list of projects
//   GET  /p/<project>/?page=record&…    a page of a project
//   GET  /assets/…                      the bundle's files
//   GET  /api/record/events             the list of projects as lines: {type: "projects"} at once and
//                                       whenever it changes
//   POST /api/pair                      {invitation}: a link's invitation, for a key of the client's own
//   …    /p/<project>/api/runner/…       one of the user's other computers that runs agents for the
//                                       project (runners.ts), with a key for that alone
//   …    /p/<project>/api/…             what a record host answers (record-host/http.ts), its lookups
//                                       within the project (lookups.ts)
//
// The bundle is the same for everyone and is served to anyone who can reach the hub; everything under
// an /api/ but /api/pair needs a key, in the Authorization header. No page of another site can send
// one (nothing here answers a cross-origin preflight), and there are no cookies: a browser sends a
// computer's cookies to every port of it, so a page an agent serves there would be handed the key. An
// <img> can send no header: its address carries a token that shows that project's pictures to that
// client and nothing else, until the hub stops.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import { sendJson, tokensMatch } from "../acp-host.js";
import { failed, RECORD_CONTRACT, recordName, type RecordRequest } from "../record-host/contract.js";
import { answerHostRequest, answerRecord, readBody, serveBundle, streamLines } from "../record-host/http.js";
import { pageBundleRoot } from "../record-host/loopback.js";
import type { Line } from "../record-host/streams.js";
import type { Client, Clients } from "./clients.js";
import { urlOf } from "./address.js";
import { PROOF_HEADER } from "../runner/proof.js";
import { Load, type Limits } from "./load.js";
import type { HubListing, HubProject } from "./project.js";

export interface HubOptions {
  projects: HubProject[];
  clients: Clients;
  address: string;
  port: number;
  webRoot?: string;
  /** How often the list of projects is looked at while a client follows it. */
  listMs?: number;
  limits?: Limits;
}

/** Connections at once, from everyone together. */
const MOST_CONNECTIONS = 256;

export interface Hub { url: string; server: Server; close: () => void }

export function startHub(options: HubOptions): Promise<Hub> {
  const webRoot = path.resolve(options.webRoot ?? pageBundleRoot());
  const projects = new Map(options.projects.map((project) => [project.id, project]));
  const list = new ProjectList(options.projects, options.listMs ?? 1000);
  const load = new Load(options.limits);
  const secret = randomBytes(32);
  /** What a client's pictures of a project are asked with. */
  const pictures = (client: Client, project: HubProject) => createHmac("sha256", secret).update(`${client.id}\n${project.id}`).digest("base64url");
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
    if (!named && inside === "/api/pair" && request.method === "POST") { pair(options.clients, projects, request, response); return; }
    let project: HubProject | undefined;
    try { project = named ? projects.get(decodeURIComponent(named[1])) : undefined; } catch { /* no name of ours */ }
    const token = url.searchParams.get("token");
    if (token && project && inside === "/api/raw" && request.method === "GET") {
      const own = project;
      if (!options.clients.list().some((client) => client.runner === undefined && tokensMatch(pictures(client, own), token))) { response.writeHead(401, { "Cache-Control": "no-store" }).end(); return; }
      url.pathname = inside;
      own.lookup(request, response, url);
      return;
    }
    const key = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    const signed = options.clients.signed(request.headers.authorization, request.method ?? "", request.url ?? "");
    const client = signed?.client ?? options.clients.find(key);
    if (signed) response.setHeader(PROOF_HEADER, signed.proof);
    if (!client) {
      const refusal = options.clients.refusal(request.headers.authorization, request.method ?? "", request.url ?? "");
      response.writeHead(401, { "Cache-Control": "no-store", ...(refusal ? { [PROOF_HEADER]: refusal } : {}) }).end();
      return;
    }
    options.clients.saw(client);
    const streams = inside === "/api/record/events" || inside === "/api/runner/work";
    const done = load.take(client.id, streams ? "streams" : "requests");
    if (!done) { response.setHeader("Retry-After", "2"); sendJson(response, 429, failed(undefined, "tooMany", "This client asks too much at once. Try again in a moment.")); return; }
    open.add(response);
    response.on("close", () => { open.delete(response); done(); });
    const still = () => options.clients.list().some((each) => each.id === client.id && each.hash === client.hash);
    // A runner's key opens its project's work and nothing else, and no other key opens that. It signs
    // and is never sent: one that came by itself is not from a runner.
    if (client.runner !== undefined || inside.startsWith("/api/runner/")) {
      if (!project && named) { sendJson(response, 404, failed(undefined, "unknownProgram", "The hub does not serve this project.")); return; }
      if (!project || !signed || client.runner !== project.id || !inside.startsWith("/api/runner/")) { sendJson(response, 403, failed(undefined, "refused", "This key is for another use.")); return; }
      url.pathname = inside;
      project.work(client, request, response, url, still);
      return;
    }
    if (!named) {
      if (streams && request.method === "GET") { streamLines(request, response, (send) => list.follow(send), still); return; }
      if (inside === "/api/record" && request.method === "POST") { answerRecord(request, response, async (asked) => list.handle(asked)); return; }
      sendJson(response, 404, { message: "not served here" });
      return;
    }
    if (!project) { sendJson(response, 404, failed(undefined, "unknownProgram", "The hub does not serve this project.")); return; }
    const own = project;
    const record = recordName(url.searchParams.get("record"));
    if (streams && record && !own.has(record)) { sendJson(response, 404, failed(undefined, "unknownRecord", "The project has no such thread. It may have been deleted.")); return; }
    url.pathname = inside;
    answerHostRequest(request, response, url, {
      handle: async (asked) => (asked.op === "action" && !load.act(client.id) ? failed(asked, "tooMany", "That is more than a hub takes from one client in a minute. Wait a moment.") : own.handle(asked)),
      follow: (which, send) => own.follow(which, (line) => send(line.type === "host" ? { ...line, token: pictures(client, own) } : line)),
      still,
      lookup: (...asked) => own.lookup(...asked),
    });
  });
  server.maxConnections = MOST_CONNECTIONS;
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

/** Changes a link's invitation for a key: the only thing asked without one. */
function pair(clients: Clients, projects: Map<string, HubProject>, request: IncomingMessage, response: ServerResponse): void {
  readBody(request, 1024).then((text) => {
    const given = (JSON.parse(text) ?? {}) as { invitation?: unknown; invited?: unknown; word?: unknown; proof?: unknown };
    const runner = given.invited !== undefined ? clients.acceptRunner(given) : undefined;
    const accepted = runner ?? clients.accept(given.invitation);
    if (accepted) sendJson(response, 200, { key: accepted.key, name: accepted.client.name, ...(runner?.client.runner !== undefined ? { proof: runner.proof, runner: runner.client.runner, project: projects.get(runner.client.runner)?.listing()?.name } : {}) });
    else sendJson(response, 403, { message: "This link has been used, or is more than ten minutes old." });
  }).catch(() => { if (!response.headersSent) sendJson(response, 400, { message: "Not an invitation." }); });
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
