import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendEntry, recordDir } from "../app-control/record.js";
import { alwaysAllow, ruleHash } from "../approvals/always.js";

// `agents project request`, as the app runs it for what the user does on a page: the request on
// stdin, the act in it, checked over the socket the app forwards (a remote host's way, which needs
// no app here).
let program: string;
beforeEach(() => {
  program = fs.mkdtempSync(path.join(os.tmpdir(), "record-request-"));
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Docs site", folder: program }));
  appendEntry(recordDir(program), { kind: "message", from: "user", text: "Fix the export" });
  const c = recordDir(program, "c");
  fs.mkdirSync(c, { recursive: true });
  fs.writeFileSync(path.join(c, "task.json"), JSON.stringify({ title: "Quiet one" }));
});
afterEach(() => fs.rmSync(program, { recursive: true, force: true }));

/** Runs the request with an act socket that answers `verified` and keeps the acts it was asked. */
async function request(body: unknown, verified = true): Promise<{ status: number | null; answer: Record<string, unknown>; acts: string[] }> {
  const socket = path.join(program, "act.sock");
  const acts: string[] = [];
  const server = net.createServer((connection) => connection.on("data", (chunk) => {
    acts.push(JSON.parse(chunk.toString("utf8")).act);
    connection.end(`${JSON.stringify({ verified })}\n`);
  }));
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    const env = { ...process.env, HOME: program, AGENTS_HOME: path.join(program, "home"), AGENTS_USER_ACT_SOCKET: socket };
    delete env.TMUX;
    delete env.AGENTS_USER_ACT;
    const child = spawn(process.execPath, ["./node_modules/.bin/vite-node", "--script", "src/cli.ts", "project", "request", "--program", program], { cwd: process.cwd(), env });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    // One line, the end kept open as the app's is until the answer (vite-node ends with its stdin).
    child.stdin.write(`${typeof body === "string" ? body : JSON.stringify(body)}\n`);
    const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
    child.stdin.destroy();
    return { status, answer: JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}"), acts };
  } finally {
    server.close();
  }
}

describe("agents project request", () => {
  it("runs an action as its command, with the act the request carries", async () => {
    const done = await request({ op: "action", action: "settings", record: "c", target: "thread", agent: "claude", effort: "high", act: "act-1" });
    expect(done.answer).toMatchObject({ ok: true });
    expect(done.acts).toEqual(["act-1"]);
    expect(JSON.parse(fs.readFileSync(path.join(recordDir(program, "c"), "task.json"), "utf8"))).toMatchObject({ effort: "high" });
  }, 30_000);

  it("takes back what is always allowed, for the user at the computer alone", async () => {
    const own = path.join(program, "home", "always-allowed");
    const rule = { kind: "command", value: "npm test" } as const;
    alwaysAllow(program, rule, { own, roots: path.join(program, "none") });
    const forget = (id: string, verified?: boolean) => request({ op: "action", action: "settings", record: "c", target: "thread", forget: id, act: "act-3" }, verified);
    expect((await forget(ruleHash(program, rule), false)).answer).toMatchObject({ ok: false, error: { code: "userActRefused" } });
    expect((await forget("npm test")).answer).toMatchObject({ ok: false, error: { code: "usage" } });
    expect(fs.readdirSync(own)).toHaveLength(1);
    expect((await forget(ruleHash(program, rule))).answer).toMatchObject({ ok: true, result: { forgot: ruleHash(program, rule) } });
    expect(fs.readdirSync(own)).toHaveLength(0);
  }, 60_000);

  it("refuses what only the user may do when the app does not vouch for the act", async () => {
    const refused = await request({ op: "action", action: "settings", record: "c", target: "thread", effort: "low", act: "act-2" }, false);
    expect(refused.status).not.toBe(0);
    expect(refused.answer).toMatchObject({ ok: false, error: { code: "userActRefused" } });
    expect(refused.acts).toEqual(["act-2"]);
  }, 30_000);

  it("reads from a cursor and says what it cannot do", async () => {
    const read = await request({ id: "r", op: "read", record: "coordinator" });
    expect(read.answer).toMatchObject({ type: "reply", id: "r", ok: true, more: false, entries: [{ kind: "message", text: "Fix the export" }] });
    expect((await request({ op: "page", record: "c" })).answer).toMatchObject({ ok: false, error: { code: "usage" } });
    expect((await request("not json")).answer).toMatchObject({ ok: false, error: { code: "usage" } });
    expect((await request({ op: "action", action: "launch", record: "c" })).answer).toMatchObject({ ok: false, error: { code: "unknownAction" } });
  }, 60_000);
});
