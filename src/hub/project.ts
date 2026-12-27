// One project as its hub has it: its page lines followed, a client's requests answered, its agents
// kept going. HubProject is the seam a hub is built on (docs/hub.md): the server (server.ts) knows
// nothing of files or processes. FolderProject is the one there is, a project's folder on this
// computer, with the same files and commands as without a hub, and the agents it runs here.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sendJson } from "../acp-host.js";
import { runnerOf } from "../app-control/runner-threads.js";
import { sharedCLIPath } from "../app-control/briefs.js";
import { listedProject } from "../app-control/project-list.js";
import { wellFormedJSON } from "../app-control/record.js";
import { superviseBesideApp } from "../app-control/supervisor-control.js";
import { keepAgentsBesideApp, watchStep, wantRecord, type Watched } from "../app-control/record-watch.js";
import { requestHash } from "../approvals/proof.js";
import { saysNo, takesPassword, thisComputer, whereToAllow, type GivenBy } from "../approvals/rule.js";
import { waitingApprovals } from "../approvals/waiting.js";
import type { CommandRunner } from "../record-host/actions.js";
import { failed, RECORD_OPS, type RecordReply, type RecordRequest } from "../record-host/contract.js";
import { RecordSession } from "../record-host/session.js";
import { PAGE_ENTRIES, RecordStore } from "../record-host/store.js";
import { RecordStreams, type Follow, type Line } from "../record-host/streams.js";
import { hasRecord, refusal } from "./asked.js";
import type { Client, Clients } from "./clients.js";
import { answerLookup, ProjectFiles } from "./lookups.js";
import { RunnerDesk } from "./runners.js";

/** A project as a hub's list names it. Its folder is the host's own business and is not said. */
export interface HubListing {
  program: string;
  name: string;
  color?: string;
  icon?: { letter?: string; nerd?: string };
  state: "needs-you" | "working" | "idle";
  needsYou: number;
}

/** A yes to what an agent asks: its record, its card and the option, by name. */
export interface Approval { record: string; card: string; option: string; /** What the page shows of it. */ shown?: unknown }

export interface HubProject {
  /** Its name in addresses: the project's folder under the projects folder. */
  readonly id: string;
  listing(): HubListing | undefined;
  /** Whether it has a record of this name (a thread deleted meanwhile has none). */
  has(record: string): boolean;
  follow(which: Follow, send: (line: Line) => void): () => void;
  handle(request: RecordRequest): Promise<RecordReply>;
  /** The name of exactly what a yes to a request would allow, for a device to sign; else why it takes none. */
  toApprove(asked: Approval): { hash: string } | { refused: string };
  /** Gives a yes a device signed, if what it allows is still what waits. */
  approve(asked: Approval & { hash: string }): Promise<RecordReply>;
  /** Answers what a page asks beside its record: the project's files, commits and beads. */
  lookup(request: IncomingMessage, response: ServerResponse, url: URL): boolean;
  /** Answers one of the user's other computers that runs agents for the project (runners.ts). */
  work(client: Client, request: IncomingMessage, response: ServerResponse, url: URL, still: () => boolean): void;
  close(): void;
}

/** How often the records are looked at while a client follows the project, and while none does. */
const FOLLOWED_MS = 300;
const ALONE_MS = 3000;
const AGENTS_MS = 10_000;
/** How many sends are remembered, against one that comes twice. */
const SENDS_KEPT = 500;

/** The colours a project without one of its own has in the app, by its place among the projects
 *  (AgentsAppCore's ProjectColor.palette). */
const PALETTE = ["teal", "blue", "indigo", "plum", "rose", "green", "sky", "slate"];

export interface FolderOptions { /** The project's place among this computer's, in the order made. */ position?: number; run?: CommandRunner; keep?: (program: string) => Promise<void>; /** Who may be a runner: without it none is. */ clients?: Pick<Clients, "list">; followedMs?: number; aloneMs?: number }

