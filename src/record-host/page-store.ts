// A project's records as the lines of its stream told them, put together into what a page shows
// (the record contract's `page` and `threads`). This is the middle the app had to write for itself
// (the Mac's ProjectRecordStreams, Windows' copy of it); a host now hands it to any client. Its
// output is the app's, field for field: contracts/record-host.example.jsonl is held to both.
//
// Nothing here reads a file or needs node: a host keeps one (store.ts adds what reads the record's
// files), and so does a page that follows a host over the network (web/acp-view/src/hub-client.ts).

export interface StoredRecord {
  entries: Array<Record<string, unknown>>;
  runs: Array<Record<string, unknown>>;
  steps?: Record<string, unknown>;
  state: string;
  line?: string;
  title?: string;
  brief?: string;
  createdAt?: string;
  /** When it was resolved, while it is. */
  resolvedAt?: string;
  settings?: Record<string, unknown>;
  report?: Record<string, unknown>;
  now?: Record<string, unknown>;
  usage?: Record<string, unknown>;
  /** How far the user has read it; null when they have not opened it. */
  seen?: Record<string, unknown> | null;
  /** The user's other computer it runs on, and whether that is connected. */
  runner?: Record<string, unknown>;
  ids: Set<string>;
  /** Older entries are left out (a long record comes in pages). */
  more: boolean;
}

/** What a page was last handed: its record's version and that of what every page shows. The
 *  counts are this store's own, so they only compare under the same epoch: a host that starts
 *  again (or another host over the same project) has another epoch, and a client then gets the
 *  whole page back instead of a wrong `same`. */
export interface PageVersion { epoch: string; record: number; list: number }

/** How many entries a long record's page takes at a time. */
export const PAGE_ENTRIES = 120;

const LIST_LINES = new Set(["state", "meta", "runs", "runner"]);

export class PageStore {
  readonly records = new Map<string, StoredRecord>();
  readonly recordVersions = new Map<string, number>();
  listVersion = 0;
  host?: { url: string; token: string; cwd: string; approves?: string; terminal?: true };

  /** program: the project, as its host names it. epoch: names this store's counts. */
  constructor(readonly program: string, readonly epoch: string) {}

  /** Takes one line of the stream (record-watch.ts). */
  take(line: Record<string, unknown>): void {
    const type = line.type;
    const name = line.record;
    if (typeof type !== "string" || typeof name !== "string") return;
    if (type === "host") {
      if (typeof line.url === "string" && typeof line.token === "string" && typeof line.cwd === "string") this.host = { url: line.url, token: line.token, cwd: line.cwd, ...(typeof line.approves === "string" ? { approves: line.approves } : {}), ...(line.terminal === true ? { terminal: true } : {}) };
      this.listVersion += 1;
      return;
    }
    if (type === "removed") {
      if (this.records.delete(name)) this.listVersion += 1;
      return;
    }
    const record = this.records.get(name) ?? { entries: [], runs: [], state: "idle", ids: new Set<string>(), more: false };
    switch (type) {
      case "entry": {
        const entry = line.entry as Record<string, unknown> | undefined;
        if (!entry || typeof entry !== "object") return;
        if (typeof entry.id === "string") {
          if (record.ids.has(entry.id)) return;
          record.ids.add(entry.id);
        }
        record.entries.push(entry);
        break;
      }
      case "window":
        // A stream started again keeps what the page loaded.
        if (record.entries.length === 0) record.more = line.more === true;
        break;
      case "earlier": {
        const older = (Array.isArray(line.entries) ? line.entries as Array<Record<string, unknown>> : [])
          .filter((entry) => typeof entry.id !== "string" || !record.ids.has(entry.id));
        for (const entry of older) if (typeof entry.id === "string") record.ids.add(entry.id);
        record.entries.unshift(...older);
        record.more = line.more === true;
        break;
      }
      case "state":
        if (typeof line.state === "string") record.state = line.state;
        record.line = typeof line.line === "string" ? line.line : undefined;
        if (typeof line.title === "string") record.title = line.title;
        record.resolvedAt = typeof line.resolvedAt === "string" ? line.resolvedAt : undefined;
        break;
      case "steps":
        record.steps = object(line.steps);
        break;
      case "runs":
        record.runs = Array.isArray(line.runs) ? line.runs as Array<Record<string, unknown>> : [];
        break;
      case "settings":
        record.settings = object(line.settings);
        break;
      case "report":
        record.report = object(line.report);
        break;
      case "now":
        record.now = object(line.now);
        break;
      case "usage":
        record.usage = object(line.usage);
        break;
      case "seen":
        record.seen = object(line.seen) ?? null;
        break;
      case "runner":
        record.runner = object(line.runner);
        break;
      case "meta":
        if (typeof line.title === "string") record.title = line.title;
        if (typeof line.brief === "string") record.brief = line.brief;
        if (typeof line.createdAt === "string") record.createdAt = line.createdAt;
        break;
      default:
        return;
    }
    this.records.set(name, record);
    this.recordVersions.set(name, (this.recordVersions.get(name) ?? 0) + 1);
    if (LIST_LINES.has(type)) this.listVersion += 1;
  }

  version(name: string): PageVersion {
    return { epoch: this.epoch, record: this.recordVersions.get(name) ?? 0, list: this.listVersion };
  }

