// What the user does on a record page, as the `agents project …` command it maps to: the one place
// that mapping is (the Mac app sends the page's request through `agents project request`,
// request.ts). A host runs that command as a child of its own, with the app's act for the user
// when the request carries one: the command checks it as it always has (requireUserAct), so the
// host vouches for nobody.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getSelfArgv } from "../paths.js";
import { RECORD_ACTIONS, type RecordAction } from "./contract.js";
import { readSentFrom } from "../app-control/sent-from.js";
import { vouchSocket, type Vouch } from "./vouch.js";
import type { GivenBy } from "../approvals/rule.js";

export interface ActionRequest {
  action: RecordAction;
  /** "coordinator" or a thread's task. */
  record: string;
  act?: string;
  [key: string]: unknown;
}

export class ActionError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** The command's words (after `agents`) for an action, and the files it saves for a send first. */
export function actionArguments(program: string, request: ActionRequest, savedIn?: string): string[] {
  const record = request.record;
  const task = record === "coordinator" ? undefined : record;
  const text = (key: string) => (typeof request[key] === "string" ? request[key] as string : undefined);
  switch (request.action) {
    case "send": {
      const words = text("text") ?? "";
      const sent = Array.isArray(request.files) ? request.files as Array<Record<string, unknown>> : [];
      if (!words && !sent.length) throw new ActionError("usage", "Nothing to send.");
      // A message of one word that is also an option ("--fresh") stays a message: the command trims it.
      const args = ["project", "send", record, "--from", "user", "--program", program, words.startsWith("--") ? ` ${words}` : words];
      for (const file of savedFiles(sent, savedIn)) args.push("--attach", file);
      if (request.steer === true) args.push("--steer");
      if (text("card")) args.push("--card", text("card")!);
      const sentFrom = readSentFrom(request.sentFrom);
      if (sentFrom) args.push("--sent-from", JSON.stringify(sentFrom));
      if (text("cid")) args.push("--cid", text("cid")!);
      return [...args, "--json"];
    }
    case "compact":
    case "fresh":
      return ["project", "send", record, "--from", "user", "--program", program, request.action === "fresh" ? "--fresh" : "--compact", "--json"];
    case "settings": {
      const target = text("target");
      if (!target || !["coordinator", "workers", "thread"].includes(target)) throw new ActionError("usage", "settings needs target coordinator, workers or thread.");
      const args = ["project", "set", "--program", program];
      const rest = text("restCompact");
      const notes = text("noteWakes"), screenerAgent = text("screenerAgent"), screenerModel = text("screenerModel");
      if (rest !== undefined) {
        if (!["on", "off", "follow"].includes(rest)) throw new ActionError("usage", "restCompact is on, off or follow.");
        if (target === "workers") args.push("--workers");
        if (target === "thread" && task) args.push("--thread", task);
        return [...args, "--rest-compact", rest, "--json"];
      }
      if (notes !== undefined || screenerAgent !== undefined || screenerModel !== undefined) {
        if (target !== "coordinator") throw new ActionError("usage", "Thread notes are the coordinator's.");
        if (notes !== undefined) args.push("--notes", notes);
        if (screenerAgent !== undefined) args.push("--screener-agent", screenerAgent);
        if (screenerModel !== undefined) args.push("--screener-model", screenerModel);
        return [...args, "--json"];
      }
      if (text("forget") !== undefined) return [...args, "--forget", text("forget")!, "--json"];
      if (text("otherProjects") !== undefined) {
        if (target !== "coordinator") throw new ActionError("usage", "Messages with other projects are the project's own setting.");
        return [...args, "--other-projects", text("otherProjects")!, "--json"];
      }
      if (target === "workers") args.push("--workers");
      if (target === "thread" && task) args.push("--thread", task);
      if (request.follow === true) args.push("--follow");
      if (text("agent")) args.push("--agent", text("agent")!);
      if (text("model") !== undefined) args.push("--model", text("model")!);
      if (text("effort") !== undefined) args.push("--effort", text("effort")!);
      if (text("approvals") !== undefined) args.push("--approvals", text("approvals")!);
      return [...args, "--json"];
    }
    case "stop":
      return ["project", request.action, "--program", program, ...(task ? ["--thread", task] : []), "--json"];
    case "delete":
    case "undelete":
    case "purge": {
      const args = ["project", "delete", record, "--program", program];
      if (request.action === "delete") {
        if (!text("entry")) throw new ActionError("usage", "delete needs the entry it starts at.");
        args.push("--entry", text("entry")!);
      } else {
        if (!text("deleted")) throw new ActionError("usage", `${request.action} needs the deleted line it is about.`);
        args.push(request.action === "undelete" ? "--undo" : "--purge", text("deleted")!);
      }
      return [...args, "--json"];
    }
    case "resolve":
    case "reopen":
      if (!task) throw new ActionError("usage", "Only a thread is resolved or reopened.");
      return ["project", "resolve", task, "--program", program, ...(request.action === "reopen" ? ["--reopen"] : []), "--json"];
    case "react": {
      if (!text("post")) throw new ActionError("usage", "react needs the post it is under.");
      const sentFrom = readSentFrom(request.sentFrom);
      return ["project", "react", record, text("post")!, text("emoji") ?? "--off", "--from", "user", "--program", program,
        ...(sentFrom ? ["--sent-from", JSON.stringify(sentFrom)] : []), ...(text("cid") ? ["--cid", text("cid")!] : []), "--json"];
    }
    case "open-agent":
      if (!text("run")) throw new ActionError("usage", "open-agent needs the run it is about.");
      return ["subagent-window", "--program", program, ...(task ? ["--task", task] : []), "--run", text("run")!, "--wake", "--json"];
    default:
      throw new ActionError("unknownAction", `No action '${String(request.action)}'; the contract has ${RECORD_ACTIONS.join(", ")}.`);
  }
}