export class FolderProject implements HubProject {
  readonly id: string;
  private readonly files: ProjectFiles;
  private readonly store: RecordStore;
  private readonly session: RecordSession;
  /** What a device signed for goes through this one, as from this computer (docs/approvals.md). */
  private readonly approving: RecordSession;
  private readonly desk?: RunnerDesk;
  private readonly streams: RecordStreams;
  private readonly seen = new Map<string, Watched>();
  private readonly asked = new Set<string>();
  private readonly acts = new Set<string>();
  private readonly sends = new Map<string, Promise<RecordReply>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private keptAt = 0;
  private closed = false;

  constructor(readonly program: string, private readonly options: FolderOptions = {}) {
    this.id = path.basename(program);
    let folder: unknown;
    try { folder = JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8")).folder; } catch { /* none said */ }
    this.files = new ProjectFiles(typeof folder === "string" && folder ? folder : program, program);
    this.store = new RecordStore(program);
    const ask = wantRecord(this.seen, this.asked, () => this.step());
    const want = (record: string) => { if (hasRecord(program, record)) ask(record); };
    // The act this project gave the request below, once: whoever sent it held a client's key.
    const session = (by: GivenBy) => new RecordSession(program, this.store, { want, ...(options.run ? { run: options.run } : {}), vouch: async (act) => this.acts.delete(act), by });
    this.session = session("project");
    this.approving = session("computer");
    this.streams = new RecordStreams({
      program, project: () => this.session.project(), store: this.store, want,
      // The client reaches the lookups where it reached this, with the key it has.
      host: () => ({ type: "host", record: "", url: "", token: "", cwd: this.files.cwd }),
    });
    if (options.clients) this.desk = new RunnerDesk({ program, folder: this.files.cwd, cli: sharedCLIPath() }, { id: this.id, clients: options.clients, ensure: options.keep ? (each) => { void options.keep!(each); } : superviseBesideApp });
    this.step();
    this.tick();
  }

  work(client: Client, request: IncomingMessage, response: ServerResponse, url: URL, still: () => boolean): void {
    if (this.desk) this.desk.answer(client, request, response, url, still);
    else sendJson(response, 404, { message: "not served here" });
  }

  listing(): HubListing | undefined {
    const listed = listedProject(this.program);
    if (!listed) return undefined;
    const { name, color, icon, state, needsYou } = listed;
    return { program: this.id, name, color: color ?? PALETTE[(this.options.position ?? 0) % PALETTE.length], ...(icon ? { icon } : {}), state, needsYou };
  }

  has(record: string): boolean {
    return hasRecord(this.program, record);
  }

  follow(which: Follow, send: (line: Line) => void): () => void {
    this.step();
    const end = this.streams.follow(which, (line) => send(this.told(line)));
    this.tick();
    return end;
  }

  async handle(request: RecordRequest): Promise<RecordReply> {
    this.step();
    // Clients of a hub keep their own pages: older entries are read from a cursor (`read`), never by
    // making the page of every client longer.
    if (request.op === "earlier") return failed(request, "usage", "A hub reads older entries from a cursor: op \"read\" with before.");
    const refused = refusal(request, this.files);
    if (refused) return failed(request, "refused", refused);
    if (request.op !== "action") return this.told(await this.session.handle(request)) as RecordReply;
    // The same message again (its first answer never reached the client) is the same send. The record
    // knows a message by its cid; an answer to a question has none there, so the hub remembers it.
    const sent = typeof request.cid === "string" && request.cid ? `${request.record ?? ""} ${request.cid}` : undefined;
    const before = sent ? this.sends.get(sent) : undefined;
    if (before) {
      const { id: _id, ...reply } = await before;
      return { ...reply, ...(request.id ? { id: request.id } : {}) } as RecordReply;
    }
    const answer = this.act(request);
    if (!sent) return answer;
    this.sends.set(sent, answer);
    const forget = () => { this.sends.delete(sent); };
    // What was refused may be tried again.
    answer.then((reply) => { if (!reply.ok) forget(); }, forget);
    for (const oldest of this.sends.keys()) { if (this.sends.size <= SENDS_KEPT) break; this.sends.delete(oldest); }
    return answer;
  }

  toApprove({ record, card, option, shown }: Approval): { hash: string } | { refused: string } {
    const task = record === "coordinator" ? undefined : record;
    const waiting = waitingApprovals(this.program).find((each) => each.task === task && each.card.card === card);
    if (!waiting) return { refused: "That question is no longer open." };
    const runner = runnerOf(this.program, task);
    if (runner) return { refused: whereToAllow(runner.name, true) };
    if (takesPassword(this.program)) return { refused: `A yes takes the password of ${thisComputer()}.` };
    if (!waiting.options.includes(option) || saysNo(waiting.card, option)) return { refused: "It has no such answer." };
    const { text, tool, options } = waiting.card;
    if (shown !== undefined && !isDeepStrictEqual(shown, JSON.parse(JSON.stringify({ text, tool, options })))) return { refused: "It is not what this page shows. Look at it again." };
    return { hash: requestHash(this.program, waiting.card, option) };
  }

  async approve({ record, card, option, hash }: Approval & { hash: string }): Promise<RecordReply> {
    const now = this.toApprove({ record, card, option });
    if ("refused" in now) return failed(undefined, "refused", now.refused);
    if (now.hash !== hash) return failed(undefined, "refused", "It changed meanwhile. Look at it again.");
    return this.told(await this.act({ op: "action", action: "send", record, text: option, card }, this.approving)) as RecordReply;
  }

  lookup(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
    return answerLookup(request, response, url, this.files);
  }

  /** Runs what a client's user does, vouched for by an act of the hub's own, good for this once. */
  private async act(request: RecordRequest, session = this.session): Promise<RecordReply> {
    const act = randomBytes(24).toString("hex");
    this.acts.add(act);
    try {
      return await session.handle({ ...request, act });
    } finally {
      this.acts.delete(act);
      this.step();
    }
  }

  close(): void {
    this.closed = true;
    this.desk?.close();
    clearTimeout(this.timer);
  }

  /** What a client is told names the project as its address does, never the folder it is in. */
  private told(line: Line): Line {
    if (line.type === "hello") return { ...line, program: this.id, ops: RECORD_OPS.filter((op) => op !== "earlier") };
    for (const key of ["page", "threads"]) {
      const value = line[key];
      if (line.type === "reply" && value && typeof value === "object" && !Array.isArray(value)) return { ...line, [key]: { ...value, program: this.id } };
    }
    return line;
  }

  /** Looks at the records: what changed goes to the store and to whoever follows. */
  private step(): void {
    const look = () => watchStep(this.program, this.seen, { entries: true, tail: PAGE_ENTRIES, asked: this.asked });
    const purged = new Set<string>();
    for (const line of look()) {
      const change = JSON.parse(wellFormedJSON(line)) as Line;
      this.store.take(change);
      this.streams.publish(change);
      if (line.type === "entry" && (line.entry as { kind?: string }).kind === "purged") purged.add(line.record);
    }
    // What the user purged is gone here too, not only from the file: the record is read again.
    if (!purged.size) return;
    for (const record of purged) { this.seen.delete(record); this.store.records.delete(record); }
    // Another record may have changed since the first look: that is told, as ever.
    for (const line of look()) {
      const change = JSON.parse(wellFormedJSON(line)) as Line;
      this.store.take(change);
      if (!purged.has(line.record)) this.streams.publish(change);
    }
  }

  private tick(): void {
    clearTimeout(this.timer);
    if (this.closed) return;
    this.timer = setTimeout(() => {
      try { this.step(); } catch { /* a record that could not be read now: the next look */ }
      if (Date.now() - this.keptAt >= AGENTS_MS) {
        this.keptAt = Date.now();
        void (this.options.keep ?? keepAgentsBesideApp)(this.program).catch(() => { /* the next look */ });
      }
      this.tick();
    }, this.streams.size ? this.options.followedMs ?? FOLLOWED_MS : this.options.aloneMs ?? ALONE_MS);
  }
}
