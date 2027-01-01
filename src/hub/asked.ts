// What a hub's client may ask of a project's record, checked before the request becomes the words of
// a command (record-host/actions.ts) on this computer. The app's own pages come with the app; what
// comes to a hub is whatever someone with a key sends.
import fs from "node:fs";
import path from "node:path";
import { coordinatorChoice, threadOwnChoice, workersOwnChoice } from "../app-control/agent-settings.js";
import { isThreadDir, recordDir } from "../app-control/record.js";
import { AGENT_EXECUTABLES } from "../app-control/processes.js";
import { recordName, type RecordRequest } from "../record-host/contract.js";
import type { ProjectFiles } from "./lookups.js";

/** The longest message: a command's words have a limit of the system's own (128 KB each on Linux). */
const LONGEST_TEXT = 100_000;
const MOST_FILES = 20;
/** What names something, in a request: one short word, never an option of the command's. */
const NAMES = ["card", "cid", "entry", "post", "emoji", "deleted", "run", "target", "model", "effort", "approvals", "restCompact", "noteWakes", "screenerAgent", "screenerModel", "otherProjects"];

/** Whether the project has a record of this name. */
export function hasRecord(program: string, name: string): boolean {
  return name === "coordinator" || (!name.startsWith("-") && isThreadDir(recordDir(program, name)));
}

/** The commands a client may choose an agent by: those this project runs already, and an agent by its
 *  bare name. A command of a client's own making would be a way to run anything here. */
export function mayRun(program: string, command: string): boolean {
  const wanted = command.trim();
  if (AGENT_EXECUTABLES.has(wanted)) return true;
  let tasks: string[] = [];
  try { tasks = fs.readdirSync(path.join(program, "tasks")); } catch { /* no threads yet */ }
  return [coordinatorChoice(program), workersOwnChoice(program), ...tasks.map((task) => threadOwnChoice(program, task))].some((choice) => choice?.agent === wanted);
}

/** Why a request is not taken; undefined when it is. */
export function refusal(request: RecordRequest, files: ProjectFiles): string | undefined {
  const { program } = files;
  const record = recordName(request.record);
  if (request.op !== "threads" && (!record || !hasRecord(program, record))) return "The project has no such thread.";
  if (request.op !== "action") return undefined;
  for (const name of NAMES) {
    const value = request[name];
    if (value !== undefined && (typeof value !== "string" || value.startsWith("-") || value.length > 200 || /[\0\r\n]/.test(value))) return `${name} is not understood.`;
  }
  if (typeof request.text === "string" && Buffer.byteLength(request.text) > LONGEST_TEXT) return "The message is too long to send as text. Attach it as a file.";
  if (typeof request.text === "string" && request.text.includes("\0")) return "The message has a character that cannot be sent.";
  if (request.agent !== undefined && (typeof request.agent !== "string" || !mayRun(program, request.agent))) return "Another command can be chosen only on the hub's own computer.";
  if (request.files === undefined) return undefined;
  if (!Array.isArray(request.files) || request.files.length > MOST_FILES) return `At most ${MOST_FILES} files go with a message.`;
  for (const file of request.files as Array<{ path?: unknown; data?: unknown } | null>) {
    if (!file || typeof file !== "object") return "A file could not be read.";
    if (file.path !== undefined && (typeof file.path !== "string" || !files.shown(file.path))) return "Only a file of the project's, or one sent with the message, can be attached.";
  }
  return undefined;
}
