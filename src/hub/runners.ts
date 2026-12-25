// The runners of a hub's project (docs/runner.md): the user's other computers that run some of its
// threads' agents. Each holds one connection open, which it made; over it goes what those threads
// were told, and back comes what their agents did. All of it is written in the project's own files,
// so its pages, its coordinator and every command here see such a thread as any other.
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { enqueueRider } from "../app-control/messages.js";
import { effectiveSettings } from "../app-control/agent-settings.js";
import { changeIndex, fileOf, indexLine, locked, memoryText, parseMemory } from "../app-control/memory.js";
import { programLanguage, programName, readJSON, taskPaths, writeFileAtomic } from "../app-control/program.js";
import { addEntries, appendRun, CONVERSATION_FILE, readRecord, readRuns, recordDir, type RecordEntry, type RunLine } from "../app-control/record.js";
import { asksFolder, pinToRunner, runnerOf, runnersLine, runnersOf, writeRunners, type RunnerPin, type RunnerState } from "../app-control/runner-threads.js";
import type { TaskMeta } from "../app-control/types.js";
import { recordName } from "../record-host/contract.js";
import { readBody, streamLines } from "../record-host/http.js";
import { carried, CLOCK_HEADER, filesOf, ownID, placed, plainName, RUNNER_PROTOCOL, saidHash, sentFile, shifted, SILENT_MS, THREAD_FILES, type Down, type Places, type Up } from "../runner/carry.js";
import { indexWith, memoriesOf, memoryFrom, memoryName, mergedMemory } from "../runner/memory.js";
import { sendJson } from "../acp-host.js";
import type { Client, Clients } from "./clients.js";
import { LARGEST_SENT } from "./lookups.js";

/** What of a runner's record may be written here. The user's words are written here first, a thread
 *  is resolved and opened again here, and a purge rewrites this record: none of those comes from a
 *  runner. A delete does, and its undo, when the user asked it for that one (wanted). */
const FROM_RUNNERS = new Set<RecordEntry["kind"]>(["message", "post", "report", "card", "answer", "turn", "edit", "notice", "deleted", "restored"]);
const NOTES = new Set(["note", "wake", "question", "message"]);
const LARGEST_FILE = 1024 * 1024;
const LARGEST_MEMORY = 256 * 1024;
const ENTRIES_AT_ONCE = 200;
const TOLD_KEPT = 500;
const DELETES_KEPT = 50;

interface Connection {
  client: Client;
  send: (line: Down) => void;
  end: () => void;
  /** When its runner was last heard. */
  heard: number;
  /** The last entry of each thread it has. */
  have: Map<string, string | undefined>;
  /** What it was last told of each thread, and of the project. */
  told: Map<string, string>;
  asked: Set<string>;
}

/** A delete, or its undo, the user asked a runner for: of which entry. */
interface Wanted { task: string; action: string; entry: string }

export interface DeskOptions {
  /** The project's name in addresses. */
  id: string;
  clients: Pick<Clients, "list">;
  /** Keeps the project's supervisor going: it gives the coordinator what a runner's thread said. */
  ensure: (program: string) => void;
  tickMs?: number;
}

export class RunnerDesk {
  private readonly connections = new Map<string, Connection>();
  /** Since when each runner is, or is not, connected. */
  private readonly since = new Map<string, string>();
  private readonly timer: ReturnType<typeof setInterval>;
  private saidAt = 0;
  private said = "";

  /** What each runner said last of itself: the folder its agents work in, and whether it takes only a no. */
  private readonly there: Map<string, Pick<RunnerState, "folder" | "onlyNo">>;

  constructor(private readonly places: Places, private readonly options: DeskOptions) {
    this.there = new Map(runnersOf(places.program).map(({ id, folder, onlyNo }) => [id, { ...(folder ? { folder } : {}), ...(onlyNo ? { onlyNo } : {}) }]));
    this.timer = setInterval(() => { try { this.tick(); } catch { /* a file being written: the next look */ } }, options.tickMs ?? 300);
  }

  private get program(): string { return this.places.program; }

