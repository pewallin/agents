// Answers the record contract's requests for one project, whatever transport brought them (the
// stream's stdin, the loopback host's POST /api/record). contract.ts says what each one is.
import { programName } from "../app-control/program.js";
import { markSeen } from "../app-control/seen.js";
import { ActionError, runAction, type ActionRequest, type CommandRunner } from "./actions.js";
import { RECORD_ACTIONS, answered, failed, recordName, type RecordReply, type RecordRequest } from "./contract.js";
import { readFrom, type RecordStore } from "./store.js";
import type { Vouch } from "./vouch.js";
import type { GivenBy } from "../approvals/rule.js";

export interface SessionOptions {
  /** Runs an action's command (tests give their own). */
  run?: CommandRunner;
  /** Asks the client that started the host whether it gave an act (`agents project host --vouch`). */
  vouch?: Vouch;
  /** What whoever asks through it has access to: this computer unless said. */
  by?: GivenBy;
  /** Hands on a line the store took because of a request (an `earlier`), as the stream would. */
  publish?: (line: Record<string, unknown>) => void;
  /** Reads entries from a cursor (an entry id): the record files by default. A host over other
   *  storage gives its own; nothing in the contract names a file or a process. */
  read?: typeof readFrom;
  /** Told of each record a client asks the page of, before it is answered: the host reads one it
   *  has only told in short (a resolved thread). */
  want?: (record: string) => void;
}

export class RecordSession {
  constructor(readonly program: string, readonly store: RecordStore, private readonly options: SessionOptions = {}) {}

  project(): string {
    try { return programName(this.program); } catch { return this.program.split("/").at(-1) ?? this.program; }
  }

  async handle(request: RecordRequest): Promise<RecordReply> {
    const name = recordName(request.record);
    if (!name) return failed(request, "usage", "record is \"coordinator\" or a thread's task.");
    try {
      if (request.op === "page" || request.op === "earlier") this.options.want?.(name);
      switch (request.op) {
        case "page": {
          const version = this.store.version(name);
          const since = request.since as { epoch?: unknown; record?: unknown; list?: unknown } | undefined;
          if (since && since.epoch === version.epoch && since.record === version.record && since.list === version.list) return answered(request, { same: true, version });
          return answered(request, { page: this.store.page(name, this.project()), version });
        }
        case "threads":
          return answered(request, { threads: this.store.threads(this.project()), version: { epoch: this.store.epoch, list: this.store.listVersion } });
        case "read":
          return answered(request, { ...(this.options.read ?? readFrom)(this.program, name, {
            ...(typeof request.before === "string" ? { before: request.before } : {}),
            ...(typeof request.after === "string" ? { after: request.after } : {}),
            ...(typeof request.limit === "number" ? { limit: request.limit } : {}),
          }) });
        case "earlier": {
          const { more, line } = this.store.earlier(name);
          if (line) this.options.publish?.(line);
          return answered(request, { more });
        }
        case "action": {
          if (typeof request.action !== "string" || !(RECORD_ACTIONS as readonly string[]).includes(request.action)) {
            return failed(request, "unknownAction", `action is one of ${RECORD_ACTIONS.join(", ")}.`);
          }
          // How far the user has read: a file of the record's own, not worth a command of its own.
          if (request.action === "seen") {
            if (typeof request.entry !== "string") return failed(request, "usage", "seen needs the entry the user has read to.");
            return answered(request, { result: { ...markSeen(this.program, name, request.entry) } });
          }
          const result = await runAction(this.program, { ...request, record: name } as ActionRequest, this.options.run, this.options.vouch, this.options.by);
          return answered(request, { result });
        }
        default:
          return failed(request, "usage", `No op '${String(request.op)}'.`);
      }
    } catch (error) {
      if (error instanceof ActionError) return failed(request, error.code, error.message);
      return failed(request, "failed", error instanceof Error ? error.message : String(error));
    }
  }
}
