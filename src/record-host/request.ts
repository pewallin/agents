// `agents project request --program <dir>`: one record-contract request, a line on stdin, for
// a client that runs a command per thing the user does (the app, on this Mac and over ssh). An
// action runs here, in this process, as the `agents project …` command it maps to (actions.ts), so
// it costs one start of the CLI as running that command did; its answer is that command's own
// (`{ok, result}` or `{ok: false, error}`, as every `--json` command answers). A `read` answers
// with the contract's reply. The user's act comes in the request: put in AGENTS_USER_ACT for the
// command, or checked over the app's forwarded socket where there is one (a remote host); it never
// travels in the command line or the environment from the app.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { outputResponse } from "../app-control/output.js";
import { givePassword, giveUserAct } from "../app-control/user-act.js";
import { markSeen } from "../app-control/seen.js";
import { ActionError, actionArguments, type ActionRequest } from "./actions.js";
import { RECORD_ACTIONS, answered, failed, parseRequest, recordName } from "./contract.js";
import { readFrom } from "./store.js";

/** The request: stdin's first line (or all of it, when it ends before a newline). The client may
 *  keep its end open. */
function readInput(input: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve) => {
    // Only what came is looked through: a request with a file's bytes comes in thousands of pieces.
    const parts: string[] = [];
    input.setEncoding("utf8");
    const done = () => { input.removeAllListeners("data"); input.pause(); resolve(parts.join("")); };
    input.on("data", (chunk: string) => {
      const end = chunk.indexOf("\n");
      parts.push(end >= 0 ? chunk.slice(0, end) : chunk);
      if (end >= 0) done();
    });
    input.on("end", done);
  });
}

function answer(line: Record<string, unknown>): never {
  process.stdout.write(`${JSON.stringify(line)}\n`);
  process.exit(line.ok === false ? 1 : 0);
}

/** The command an action's words name, run in this process. */
async function runCommand(words: string[]): Promise<Record<string, unknown>> {
  const [first, verb, ...rest] = words;
  if (first === "subagent-window") return (await import("../app-control/record-send.js")).runOpenAgent(words.slice(1));
  if (verb === "delete") return (await import("../app-control/record-delete.js")).runRecordDelete(rest);
  const records = await import("../app-control/record-send.js");
  const run = { send: records.runRecordSend, resolve: records.runRecordResolve, set: records.runProjectSet, stop: records.runProjectStop, react: (await import("../app-control/react.js")).runRecordReact }[verb as "send"];
  if (!run) throw new ActionError("unknownAction", `No command for '${String(verb)}'.`);
  return run(rest);
}

export async function runProjectRequest(program: string, input: NodeJS.ReadableStream = process.stdin): Promise<never> {
  let request;
  try { request = parseRequest(JSON.parse(await readInput(input))); } catch { request = undefined; }
  if (!request) answer(failed(undefined, "usage", "Give one record-contract request on stdin (contracts/record-request.schema.json)."));
  const name = recordName(request.record);
  if (!name) answer(failed(request, "usage", "record is \"coordinator\" or a thread's task."));
  if (request.op === "read") {
    answer(answered(request, { ...readFrom(program, name, {
      ...(typeof request.before === "string" ? { before: request.before } : {}),
      ...(typeof request.after === "string" ? { after: request.after } : {}),
      ...(typeof request.limit === "number" ? { limit: request.limit } : {}),
    }) }));
  }
  if (request.op !== "action") answer(failed(request, "usage", `'${request.op}' needs a host that follows the project (agents project watch or host); this one runs actions and reads.`));
  if (typeof request.action !== "string" || !(RECORD_ACTIONS as readonly string[]).includes(request.action)) {
    answer(failed(request, "unknownAction", `action is one of ${RECORD_ACTIONS.join(", ")}.`));
  }
  if (request.action === "seen") {
    if (typeof request.entry !== "string") answer(failed(request, "usage", "seen needs the entry the user has read to."));
    answer(answered(request, { result: { ...markSeen(program, name, request.entry) } }));
  }
  // Pasted files are saved for the command to attach; they go when this process does, also when
  // the command ends it (a refusal).
  const folder = Array.isArray(request.files) && request.files.some((file) => file && typeof file === "object" && "data" in file)
    ? fs.mkdtempSync(path.join(os.tmpdir(), "agents-record-send-")) : undefined;
  if (folder) process.on("exit", () => fs.rmSync(folder, { recursive: true, force: true }));
  let words: string[];
  try {
    words = actionArguments(program, { ...request, record: name } as ActionRequest, folder);
  } catch (error) {
    answer(failed(request, error instanceof ActionError ? error.code : "failed", error instanceof Error ? error.message : String(error)));
  }
  delete process.env.AGENTS_USER_ACT;
  const act = typeof request.act === "string" ? request.act : "";
  if (process.env.AGENTS_USER_ACT_SOCKET) giveUserAct(act);
  else if (act) process.env.AGENTS_USER_ACT = act;
  if (typeof request.password === "string") givePassword(request.password, typeof request.ask === "string" ? request.ask : undefined);
  try {
    outputResponse(await runCommand(words));
  } catch (error) {
    answer(failed(request, error instanceof ActionError ? error.code : "failed", error instanceof Error ? error.message : String(error)));
  }
  process.exit(0);
}
