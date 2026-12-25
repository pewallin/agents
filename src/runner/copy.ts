// A project as a runner's computer has it (docs/runner.md): a folder with the same files a project
// has where it is kept, for the threads that run here and nothing else of it. The agents, the
// supervisor and the commands work in it as in any project; this file only carries: what the hub
// tells into it (apply), and what happened in it back (gather, up).
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { recordStartFailure, restAfterTurn } from "../app-control/home.js";
import { queueNames, readQueued } from "../app-control/messages.js";
import { fileOf, locked } from "../app-control/memory.js";
import { readJSON, taskPaths, writeFileAtomic } from "../app-control/program.js";
import { addEntries, readRecord, readRuns, recordDir, type RecordEntry } from "../app-control/record.js";
import { validValue } from "../app-control/agent-settings.js";
import { AGENT_EXECUTABLES } from "../app-control/processes.js";
import { recordName } from "../record-host/contract.js";
import { runAction, runSelf } from "../record-host/actions.js";
import { vouchSocket } from "../record-host/vouch.js";
import { mayAnswer } from "../approvals/rule.js";
import { addedLines, carried, filesOf, ownID, placed, plainName, saidHash, sentFile, shifted, THREAD_FILES, type Down, type Places, type Up } from "./carry.js";
import { indexWith, memoriesOf, memoryName, mergedMemory } from "./memory.js";

/** What the person at this computer said when it joined: how its agents run here is theirs to say. */
export interface RunnerChoice { /** The command an agent of that name starts with here. */ agent?: string; approvals?: string }

/** How far each side has what the other has, kept so that a runner started again goes on from there. */
interface Synced {
  /** The last entry of the hub's record that this copy has taken, by thread. */
  have: Record<string, string>;
  /** The last entry of this copy's record that the hub has. */
  sent: Record<string, string>;
  /** What the hub has of each thread's other files, by a hash. */
  files: Record<string, string>;
  /** The memory as the hub last had it. */
  memory: string;
  /** What the hub has of each subject in memory/, by a hash. */
  subjects: Record<string, string>;
}

/** What is to be sent, and what to note once it has been. */
export interface Bundle { uploads: Array<{ record: string; file: string }>; lines: Up[]; done: () => void }

const hashOf = (text: string) => createHash("sha1").update(text).digest("hex");
const read = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return undefined; } };
/** The most entries that go in one piece. */
const ENTRIES_AT_ONCE = 200;
const NOTES_AT_ONCE = 50;
/** And about how much of them: what a slow network carries before it counts as silent. */
const BYTES_AT_ONCE = 512 * 1024;

/** The first of `entries` that go in one piece. */
function piece(entries: RecordEntry[]): RecordEntry[] {
  let bytes = 0;
  const end = entries.findIndex((entry, index) => index >= ENTRIES_AT_ONCE || (index > 0 && (bytes += JSON.stringify(entry).length) > BYTES_AT_ONCE));
  return end < 0 ? entries : entries.slice(0, end);
}

/** Whether an entry the hub sent may be written here. Everything but a yes to what an agent here
 *  asked, however it is put (approvals/rule.ts), and a card of the hub's own making, which would ask
 *  in the agent's name. */
export function allowedFromHub(entry: RecordEntry, record: RecordEntry[]): boolean {
  if (entry.kind === "card") return entry.ask !== "permission";
  if (entry.kind !== "answer") return true;
  const asked = record.filter((each): each is Extract<RecordEntry, { kind: "card" }> => each.kind === "card" && each.ask === "permission" && each.card === entry.card);
  const said = [entry.choice, entry.text].filter((each) => each !== undefined);
  return said.every((each) => asked.every((card) => mayAnswer(card, each, "project")));
}

export interface CopyParts {
  /** Fetches a file sent in a thread from the hub, by its path on the wire, into `target`, which it
   *  leaves alone when the hub has none. Fails when the network went. */
  fetchFile: (record: string, name: string, target: string, signal?: AbortSignal) => Promise<void>;
  /** Runs `agents runner act` (act.ts): a command of its own, because what it does may end it. */
  act?: (work: Record<string, unknown>) => Promise<void>;
  /** The hub's address, which marks the copy as one. */
  hub: string;
  choice?: RunnerChoice;
  /** This computer cannot ask for a password, so a request here can only be refused. */
  onlyNo?: boolean;
}

export class WorkingCopy {
  private readonly synced: Synced;
  private readonly syncedFile: string;
  private readonly notes: string;
  /** Sizes and times looked at last, so a quiet project costs a few looks at its folder. */
  private readonly looked = new Map<string, string>();
  private readonly answers: Up[] = [];
  private work: Promise<void> = Promise.resolve();
  /** How far this computer's clock is behind the hub's (ms, less than none when ahead), as the hub
   *  last said: each side's record has its own time. */
  behind = 0;