  /** What a page of `name` ("coordinator" or a task) shows: its record and the project's threads.
   *  The app's ProjectRecordStreams.pageJSON gives the same, plus the agents its profiles name. */
  page(name: string, project: string): Record<string, unknown> {
    const record = this.records.get(name) ?? { entries: [], runs: [], state: "idle", ids: new Set<string>(), more: false };
    const page: Record<string, unknown> = { project, program: this.program, entries: record.entries, runs: record.runs, state: record.state };
    if (name !== "coordinator") page.task = name;
    if (record.more) page.more = true;
    page.threads = [...this.records.entries()].filter(([task]) => task !== "coordinator").sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([task, thread]) => {
        const pane = paneOf(thread.runs);
        return { task, title: thread.title ?? task, state: thread.state, ...(pane ? { pane } : {}) };
      });
    if (record.title !== undefined) page.title = record.title;
    if (record.brief !== undefined) page.brief = record.brief;
    if (record.report) page.report = record.report;
    if (record.now) page.now = record.now;
    if (record.usage) page.usage = record.usage;
    if (record.seen !== undefined) page.seen = record.seen;
    if (record.runner) page.runner = record.runner;
    if (this.host) page.host = this.host;
    if (record.steps) page.steps = record.steps;
    if (record.settings) page.settings = record.settings;
    return page;
  }

  /** The project's Threads rows from the records alone (the app's ProjectRecordStreams.threadsJSON). */
  threads(name: string): Record<string, unknown> {
    const rows = [...this.records.entries()].filter(([task]) => task !== "coordinator").sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([task, record]) => {
        const mark = record.state === "needs-you" ? "waits" : ["working", "failed", "resolved"].includes(record.state) ? record.state : "idle";
        const row: Record<string, unknown> = { task, title: record.title ?? task, mark };
        if (record.line !== undefined) row.line = record.line;
        const at = record.resolvedAt ?? record.entries.at(-1)?.at;
        if (typeof at === "string") row.at = at;
        if (record.createdAt) row.startedAt = record.createdAt;
        const turn = latestTurn(record.entries, record.runs);
        if (turn) { row.agent = turn.agent; row.run = turn.run; }
        if (record.runner) { row.on = record.runner.name; if (record.runner.connected !== true) row.away = true; }
        return row;
      });
    return { program: this.program, name, threads: rows };
  }

  /** The lines that tell a new subscriber what the store holds, as a stream's start would. */
  snapshot(): Array<Record<string, unknown>> {
    const lines: Array<Record<string, unknown>> = [];
    if (this.host) lines.push({ type: "host", record: "", ...this.host });
    for (const [name, record] of this.records) {
      if (name !== "coordinator") lines.push({ type: "meta", record: name, ...(record.title !== undefined ? { title: record.title } : {}), ...(record.brief !== undefined ? { brief: record.brief } : {}), ...(record.createdAt ? { createdAt: record.createdAt } : {}) });
      // A resolved thread told in short has no entries to say this of.
      if (record.entries.length) lines.push({ type: "window", record: name, more: record.more });
      for (const entry of record.entries) lines.push({ type: "entry", record: name, entry });
      lines.push({ type: "state", record: name, state: record.state, ...(record.line !== undefined ? { line: record.line } : {}), ...(record.title !== undefined && name !== "coordinator" ? { title: record.title } : {}), ...(record.resolvedAt ? { resolvedAt: record.resolvedAt } : {}) });
      if (record.runs.length) lines.push({ type: "runs", record: name, runs: record.runs });
      if (record.steps) lines.push({ type: "steps", record: name, steps: record.steps });
      if (record.settings) lines.push({ type: "settings", record: name, settings: record.settings });
      if (record.report) lines.push({ type: "report", record: name, report: record.report });
      if (record.now) lines.push({ type: "now", record: name, now: record.now });
      if (record.usage) lines.push({ type: "usage", record: name, usage: record.usage });
      if (record.seen !== undefined) lines.push({ type: "seen", record: name, seen: record.seen });
      if (record.runner) lines.push({ type: "runner", record: name, runner: record.runner });
    }
    return lines;
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The pane of a thread's running subagent, else of its last one (runs are newest first). */
export function paneOf(runs: Array<Record<string, unknown>>): string | undefined {
  const running = runs.find((run) => run.endedAt === undefined && typeof run.pane === "string");
  const pane = (running ?? runs.find((run) => typeof run.pane === "string"))?.pane;
  return typeof pane === "string" ? pane : undefined;
}

/** The agent that ran a record's latest turn, and its run (record.ts latestTurnAgent, on lines). */
function latestTurn(entries: Array<Record<string, unknown>>, runs: Array<Record<string, unknown>>): { agent: string; run: string } | undefined {
  const of = (run: Record<string, unknown> | undefined) => (run && typeof run.agent === "string" && run.agent && typeof run.id === "string" ? { agent: run.agent, run: run.id } : undefined);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.kind !== "turn" || typeof entry.run !== "string") continue;
    const found = of(runs.find((run) => run.id === entry.run));
    if (found) return found;
  }
  for (const run of runs) { const found = of(run); if (found) return found; }
  return undefined;
}
