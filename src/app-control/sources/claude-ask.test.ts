import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { askForCopy, requestText, sendToSession } from "./claude-ask.js";
import { fetchClaudeProject, followClaudeProject } from "./claude-project.js";
import { ledgerFile, ledgerOf } from "./sources.js";

let root: string;
let program: string;
let sent: Array<{ session: string; request: string }>;
const git = (...args: string[]) => execFileSync("git", ["-C", path.join(root, "notes"), "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
/** The copy at Claude, with what its threads' list says besides the threads. */
function copy(list?: Record<string, unknown>) {
  const at = path.join(root, "notes/shop/threads");
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, "../manifest.json"), JSON.stringify({ format: 1, project: "Shop", copiedAt: "2026-12-31T03:00:00Z", files: [] }));
  if (list) fs.writeFileSync(path.join(at, "manifest.json"), JSON.stringify({ format: 1, threads: [], ...list }));
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "copy");
}
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-ask-")));
  program = path.join(root, "program");
  fs.mkdirSync(path.join(root, "notes"));
  fs.mkdirSync(program);
  git("init", "-q", "-b", "claude/notes");
  sent = [];
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const copyThread = { id: "cmsg_1", session: "cse_01Ab" };
const fetch = () => fetchClaudeProject(program, ledgerOf(program).follow!);
function follow() {
  const follow = followClaudeProject(program, { url: path.join(root, "notes"), isPrivate: true }, []);
  fs.writeFileSync(ledgerFile(program), JSON.stringify({ sources: {}, follow }));
}
const send = (then?: (request: string) => void) => (session: string, text: string) => {
  const request = /"answered": "(r-\w+)"/.exec(text)![1];
  sent.push({ session, request });
  then?.(request);
  return undefined;
};

it("asks the session that makes the copy, and waits for the copy that answers", async () => {
  copy({ copyThread });
  follow();
  const answer = send((request) => copy({ copyThread, answered: request }));
  expect(await askForCopy(program, fetch, 5, { send: answer, every: 1 })).toEqual({ asked: true, answered: true });
  expect(await askForCopy(program, fetch, 5, { send: answer, every: 1 })).toEqual({ asked: true, answered: true });
  expect(sent.map(({ session }) => session)).toEqual(["cse_01Ab", "cse_01Ab"]);
  expect(sent[0].request).not.toBe(sent[1].request);
});

it("waits on for a request that is not answered yet, and asks anew after an hour", async () => {
  copy({ copyThread, answered: "r-old" });
  follow();
  const unanswered = { asked: true, answered: false };
  expect(await askForCopy(program, fetch, 0.02, { send: send(), every: 1 })).toEqual(unanswered);
  expect(await askForCopy(program, fetch, 0.02, { send: send(), every: 1 })).toEqual(unanswered);
  expect(sent).toHaveLength(1);
  copy({ copyThread, answered: sent[0].request });
  // Answered since: the next one asks for a copy of its own.
  expect(await askForCopy(program, fetch, 0.02, { send: send(), every: 1 })).toEqual(unanswered);
  expect(sent).toHaveLength(2);
  expect(await askForCopy(program, fetch, 0.02, { send: send(), every: 1, now: () => Date.now() + 61 * 60_000 })).toEqual(unanswered);
  expect(sent).toHaveLength(3);
});

it("asks nobody where the copy names no session, and says why a message did not go", async () => {
  copy();
  follow();
  expect(await askForCopy(program, fetch, 5, { send: send() })).toEqual({ asked: false });
  copy({ copyThread: { session: "--resume" } });
  expect(await askForCopy(program, fetch, 5, { send: send() })).toEqual({ asked: false });
  expect(sent).toEqual([]);
  copy({ copyThread });
  expect(await askForCopy(program, fetch, 5, { send: () => "Session not found" })).toEqual({ asked: false, problem: "Session not found" });
  expect(ledgerOf(program).asked).toBeUndefined();
});

it.skipIf(process.platform === "win32")("sends by Claude Code, and passes on why it refused", () => {
  const bin = path.join(root, "bin");
  const was = process.env.PATH;
  const claude = (script: string) => fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  fs.mkdirSync(bin);
  try {
    process.env.PATH = bin;
    expect(sendToSession("cse_1", "x")).toContain("not installed");
    process.env.PATH = `${bin}:${was}`;
    claude(`printf '%s\\n' "$@" > "${root}/args"; echo '{"ok":true}'`);
    expect(sendToSession("cse_1", requestText("shop", "r-1"))).toBeUndefined();
    expect(fs.readFileSync(path.join(root, "args"), "utf8")).toBe(`-p\n${requestText("shop", "r-1")}\n--cloud\ncse_1\n--output-format\njson\n`);
    claude(`echo '{"ok":false,"error":"The session is archived"}'; exit 1`);
    expect(sendToSession("cse_1", "x")).toBe("The session is archived");
    claude("echo warning >&2; echo 'Error: sign in' >&2; exit 1");
    expect(sendToSession("cse_1", "x")).toBe("Error: sign in");
  } finally {
    process.env.PATH = was;
  }
});