  /** Whether a request here can only be refused. */
  get onlyNo(): boolean { return this.parts.onlyNo === true; }

  constructor(readonly places: Places, private readonly parts: CopyParts) {
    this.syncedFile = path.join(places.program, ".run", "sync.json");
    this.notes = path.join(places.program, ".run", "notes");
    this.synced = { have: {}, sent: {}, files: {}, memory: "", subjects: {}, ...readJSON<Partial<Synced>>(this.syncedFile, {}) };
  }

  /** The last entry of each thread it has, for the hub to go on from. */
  have(): Record<string, string> { return { ...this.synced.have }; }

  /** Takes a line of the hub's, after those before it. One that fails (a picture that did not come
   *  whole) ends its connection, `over`, and what came after it on that one is left: the next one
   *  starts from the last entry this copy has, so nothing is passed over. */
  apply(line: Down, over?: AbortController): Promise<void> {
    const own = placed(line, this.places);
    // Something to do now (stop a turn) waits for nothing that is still being taken in.
    if (own.type === "ask") return this.ask(own);
    this.work = this.work.then(() => (over?.signal.aborted ? undefined : this.take(own, over?.signal))).catch((error) => {
      if (over?.signal.aborted) return;
      console.error(`${own.record || "the project"}: ${error instanceof Error ? error.message : String(error)}`);
      over?.abort(error);
    });
    return this.work;
  }

  private async take(line: Exclude<Down, { type: "ask" }>, signal?: AbortSignal): Promise<void> {
    const { program, folder } = this.places;
    const here = (at: string) => shifted(at, -this.behind);
    if (line.type === "project") {
      const file = path.join(program, "program.json");
      const before = readJSON<Record<string, unknown>>(file, {});
      // Named, with no agent of its own: its coordinator is where the project is kept, and nothing
      // here starts another.
      writeFileAtomic(file, `${JSON.stringify({ ...before, name: plainName(line.name) || path.basename(program), folder, runsFor: this.parts.hub, created: before.created ?? new Date().toISOString(), ...(line.language ? { language: plainName(line.language) } : {}) }, null, 2)}\n`);
      if (line.memory !== undefined) this.takeMemory(line.memory);
      return;
    }
    if (line.type === "subject") return this.takeSubject(line.name, line.text);
    const task = recordName(line.record);
    if (!task || task === "coordinator") return;
    if (line.type === "thread") {
      const file = taskPaths(program, task).meta;
      const before = readJSON<Record<string, unknown> | undefined>(file, undefined);
      const { resolved: _was, ...kept } = before ?? {};
      const { agent } = line.settings;
      const title = plainName(line.title);
      // One word for the agent's own option, and never an option itself.
      const option = (value: string | undefined) => (value && validValue(value) && !value.startsWith("-") ? value : undefined);
      const own = this.parts.choice?.agent;
      // An agent by its name, never a command of the other computer's making.
      const command = own && agent === path.basename(own.split(/\s+/)[0]) ? own : agent && AGENT_EXECUTABLES.has(agent) ? agent : undefined;
      writeFileAtomic(file, `${JSON.stringify({
        ...kept, task, createdAt: line.createdAt ? here(line.createdAt) : new Date().toISOString(), cwd: folder,
        ...(title ? { title } : {}), ...(command ? { agent: command } : {}),
        model: option(line.settings.model), effort: option(line.settings.effort), approvals: this.parts.choice?.approvals, resolved: line.resolved,
      }, null, 2)}\n`);
      if (line.resolved) { if (before && !before.resolved) restAfterTurn(program, task, "its thread was resolved"); return; }
      if (readRuns(recordDir(program, task)).length || readRecord(recordDir(program, task)).length) return;
      if (!command) recordStartFailure(program, task, undefined, `this computer knows no agent called ${agent ?? "(none)"}; choose another for this thread`);
      else await this.act(task, { start: { prompt: line.prompt, language: line.language && plainName(line.language), title } });
      return;
    }
    // A hub of a later version may have more to say than this one knows.
    if (line.type !== "entries") return;
    const dir = recordDir(program, task);
    const known = new Set(readRecord(dir).map((entry) => entry.id));
    for (const entry of line.entries) {
      // An id names files here (its message's record): one the CLI did not make is no entry of ours.
      if (!ownID(entry.id)) continue;
      if (!known.has(entry.id) && !allowedFromHub(entry, readRecord(dir))) console.error(`${task}: what the hub sent as an approval was left out: that is given here (agents approve).`);
      else if (!known.has(entry.id)) await this.takeEntry(task, dir, { ...entry, at: here(entry.at) }, signal);
      this.synced.have[task] = entry.id;
      this.keep();
    }
  }

