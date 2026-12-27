// The hub's HTTP server (docs/hub.md): the projects it was started with, for clients that each hold
// a key (clients.ts). The record contract is the one the loopback host speaks, per project:
//
//   GET  /                              the page bundle, on the list of projects
//   GET  /p/<project>/?page=record&…    a page of a project
//   GET  /assets/…                      the bundle's files
//   GET  /api/record/events             the list of projects as lines: {type: "projects"} at once and
//                                       whenever it changes
//   POST /api/pair                      {invitation, device?}: a link's invitation, for a key of the client's
//                                       own; device is what it calls itself
//   POST /api/home                      an invitation for the Home Screen app of the page that asks
//   GET  /home.webmanifest?pair=…       the manifest of that app, which opens with it
//   POST /api/passkey/ask, /api/passkey the passkey of a device the user let approve (approving.ts)
//   POST /p/<project>/api/approve/ask, /p/<project>/api/approve   a yes, signed with it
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
import fs from "node:fs";
import path from "node:path";
import { sendJson, tokensMatch } from "../acp-host.js";
import { failed, RECORD_CONTRACT, recordName, type RecordRequest } from "../record-host/contract.js";
import { answerHostRequest, answerRecord, readBody, serveBundle, streamLines } from "../record-host/http.js";
import { pageBundleRoot } from "../record-host/loopback.js";
import type { Line } from "../record-host/streams.js";
import { asksAlways } from "../approvals/proof.js";
import { Approving, type Approves } from "./approving.js";
import type { Client, Clients } from "./clients.js";
import { urlOf } from "./address.js";
import { PROOF_HEADER } from "../runner/proof.js";
import { Load, type Limits } from "./load.js";
import type { HubListing, HubProject } from "./project.js";

export interface HubOptions {
  /** What it serves; a function where that changes while it runs. Whoever made them closes them then. */
  projects: HubProject[] | (() => HubProject[]);
  /** Started for some projects alone: a client let in here opens those, on any hub of this computer. */
  chosen?: boolean;
  clients: Clients;
  address: string;
  port: number;
  webRoot?: string;
  /** How often the list of projects is looked at while a client follows it. */
  listMs?: number;
  limits?: Limits;
  /** Where clients reach it, when something stands in front of it. */
  at?: () => string | undefined;
  /** Whether a yes at a terminal of this computer (`agents approve`) can be proven. */
  terminal?: boolean;
}

/** Connections at once, from everyone together. */
const MOST_CONNECTIONS = 256;

export interface Hub { url: string; server: Server; close: () => void }

