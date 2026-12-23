// The clients that follow a host's lines (record contract, contract.ts), whatever carries them. Three
// kinds:
//
//   every record   what the stream always was: all the host holds, then each change
//   one record     (contract 4: `record`, and `after`, the last entry the client has) what that
//                  record's page shows: of the record only the entries the client lacks, and of
//                  the others their titles and states. `hello.resumed` says whether the client's
//                  own entries still stand; when not, it starts over with what comes. `ready` ends
//                  what the host held; what changes from then on follows.
//   the rows       (contract 4: `rows`) what the project's list of threads shows: titles and states,
//                  and of an entry only that it came. `ready` ends it too.
//
// A client keeps its place by an entry's id alone and the host keeps nothing of a client that has
// gone, so a connection may drop, the host may start again, or another host may answer (one that
// scales to zero, over other storage), and the client goes on from where it was.
import { hello } from "./contract.js";
import { paneOf } from "./page-store.js";
import { entriesSince, type RecordStore } from "./store.js";

export type Line = Record<string, unknown>;

export interface StreamSource {
  program: string;
  project: () => string;
  store: RecordStore;
  /** Told of the record a client follows before its lines are sent (session.ts `want`). */
  want?: (record: string) => void;
  /** Reads what a client lacks of a record: the record files by default, another storage's own. */
  since?: typeof entriesSince;
  /** What the host says of itself to a client that follows one record, in place of its `host`
   *  line (which names a loopback address and its token). */
  host?: () => Line | undefined;
}

export interface Follow { record?: string; after?: string; rows?: boolean }

/** The rows' own client: no record is named so. */
const ROWS = "/";

export class RecordStreams {
  private readonly clients = new Set<{ record?: string; send: (line: Line) => void }>();

  constructor(private readonly source: StreamSource) {}

  get size(): number { return this.clients.size; }

  /** Hands a line to every client it concerns. */
  publish(line: Line): void {
    for (const client of this.clients) {
      const told = client.record === undefined ? line : lineFor(line, client.record);
      if (told) client.send(told);
    }
  }

  /** Starts a client: what the host holds for it, then each change until the returned function ends it. */
  follow({ record: named, after, rows }: Follow, send: (line: Line) => void): () => void {
    const { program, store, want } = this.source;
    const record = rows ? ROWS : named;
    if (record !== undefined && !rows) want?.(record);
    const first = hello(program, this.source.project());
    if (record === undefined) {
      send(first);
      for (const line of store.snapshot()) send(line);
    } else if (rows) {
      send({ ...first, resumed: false });
      for (const line of store.snapshot()) {
        const told = line.type === "entry" || line.type === "host" ? undefined : lineFor(line, record);
        if (told) send(told);
      }
      send({ type: "ready", record: "" });
    } else {
      const { entries, more, resumed } = (this.source.since ?? entriesSince)(program, record, after);
      send({ ...first, resumed });
      const host = this.source.host ? this.source.host() : store.host && { type: "host", record: "", ...store.host };
      if (host) send(host);
      if (!resumed) send({ type: "window", record, more });
      for (const entry of entries) send({ type: "entry", record, entry });
      for (const line of store.snapshot()) {
        if (line.type === "host" || (line.record === record && (line.type === "entry" || line.type === "window"))) continue;
        const told = lineFor(line, record);
        if (told) send(told);
      }
      send({ type: "ready", record });
    }
    const client = { record, send };
    this.clients.add(client);
    return () => { this.clients.delete(client); };
  }
}

/** A line as the client that follows `record` gets it; undefined when it is none of its page's. Of
 *  the other records a page shows titles, states and the pane a thread's subagent has. */
export function lineFor(line: Line, record: string): Line | undefined {
  if (line.record === record) return line;
  if (line.record === "") return record === ROWS && line.type === "host" ? undefined : line;
  switch (line.type) {
    case "state":
    case "removed":
      return line;
    case "meta": {
      const { brief: _brief, ...told } = line;
      return told;
    }
    case "runs": {
      const runs = Array.isArray(line.runs) ? line.runs as Line[] : [];
      const pane = paneOf(runs);
      return { ...line, runs: runs.filter((run) => pane !== undefined && run.pane === pane).slice(0, 1) };
    }
    case "runner":
      return record === ROWS ? line : undefined;
    case "entry": {
      if (record !== ROWS) return undefined;
      const { id, at, kind } = (line.entry ?? {}) as Line;
      return { ...line, entry: { id, at, kind } };
    }
    default:
      return undefined;
  }
}