  /** An entry of the hub's record: into this one's, and what was said to the thread to its agent. */
  private async takeEntry(task: string, dir: string, entry: RecordEntry, signal?: AbortSignal): Promise<void> {
    for (const file of filesOf(entry)) {
      const target = sentFile(this.places.program, task, file, true);
      if (target && !fs.existsSync(target)) await this.parts.fetchFile(task, carried(file, this.places), target, signal);
    }
    if (entry.kind === "message" || entry.kind === "answer") await this.act(task, { entry }, signal);
    // Written by what delivered it; also when that failed, so the thread shows both.
    addEntries(dir, [entry]);
  }

  /** Has a command of this CLI do what the hub's user or coordinator asks of a thread here; what it
   *  could not do is said in the thread, where whoever asked reads it. */
  private async act(task: string, work: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    try {
      await (this.parts.act ?? runAct)({ program: this.places.program, task, ...work });
    } catch (error) {
      // Stopped in the middle of it (Ctrl-C ends its command too): done when it is next connected.
      if (signal?.aborted) throw error;
      recordStartFailure(this.places.program, task, undefined, error instanceof Error ? error.message : String(error));
    }
  }

  private async ask(line: Extract<Down, { type: "ask" }>): Promise<void> {
    const act = randomBytes(24).toString("hex");
    try {
      const action = String(line.request.action) as Parameters<typeof runAction>[1]["action"];
      if (!recordName(line.record) || line.record === "coordinator" || !["stop", "compact", "fresh", "delete", "undelete"].includes(action)) throw new Error("Not something a runner does.");
      const result = await runAction(this.places.program, { ...line.request, action, record: line.record, act }, runSelf, async (given) => given === act);
      this.answers.push({ type: "answer", record: line.record, id: line.id, ok: true, result });
    } catch (error) {
      this.answers.push({ type: "answer", record: line.record, id: line.id, ok: false, error: { code: (error as { code?: string }).code ?? "failed", message: error instanceof Error ? error.message : String(error) } });
    }
  }

  private takeMemory(text: string): void {
    const file = path.join(this.places.program, "MEMORY.md");
    locked(this.places.program, () => {
      const own = read(file);
      const added = own === undefined ? [] : addedLines(this.synced.memory, own);
      const next = indexWith(text, added);
      if (next !== own) writeFileAtomic(file, next);
    });
    this.synced.memory = text;
    this.keep();
  }

  private takeSubject(name: string, text: string): void {
    if (!memoryName(name)) return;
    const { program } = this.places;
    const file = fileOf(program, name);
    locked(program, () => {
      const own = read(file);
      const next = own === undefined || saidHash(own, this.places) === this.synced.subjects[name] ? text : mergedMemory(text, own);
      if (next !== own) writeFileAtomic(file, next);
    });
    this.synced.subjects[name] = saidHash(text, this.places);
    this.keep();
  }

  /** Puts aside what waits for the project's coordinator, which does not run here: done also while
   *  the hub is out of reach, so nothing here takes it for a coordinator that is only resting. */
  gather(): void {
    const { program } = this.places;
    const queue = path.join(program, ".queue", "coordinator");
    for (const name of [...queueNames(program, "coordinator", ".txt"), ...queueNames(program, "coordinator", ".info")]) {
      fs.mkdirSync(this.notes, { recursive: true, mode: 0o700 });
      try { fs.renameSync(path.join(queue, name), path.join(this.notes, name)); } catch { /* the next look */ }
    }
  }