/** Files sent with a message as paths the command attaches: a path as given, or a pasted file's
 *  bytes (base64) written into `folder` first, under a name with no spaces (RecordPages.savedFiles). */
export function savedFiles(sent: Array<Record<string, unknown>>, folder?: string): string[] {
  const used = new Set<string>();
  return sent.map((file) => {
    if (typeof file.path === "string" && file.path) return file.path;
    if (typeof file.data !== "string" || !folder) throw new ActionError("usage", "A pasted file could not be read.");
    const data = Buffer.from(file.data, "base64");
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    let name = savedName(typeof file.name === "string" ? file.name : "");
    const ext = path.extname(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    for (let count = 2; used.has(name); count += 1) name = `${stem}-${count}${ext}`;
    used.add(name);
    const target = path.join(folder, name);
    fs.writeFileSync(target, data, { mode: 0o600 });
    return target;
  });
}

/** A file name with no spaces or characters a path in a message would break on. */
export function savedName(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{N}._-]/gu, "-").replace(/-{2,}/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return cleaned || "Pasted";
}

export type CommandRunner = (args: string[], options: { env: NodeJS.ProcessEnv; input?: string }) => Promise<{ status: number | null; stdout: string }>;

/** Runs this CLI again with `args`. */
export const runSelf: CommandRunner = (args, options) => new Promise((resolve, reject) => {
  const [command, ...first] = getSelfArgv();
  if (!command) { reject(new ActionError("noCLI", "This CLI cannot start itself.")); return; }
  const child = spawn(command, [...first, ...args], { env: options.env, stdio: ["pipe", "pipe", "ignore"] });
  let stdout = "";
  const timer = setTimeout(() => child.kill("SIGTERM"), 120_000);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.on("error", (error) => { clearTimeout(timer); reject(error); });
  child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout }); });
  child.stdin.on("error", () => { /* it did not read its input */ });
  child.stdin.end(options.input ?? "");
});

/** Runs an action's command and answers its result, or throws with what the command said. The
 *  act goes where the command reads it: on stdin where something answers for it over a socket (the
 *  app's, forwarded to this host in AGENTS_USER_ACT_SOCKET, or the host's own to the client that
 *  started it, `vouch`), else in AGENTS_USER_ACT. */
export async function runAction(program: string, request: ActionRequest, run: CommandRunner = runSelf, vouch?: Vouch, by?: GivenBy): Promise<Record<string, unknown>> {
  const folder = Array.isArray(request.files) && request.files.length ? fs.mkdtempSync(path.join(os.tmpdir(), "agents-record-send-")) : undefined;
  let socket: Awaited<ReturnType<typeof vouchSocket>> | undefined;
  try {
    const args = actionArguments(program, request, folder);
    const env = { ...process.env };
    delete env.AGENTS_USER_ACT;
    if (request.act && vouch) {
      socket = await vouchSocket(vouch, by);
      env.AGENTS_USER_ACT_SOCKET = socket.path;
    }
    const forwarded = Boolean(env.AGENTS_USER_ACT_SOCKET);
    if (request.act && !forwarded) env.AGENTS_USER_ACT = request.act;
    const { stdout } = await run(args, { env, ...(request.act && forwarded ? { input: `${request.act}\n` } : {}) });
    const line = stdout.trim().split("\n").at(-1) ?? "";
    let answer: { ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
    try { answer = JSON.parse(line); } catch { throw new ActionError("noAnswer", "The command gave no answer."); }
    if (answer.ok !== true) {
      throw new ActionError(typeof answer.error?.code === "string" ? answer.error.code : "failed", typeof answer.error?.message === "string" ? answer.error.message : "The command failed.");
    }
    return answer.result && typeof answer.result === "object" ? answer.result as Record<string, unknown> : {};
  } finally {
    socket?.close();
    if (folder) fs.rmSync(folder, { recursive: true, force: true });
  }
}