  /** Answers a runner's request, from a client whose key is this project's runner's. */
  answer(client: Client, request: IncomingMessage, response: ServerResponse, url: URL, still: () => boolean): void {
    const failed = (error: unknown) => { if (!response.headersSent) sendJson(response, 400, { message: error instanceof Error ? error.message : String(error) }); };
    response.setHeader(CLOCK_HEADER, String(Date.now()));
    const asked = `${request.method} ${url.pathname}`;
    if (asked === "POST /api/runner/work") {
      readBody(request, LARGEST_FILE).then((text) => {
        const { have = {}, protocol } = JSON.parse(text) as { have?: Record<string, unknown>; protocol?: number };
        if (protocol !== RUNNER_PROTOCOL) {
          const older = Number(protocol) > RUNNER_PROTOCOL ? "the computer that keeps the project" : client.name;
          sendJson(response, 409, { message: `the agents CLI on ${older} is too old for the other's: update it` });
          return;
        }
        streamLines(request, response, (send) => this.connect(client, have, send as (line: Down) => void, () => response.end()), still);
      }).catch(failed);
    } else if (asked === "POST /api/runner/up") {
      readBody(request).then((text) => {
        const { behind = 0, lines } = JSON.parse(text) as { behind?: number; lines?: Up[] };
        if (!Array.isArray(lines)) throw new Error("No lines.");
        for (const line of lines) {
          try {
            this.take(client, placed(line, this.places), Number.isFinite(behind) ? behind : 0);
          } catch (error) {
            // One that could not be written (a full disk) comes again, with the rest; one that makes
            // no sense never will, and holds up nothing after it.
            if ((error as NodeJS.ErrnoException).code) throw error;
            console.error(`${client.name}: a line was left out: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        sendJson(response, 200, { ok: true });
      }).catch(failed);
    } else if (url.pathname === "/api/runner/file") {
      this.file(client, request, response, url).catch(failed);
    } else sendJson(response, 404, { message: "not served here" });
  }

  close(): void {
    clearInterval(this.timer);
    for (const connection of this.connections.values()) connection.end();
    this.connections.clear();
    this.tellHere();
  }

  /** A runner's connection: one at a time, so the last one made holds (the one before it is often
   *  dead already, which only its end of the network knows). */
  private connect(client: Client, have: Record<string, unknown>, send: (line: Down) => void, end: () => void): () => void {
    this.connections.get(client.id)?.end();
    const connection: Connection = {
      client, send, end, heard: Date.now(), told: new Map(), asked: new Set(),
      have: new Map(Object.entries(have).flatMap(([task, id]) => (typeof id === "string" ? [[task, id]] : []))),
    };
    this.adopt(connection);
    this.connections.set(client.id, connection);
    this.since.set(client.id, new Date().toISOString());
    this.tellHere();
    this.introduce(client);
    this.tell(connection);
    return () => { if (this.connections.get(client.id) === connection) this.gone(client.id); };
  }

  /** A computer joined again under its name, whose key was taken back: the threads it has are its
   *  own still. Only those: another computer of that name would tell their agents everything anew. */
  private adopt({ client, have }: Connection): void {
    const known = new Set(this.options.clients.list().map((each) => each.id));
    for (const task of have.keys()) {
      const pin = recordName(task) ? runnerOf(this.program, task) : undefined;
      if (pin && pin.name === client.name && !known.has(pin.runner)) pinToRunner(this.program, task, { ...pin, runner: client.id });
    }
  }

  /** The coordinator hears of a runner the first time it is there, with its next line: a new one
   *  reads of it as it starts. */
  private introduce(client: Client): void {
    const line = runnersLine(this.program);
    const toldFile = this.toldFile(client);
    if (!line || fs.existsSync(toldFile)) return;
    writeFileAtomic(toldFile, "[]");
    enqueueRider(this.program, "coordinator", line, `${client.name} can run threads now`);
  }

  private toldFile(client: Client): string { return path.join(this.program, ".run", `runner-${client.id}-notes.json`); }

  private gone(id: string): void {
    this.connections.delete(id);
    this.since.set(id, new Date().toISOString());
    this.tellHere();
  }

  private tick(): void {
    for (const connection of [...this.connections.values()]) {
      if (Date.now() - connection.heard > SILENT_MS) { connection.end(); this.gone(connection.client.id); continue; }
      this.tell(connection);
    }
    this.tellHere();
  }

  /** Which runners the project has and how they stand, for the commands and pages here. */
  private tellHere(): void {
    const runners = this.options.clients.list().filter((client) => client.runner === this.options.id).map((client): RunnerState => {
      const since = this.since.get(client.id);
      return { id: client.id, name: client.name, connected: this.connections.has(client.id), ...(since ? { since } : {}), ...this.there.get(client.id) };
    });
    const said = JSON.stringify(runners);
    if (said === this.said && (!runners.length || Date.now() - this.saidAt < 5000)) return;
    this.said = said;
    this.saidAt = Date.now();
    writeRunners(this.program, runners);
  }

  private pinned(client: Client): Array<{ task: string; pin: RunnerPin }> {
    let tasks: string[] = [];
    try { tasks = fs.readdirSync(path.join(this.program, "tasks")); } catch { /* no threads */ }
    return tasks.sort().flatMap((task) => {
      const pin = runnerOf(this.program, task);
      return pin?.runner === client.id ? [{ task, pin }] : [];
    });
  }

  /** Tells a runner what it does not have yet. */
  private tell(connection: Connection): void {
    const once = (key: string, line: Down) => {
      const text = JSON.stringify(line);
      if (connection.told.get(key) === text) return;
      connection.told.set(key, text);
      connection.send(carried(line, this.places));
    };
    let memory: string | undefined;
    try { memory = fs.readFileSync(path.join(this.program, "MEMORY.md"), "utf8"); } catch { /* none yet */ }
    // The subjects before the index that names them.
    for (const { name, file, stamp } of memoriesOf(this.program)) {
      if (connection.told.get(`memory ${name}`) === stamp) continue;
      connection.told.set(`memory ${name}`, stamp);
      connection.send(carried({ type: "subject", record: "", name, text: fs.readFileSync(file, "utf8") }, this.places));
    }
    const language = programLanguage(this.program);
    once("", { type: "project", record: "", name: programName(this.program), ...(language ? { language } : {}), ...(memory !== undefined ? { memory } : {}) });
    for (const { task, pin } of this.pinned(connection.client)) {
      const meta = readJSON<TaskMeta>(taskPaths(this.program, task).meta, {});
      const { agent, model, effort } = effectiveSettings(this.program, task);
      once(task, {
        type: "thread", record: task, prompt: pin.prompt,
        ...(meta.title ? { title: meta.title } : {}), ...(meta.createdAt ? { createdAt: meta.createdAt } : {}), ...(meta.resolved ? { resolved: meta.resolved } : {}),
        ...(pin.language ? { language: pin.language } : {}),
        // The agent by its name alone: what it is started with there is that computer's to say.
        settings: { ...(agent ? { agent: path.basename(agent.trim().split(/\s+/)[0]) } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
      });
      const dir = recordDir(this.program, task);
      let size = 0;
      try { size = fs.statSync(path.join(dir, CONVERSATION_FILE)).size; } catch { /* nothing said yet */ }
      if (connection.told.get(`${task} size`) === String(size)) continue;
      connection.told.set(`${task} size`, String(size));
      const entries = readRecord(dir, { after: connection.have.get(task) });
      for (let at = 0; at < entries.length; at += ENTRIES_AT_ONCE) connection.send(carried({ type: "entries", record: task, entries: entries.slice(at, at + ENTRIES_AT_ONCE) }, this.places));
      if (entries.length) connection.have.set(task, entries.at(-1)!.id);
    }
    this.tellAsks(connection);
  }

  /** What commands here wait for a runner to do (runner-threads.ts askRunner). */
  private tellAsks(connection: Connection): void {
    let names: string[] = [];
    try { names = fs.readdirSync(asksFolder(this.program)).filter((name) => name.endsWith(".json")); } catch { return; }
    for (const name of names) {
      const file = path.join(asksFolder(this.program), name);
      const ask = readJSON<{ id?: string; runner?: string; record?: string; request?: Record<string, unknown>; until?: number }>(file, {});
      if ((ask.until ?? 0) < Date.now()) { fs.rmSync(file, { force: true }); fs.rmSync(file.replace(/\.json$/, ".answer"), { force: true }); continue; }
      if (ask.runner !== connection.client.id || !ask.id || !ask.record || !ask.request || connection.asked.has(ask.id)) continue;
      connection.asked.add(ask.id);
      if (ask.request.action === "delete" || ask.request.action === "undelete") this.want(connection.client, ask.record, ask.request);
      connection.send(carried({ type: "ask", record: ask.record, id: ask.id, request: ask.request }, this.places));
    }
  }

  private deletesFile(client: Client): string { return path.join(this.program, ".run", `runner-${client.id}-deletes.json`); }

  /** Notes what the user asked a runner to delete, or to bring back. Kept in a file: what it did
   *  comes with its record, which may be after this hub was started again. */
  private want(client: Client, task: string, request: Record<string, unknown>): void {
    const about = request.action === "delete" ? request.entry : request.deleted;
    // A page names an entry by the id it sent it with, until it has the record's.
    const entry = readRecord(recordDir(this.program, task)).find((each) => each.id === about || ("cid" in each && each.cid !== undefined && each.cid === about));
    if (entry) writeFileAtomic(this.deletesFile(client), JSON.stringify([...readJSON<Wanted[]>(this.deletesFile(client), []), { task, action: String(request.action), entry: entry.id }].slice(-DELETES_KEPT)));
  }

  /** Whether a delete or an undo is one the user asked for, which it then no longer is. */
  private wanted(client: Client, task: string, entry: RecordEntry): boolean {
    if (entry.kind !== "deleted" && entry.kind !== "restored") return true;
    const [action, about] = entry.kind === "deleted" ? ["delete", entry.from] : ["undelete", entry.deleted];
    const all = readJSON<Wanted[]>(this.deletesFile(client), []);
    const asked = all.findIndex((each) => each.task === task && each.action === action && each.entry === about);
    if (asked < 0) return false;
    writeFileAtomic(this.deletesFile(client), JSON.stringify(all.filter((_, index) => index !== asked)));
    return true;
  }

  /** Whether a thread is this runner's: nothing it says of another is taken. */
  private own(client: Client, record: unknown): string | undefined {
    const task = recordName(typeof record === "string" ? record : undefined);
    return task && task !== "coordinator" && runnerOf(this.program, task)?.runner === client.id ? task : undefined;
  }

  /** Writes down what a runner says happened there. */
  private take(client: Client, line: Up, behind: number): void {
    const connection = this.connections.get(client.id);
    if (connection) connection.heard = Date.now();
    if (line.type === "here") return;
    if (line.type === "memory") { this.takeMemory(line); return; }
    if (line.type === "subject") { this.takeSubject(line); return; }
    if (line.type === "place") { if (typeof line.folder === "string") { this.there.set(client.id, { folder: plainName(line.folder), ...(line.onlyNo === true ? { onlyNo: true } : {}) }); this.tellHere(); } return; }
    const task = this.own(client, line.record);
    // A thread deleted here meanwhile: what comes of it goes with it.
    if (!task) return;
    const dir = recordDir(this.program, task);
    const at = (time: string) => shifted(time, behind);
    switch (line.type) {
      case "entries": {
        const known = new Set(readRecord(dir).map((entry) => entry.id));
        const cards = [...readRecord(dir), ...line.entries];
        addEntries(dir, line.entries.filter((entry) => !known.has(entry.id) && takes(entry, cards) && this.wanted(client, task, entry)).map((entry) => {
          // What a message passes on of the user's, and what an answer says, are written here first.
          const { files, forwarded: _forwarded, ...rest } = entry as RecordEntry & { files?: string[]; forwarded?: unknown };
          const sent = (files ?? []).filter((file) => sentFile(this.program, task, file));
          return { ...rest, at: at(entry.at), ...(sent.length ? { files: sent } : {}) } as RecordEntry;
        }));
        return;
      }
      case "runs": {
        const known = new Map(readRuns(dir).map((run) => [run.id, JSON.stringify(run)]));
        for (const { window: _window, pane: _pane, uuid: _uuid, host: _host, ...run } of [...line.runs].reverse()) {
          if (typeof run.id !== "string" || !Number.isFinite(Date.parse(run.startedAt)) || typeof run.agent !== "string") continue;
          const told: RunLine = { ...run, startedAt: at(run.startedAt), ...(run.endedAt ? { endedAt: at(run.endedAt) } : {}), on: client.name };
          if (known.get(run.id) !== JSON.stringify(told)) appendRun(dir, told);
        }
        return;
      }
      case "file": {
        if (!THREAD_FILES.includes(line.name)) return;
        const file = path.join(dir, line.name);
        if (line.text === undefined) fs.rmSync(file, { force: true });
        else if (Buffer.byteLength(line.text) <= LARGEST_FILE) writeFileAtomic(file, line.text);
        return;
      }
      case "note": this.takeNote(client, task, line); return;
      case "answer": {
        if (!/^[0-9a-f]{16}$/.test(line.id)) return;
        const asked = path.join(asksFolder(this.program), `${line.id}.json`);
        if (readJSON<{ runner?: string }>(asked, {}).runner !== client.id) return;
        writeFileAtomic(asked.replace(/\.json$/, ".answer"), `${JSON.stringify({ ok: line.ok === true, result: line.result, error: line.error })}\n`);
      }
    }
  }

  /** What a runner's thread has for the coordinator goes into its queue, once, as a worker's here does. */
  private takeNote(client: Client, task: string, line: Extract<Up, { type: "note" }>): void {
    if (!/^\d+-[\w-]+\.(txt|info)$/.test(line.name) || typeof line.note?.text !== "string") return;
    const toldFile = this.toldFile(client);
    const told = readJSON<string[]>(toldFile, []);
    if (told.includes(line.name)) return;
    const { id, summary, text, event, due, held } = line.note;
    const kind = NOTES.has(String(event?.kind)) ? String(event!.kind) : "note";
    // Another agent's words, whatever it says of them: never the user's.
    const from = event?.from === "agents" ? "agents" : `worker:${task}`;
    const note = {
      ...(ownID(id) ? { id } : {}), summary: String(summary ?? "").slice(0, 300), text: text.slice(0, 200_000),
      event: { kind, from, words: "data", thread: task, ...(ownID(event?.replyTo) ? { replyTo: event.replyTo } : {}) },
      ...(typeof due === "number" ? { due } : {}), ...(held === true ? { held: true } : {}),
    };
    writeFileAtomic(path.join(this.program, ".queue", "coordinator", line.name), `${JSON.stringify(note)}\n`);
    writeFileAtomic(toldFile, JSON.stringify([...told, line.name].slice(-TOLD_KEPT)));
    this.options.ensure(this.program);
  }

  private takeMemory(line: Extract<Up, { type: "memory" }>): void {
    if (typeof line.text !== "string" || typeof line.was !== "string" || !Array.isArray(line.added) || Buffer.byteLength(line.text) > LARGEST_MEMORY) return;
    const file = path.join(this.program, "MEMORY.md");
    locked(this.program, () => {
      let text = "";
      try { text = fs.readFileSync(file, "utf8"); } catch { /* none yet */ }
      const next = text === line.was ? line.text : indexWith(text, line.added.filter((each) => typeof each === "string"));
      if (next !== text) writeFileAtomic(file, next);
    });
  }

  /** One subject a runner's agent wrote, and its line in the index as the subject now says it. */
  private takeSubject(line: Extract<Up, { type: "subject" }>): void {
    if (!memoryName(line.name) || typeof line.text !== "string" || Buffer.byteLength(line.text) > LARGEST_MEMORY) return;
    const came = memoryFrom(this.program, line.name, line.text);
    if (!came) return;
    const file = fileOf(this.program, line.name);
    locked(this.program, () => {
      let own: string | undefined;
      try { own = fs.readFileSync(file, "utf8"); } catch { /* a new one */ }
      const text = memoryText(came.head, came.body);
      const next = own === undefined || saidHash(own, this.places) === line.was ? text : mergedMemory(own, text);
      if (next !== own) writeFileAtomic(file, next);
      const now = parseMemory(next);
      if (now) changeIndex(this.program, line.name, now.head.status === "active" ? indexLine({ slug: line.name, head: now.head }) : undefined);
    });
  }

  /** A file sent in a thread: what its page or its agent attached, one way or the other. */
  private async file(client: Client, request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const task = this.own(client, url.searchParams.get("record"));
    const name = placed(url.searchParams.get("path") ?? "", this.places);
    if (task && request.method === "GET") {
      const target = sentFile(this.program, task, name, true);
      // Of the project chat's files only those passed on to this thread.
      if (target && fs.existsSync(target) && readRecord(recordDir(this.program, task)).some((entry) => filesOf(entry).includes(target))) {
        response.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
        fs.createReadStream(target).on("error", () => response.destroy()).pipe(response);
        return;
      }
    }
    const target = task && request.method === "PUT" ? sentFile(this.program, task, name) : undefined;
    if (!target) { sendJson(response, 404, { message: "no such file" }); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > LARGEST_SENT) throw new Error("The file is too big.");
      chunks.push(chunk);
    }
    if (!fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const temporary = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, Buffer.concat(chunks), { mode: 0o600 });
      fs.renameSync(temporary, target);
    }
    sendJson(response, 200, { ok: true });
  }
}

/** Whether an entry of a runner's is one it may write: well formed, and not the user's words. `cards`
 *  has what its agent asked. */
function takes(entry: RecordEntry, cards: RecordEntry[]): boolean {
  if (!entry || typeof entry !== "object" || !ownID(entry.id) || !Number.isFinite(Date.parse(entry.at))) return false;
  if (entry.kind === "message") return entry.from === "agent";
  // A card closed or let go there, or a permission answered there, where alone a yes is given
  // (src/approvals); not what the user answered to a question.
  if (entry.kind === "answer") return entry.text === undefined && (entry.choice === undefined || entry.choice === "closed"
    || cards.some((card) => card.kind === "card" && card.ask === "permission" && card.card === entry.card && Boolean(card.options?.includes(entry.choice!))));
  return FROM_RUNNERS.has(entry.kind);
}