  /** What the hub does not have yet; nothing when it has all. */
  up(): Bundle | undefined {
    const { program } = this.places;
    const lines: Up[] = [];
    const uploads: Bundle["uploads"] = [];
    const after: Array<() => void> = [];
    const answers = this.answers.slice();
    if (answers.length) { lines.push(...answers); after.push(() => this.answers.splice(0, answers.length)); }
    let tasks: string[] = [];
    try { tasks = fs.readdirSync(path.join(program, "tasks")).sort(); } catch { /* no thread yet */ }
    for (const task of tasks) {
      const dir = recordDir(program, task);
      const fresh = this.fresh(path.join(dir, "conversation.jsonl"), after);
      if (fresh) {
        const all = readRecord(dir, { after: this.synced.sent[task] });
        const now = piece(all);
        const entries = now.filter((entry) => !["resolved", "started", "purged"].includes(entry.kind) && !(entry.kind === "message" && entry.from === "user"));
        for (const entry of entries) for (const file of filesOf(entry)) if (sentFile(program, task, file) && fs.existsSync(file)) uploads.push({ record: task, file });
        if (entries.length) lines.push({ type: "entries", record: task, entries });
        const last = now.at(-1);
        if (last) after.push(() => { this.synced.sent[task] = last.id; });
        // More than goes at once: looked at again right after.
        if (all.length > now.length) after.push(() => this.looked.delete(path.join(dir, "conversation.jsonl")));
      }
      if (this.fresh(path.join(dir, "runs.jsonl"), after)) {
        const runs = readRuns(dir);
        this.whole(`${task} runs`, JSON.stringify(runs), after, () => lines.push({ type: "runs", record: task, runs }));
      }
      for (const name of THREAD_FILES) {
        const file = path.join(dir, name);
        if (!this.fresh(file, after)) continue;
        const text = read(file);
        this.whole(`${task} ${name}`, text ?? "", after, () => lines.push({ type: "file", record: task, name, ...(text === undefined ? {} : { text }) }));
      }
    }
    let notes: string[] = [];
    try { notes = fs.readdirSync(this.notes).sort().slice(0, NOTES_AT_ONCE); } catch { /* none */ }
    for (const name of notes) {
      const file = path.join(this.notes, name);
      const note = readQueued(file);
      const record = note?.event?.thread ?? "";
      if (note && record) lines.push({ type: "note", record, name, note });
      after.push(() => fs.rmSync(file, { force: true }));
    }
    const memory = path.join(program, "MEMORY.md");
    const text = read(memory);
    if (text !== undefined && text !== this.synced.memory) {
      const was = this.synced.memory;
      lines.push({ type: "memory", record: "", was, text, added: addedLines(was, text) });
      after.push(() => { this.synced.memory = text; });
    }
    for (const { name, file } of memoriesOf(program)) {
      const subject = this.fresh(file, after) ? read(file) : undefined;
      const was = this.synced.subjects[name] ?? "";
      const hash = subject === undefined ? was : saidHash(subject, this.places);
      if (subject === undefined || hash === was) continue;
      lines.push({ type: "subject", record: "", name, was, text: subject });
      after.push(() => { this.synced.subjects[name] = hash; });
    }
    if (!lines.length) { if (after.length) { for (const each of after) each(); this.keep(); } return undefined; }
    // The memory is one for all: a folder in it is each computer's own. What a thread says and asks is
    // about this checkout, whose files the project's computer has not: it keeps this folder's path.
    const said = { ...this.places, folder: "" };
    return { uploads, lines: lines.map((line) => carried(line, line.type === "memory" || line.type === "subject" ? this.places : said)), done: () => { for (const each of after) each(); this.keep(); } };
  }

  /** Whether a file changed since the hub was last told of it. */
  private fresh(file: string, after: Array<() => void>): boolean {
    let stamp = "-";
    try { const stat = fs.statSync(file); stamp = `${stat.size}:${stat.mtimeMs}`; } catch { /* none */ }
    if (this.looked.get(file) === stamp) return false;
    after.push(() => { this.looked.set(file, stamp); });
    return true;
  }

  private whole(key: string, text: string, after: Array<() => void>, send: () => void): void {
    const hash = text ? hashOf(text) : "";
    if ((this.synced.files[key] ?? "") === hash) return;
    send();
    after.push(() => { this.synced.files[key] = hash; });
  }

  private keep(): void {
    writeFileAtomic(this.syncedFile, `${JSON.stringify(this.synced)}\n`);
  }
}

/** Runs act.ts as a command: vouched for by this process, which took the work from the hub whose
 *  key it holds, so no agent here can send in the user's name by running it. */
async function runAct(work: Record<string, unknown>): Promise<void> {
  const act = randomBytes(24).toString("hex");
  const socket = await vouchSocket(async (given) => given === act, "project");
  const file = path.join(String(work.program), ".run", `act-${randomBytes(6).toString("hex")}.json`);
  try {
    writeFileAtomic(file, JSON.stringify(work));
    const { stdout } = await runSelf(["runner", "act", file], { env: { ...process.env, AGENTS_USER_ACT_SOCKET: socket.path }, input: `${act}\n` });
    let answer: { ok?: boolean; error?: { message?: string } };
    try { answer = JSON.parse(stdout.trim().split("\n").at(-1) ?? ""); } catch { throw new Error("The command that starts it gave no answer."); }
    if (!answer.ok) throw new Error(answer.error?.message ?? "It could not be done here.");
  } finally {
    socket.close();
    fs.rmSync(file, { force: true });
  }
}