export function startHub(options: HubOptions): Promise<Hub> {
  const webRoot = path.resolve(options.webRoot ?? pageBundleRoot());
  const { clients } = options;
  const projects = () => (typeof options.projects === "function" ? options.projects() : options.projects);
  const list = new ProjectList(projects, options.listMs ?? 1000);
  const load = new Load(options.limits);
  let ownURL: string | undefined;
  const approving = new Approving(clients, () => options.at?.() ?? ownURL, () => asksAlways());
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
      if (inside === "/home.webmanifest") { homeManifest(webRoot, url.searchParams.get("pair"), response); return; }
      serveBundle(webRoot, url, request, response, true);
      return;
    }
    if (!named && inside === "/api/pair" && request.method === "POST") { pair(clients, projects(), options.chosen === true, request, response); return; }
    let project: HubProject | undefined;
    try { const id = named && decodeURIComponent(named[1]); project = named ? projects().find((each) => each.id === id) : undefined; } catch { /* no name of ours */ }
    const token = url.searchParams.get("token");
    if (token && project && inside === "/api/raw" && request.method === "GET") {
      const own = project;
      if (!clients.list().some((client) => clients.opens(client, own.id) && tokensMatch(pictures(client, own), token))) { response.writeHead(401, { "Cache-Control": "no-store" }).end(); return; }
      url.pathname = inside;
      own.lookup(request, response, url);
      return;
    }
    const key = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    const signed = clients.signed(request.headers.authorization, request.method ?? "", request.url ?? "");
    const client = signed?.client ?? clients.find(key);
    if (signed) response.setHeader(PROOF_HEADER, signed.proof);
    if (!client) {
      const refusal = clients.refusal(request.headers.authorization, request.method ?? "", request.url ?? "");
      response.writeHead(401, { "Cache-Control": "no-store", ...(refusal ? { [PROOF_HEADER]: refusal } : {}) }).end();
      return;
    }
    clients.saw(client);
    const streams = inside === "/api/record/events" || inside === "/api/runner/work";
    const done = load.take(client.id, streams ? "streams" : "requests");
    if (!done) { response.setHeader("Retry-After", "2"); sendJson(response, 429, failed(undefined, "tooMany", "This client asks too much at once. Try again in a moment.")); return; }
    open.add(response);
    response.on("close", () => { open.delete(response); done(); });
    const still = () => clients.list().some((each) => each.id === client.id && each.hash === client.hash);
    /** Whether the client opens a project now, as its key stands. */
    const opens = (id: string) => still() && clients.opens(client, id);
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
      if (streams && request.method === "GET") { streamLines(request, response, (send) => list.follow(send, opens, () => approving.state(client)), still); return; }
      if (inside === "/api/record" && request.method === "POST") { answerRecord(request, response, async (asked) => list.handle(asked, opens)); return; }
      if (inside === "/api/home" && request.method === "POST") { sendJson(response, 200, { invitation: clients.inviteHome(client) }); return; }
      if (inside === "/api/passkey/ask" && request.method === "POST") { sendJson(response, 200, approving.askToMake(client)); return; }
      if (inside === "/api/passkey" && request.method === "POST") { answerGiven(request, response, async (given) => approving.make(client, given)); return; }
      sendJson(response, 404, { message: "not served here" });
      return;
    }
    if (!project || !opens(project.id)) { sendJson(response, 404, failed(undefined, "unknownProgram", "The hub does not serve this project.")); return; }
    const own = project;
    const record = recordName(url.searchParams.get("record"));
    if (streams && record && !own.has(record)) { sendJson(response, 404, failed(undefined, "unknownRecord", "The project has no such thread. It may have been deleted.")); return; }
    if (inside === "/api/approve/ask" && request.method === "POST") {
      answerGiven(request, response, async ({ record: of, card, option, shown }) => {
        if (typeof of !== "string" || typeof card !== "string" || typeof option !== "string") return { refused: "Not a request of an agent's." };
        const asked = own.toApprove({ record: of, card, option, shown: shown ?? null });
        return "refused" in asked ? asked : approving.ask(client, { project: own.id, record: of, card, option, hash: asked.hash });
      });
      return;
    }
    if (inside === "/api/approve" && request.method === "POST") {
      answerGiven(request, response, async (given) => {
        const yes = approving.take(client, given);
        if ("refused" in yes) return yes;
        if (yes.project !== own.id) return { refused: "It is of another project." };
        const reply = await own.approve(yes);
        return reply.ok ? {} : { refused: reply.error?.message ?? "It was not taken." };
      });
      return;
    }
    // A page that follows learns what it may do as the stream starts: it starts anew when that changes.
    const approves = approving.state(client);
    url.pathname = inside;
    answerHostRequest(request, response, url, {
      handle: async (asked) => (asked.op === "action" && !load.act(client.id) ? failed(asked, "tooMany", "That is more than a hub takes from one client in a minute. Wait a moment.") : own.handle(asked)),
      follow: (which, send) => own.follow(which, (line) => send(line.type === "host" ? { ...line, token: pictures(client, own), ...(approves ? { approves } : {}), ...(options.terminal ? { terminal: true } : {}) } : line)),
      still: () => opens(own.id) && approving.state(client) === approves,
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
      ownURL = urlOf(options.address, typeof at === "object" && at ? at.port : options.port);
      resolve({
        url: ownURL,
        server,
        close: () => {
          list.close();
          for (const project of projects()) project.close();
          for (const response of open) response.end();
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });
}

/** Answers what a device made or signed: `refused` says why it was not taken. */
function answerGiven(request: IncomingMessage, response: ServerResponse, answer: (given: Record<string, unknown>) => Promise<object>): void {
  readBody(request).then(async (text) => {
    const given: unknown = JSON.parse(text);
    if (!given || typeof given !== "object") throw new Error("not a request");
    sendJson(response, 200, await answer(given as Record<string, unknown>));
  }).catch(() => { if (!response.headersSent) sendJson(response, 400, { message: "Not understood." }); });
}

/** Changes a link's invitation for a key: the only thing asked without one. */
function pair(clients: Clients, projects: HubProject[], chosen: boolean, request: IncomingMessage, response: ServerResponse): void {
  readBody(request, 1024).then((text) => {
    const given = (JSON.parse(text) ?? {}) as { invitation?: unknown; device?: unknown; invited?: unknown; word?: unknown; proof?: unknown };
    const runner = given.invited !== undefined ? clients.acceptRunner(given) : undefined;
    const accepted = runner ?? clients.accept(given.invitation, Date.now(), { device: given.device, ...(chosen ? { served: projects.map((project) => project.id) } : {}) });
    if (accepted) sendJson(response, 200, { key: accepted.key, name: accepted.client.name, ...(runner?.client.runner !== undefined ? { proof: runner.proof, runner: runner.client.runner, project: projects.find((project) => project.id === runner.client.runner)?.listing()?.name } : {}) });
    else sendJson(response, 403, { message: "This link has been used, or is more than ten minutes old." });
  }).catch(() => { if (!response.headersSent) sendJson(response, 400, { message: "Not an invitation." }); });
}

/** The pages' web app manifest, whose app opens with an invitation of its own: an app added to a Home
 *  Screen has nothing of what the browser it was added from keeps. */
function homeManifest(webRoot: string, invitation: string | null, response: ServerResponse): void {
  if (!invitation || !/^[\w-]{1,20}\.[\w-]{1,100}$/.test(invitation)) { response.writeHead(404).end(); return; }
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(fs.readFileSync(path.join(webRoot, "site.webmanifest"), "utf8")) as Record<string, unknown>; } catch { response.writeHead(404).end(); return; }
  response.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify({ ...manifest, start_url: `/?page=projects#pair=${invitation}` }));
}

/** The hub's projects as lines, looked at only while a client follows them. */
class ProjectList {
  private readonly followers = new Map<(line: Line) => void, { line: () => Line; last: string }>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly projects: () => HubProject[], private readonly everyMs: number) {}

  /** The projects a client opens. */
  private read(opens: (id: string) => boolean): HubListing[] {
    return this.projects().flatMap((project) => (opens(project.id) ? project.listing() ?? [] : []));
  }

  follow(send: (line: Line) => void, opens: (id: string) => boolean, approves: () => Approves | undefined): () => void {
    /** What a client is told: the projects, and how its device stands. */
    const line = (): Line => { const state = approves(); return { type: "projects", record: "", projects: this.read(opens), ...(state ? { approves: state } : {}) }; };
    send({ type: "hello", record: "", contract: RECORD_CONTRACT, ops: ["projects"], actions: [] });
    const now = line();
    send(now);
    this.followers.set(send, { line, last: JSON.stringify(now) });
    this.timer ??= setInterval(() => {
      for (const [each, follower] of this.followers) {
        const line = follower.line();
        const text = JSON.stringify(line);
        if (text === follower.last) continue;
        follower.last = text;
        each(line);
      }
    }, this.everyMs);
    return () => {
      this.followers.delete(send);
      if (!this.followers.size) this.close();
    };
  }

  handle(request: RecordRequest, opens: (id: string) => boolean) {
    if (request.op === "projects") return { type: "reply" as const, record: "" as const, ...(request.id ? { id: request.id } : {}), ok: true, projects: this.read(opens) };
    return failed(request, "usage", "The hub itself lists its projects (op \"projects\"); a project's records are under /p/<project>/.");
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
