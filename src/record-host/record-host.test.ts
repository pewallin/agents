import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendEntry, appendRun, recordDir } from "../app-control/record.js";
import { watchStep } from "../app-control/record-watch.js";
import { actionArguments, runAction, savedName, type CommandRunner } from "./actions.js";
import { RECORD_ACTIONS, RECORD_CONTRACT, hello, parseRequest, recordName } from "./contract.js";
import { startRecordHost, type RecordHost } from "./loopback.js";
import { RecordSession } from "./session.js";
import { RecordStore } from "./store.js";

let program: string;
const realHome = process.env.HOME;
const realAct = process.env.AGENTS_USER_ACT;
const realSocket = process.env.AGENTS_USER_ACT_SOCKET;
beforeEach(() => {
  program = fs.mkdtempSync(path.join(os.tmpdir(), "record-host-"));
  process.env.HOME = program;
  delete process.env.AGENTS_USER_ACT;
  delete process.env.AGENTS_USER_ACT_SOCKET;
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Docs site", folder: program }));
});
afterEach(() => {
  process.env.HOME = realHome;
  if (realAct === undefined) delete process.env.AGENTS_USER_ACT; else process.env.AGENTS_USER_ACT = realAct;
  if (realSocket === undefined) delete process.env.AGENTS_USER_ACT_SOCKET; else process.env.AGENTS_USER_ACT_SOCKET = realSocket;
  fs.rmSync(program, { recursive: true, force: true });
});

/** A coordinator that was asked something, a thread with a question for the user, and a long one. */
function project(): { question: ReturnType<typeof appendEntry> } {
  appendEntry(recordDir(program), { kind: "message", from: "user", text: "Fix the export" });
  const a = recordDir(program, "a");
  fs.mkdirSync(a, { recursive: true });
  fs.writeFileSync(path.join(a, "task.json"), JSON.stringify({ title: "Fix export quoting", createdAt: "2026-12-20T10:00:00.000Z" }));
  fs.writeFileSync(path.join(a, "brief.md"), "## Brief\nQuoted fields split on commas.\n");
  appendRun(a, { id: "r1", agent: "claude", start: "fresh", startedAt: "2026-12-20T10:00:01.000Z", pane: "%7" });
  appendEntry(a, { kind: "turn", run: "r1", phase: "start" });
  appendEntry(a, { kind: "post", run: "r1", text: "I fixed parseRow." });
  const question = appendEntry(a, { kind: "card", card: "q1", ask: "question", text: "Keep the spaces?", run: "r1" });
  appendEntry(a, { kind: "turn", run: "r1", phase: "end", outcome: "ok" });
  const b = recordDir(program, "b");
  fs.mkdirSync(b, { recursive: true });
  fs.writeFileSync(path.join(b, "task.json"), JSON.stringify({ title: "Long one" }));
  for (let index = 0; index < 300; index += 1) appendEntry(b, { kind: "message", from: "user", text: `line ${index}` });
  return { question };
}

/** A store fed as a stream feeds it: every line of the stream's start, entries in pages of 120. */
function fed(): RecordStore {
  const store = new RecordStore(program);
  for (const line of watchStep(program, new Map(), { entries: true, tail: 120 })) store.take(JSON.parse(JSON.stringify(line)));
  return store;
}

describe("the record contract", () => {
  it("says its version and what may be asked", () => {
    expect(hello(program, "Docs site")).toEqual({
      type: "hello", record: "", contract: RECORD_CONTRACT, program, project: "Docs site",
      ops: ["page", "threads", "read", "earlier", "action"], actions: [...RECORD_ACTIONS],
    });
  });

  it("takes only its own requests and records that stay in the project", () => {
    expect(parseRequest({ op: "page", record: "a" })).toEqual({ op: "page", record: "a" });
    expect(parseRequest({ op: "drop" })).toBeUndefined();
    expect(parseRequest({ earlier: { record: "a" } })).toBeUndefined();
    expect(parseRequest({ op: "page", id: 4 })).toBeUndefined();
    expect(recordName(undefined)).toBe("coordinator");
    expect(recordName("a-1")).toBe("a-1");
    for (const bad of ["../x", "a/b", ".hidden", "a\\b", 3]) expect(recordName(bad)).toBeUndefined();
  });
});

describe("a project's pages put together from its stream", () => {
  it("gives a thread's page as the app does: its record, its title, brief and the project's threads", () => {
    project();
    const page = fed().page("a", "Docs site");
    expect(page).toMatchObject({
      project: "Docs site", program, task: "a", state: "needs-you", title: "Fix export quoting",
      brief: "Quoted fields split on commas.",
      threads: [
        { task: "a", title: "Fix export quoting", state: "needs-you", pane: "%7" },
        { task: "b", title: "Long one", state: "working" },
      ],
    });
    expect((page.entries as Array<{ kind: string }>).map((entry) => entry.kind)).toEqual(["turn", "post", "card", "turn"]);
    expect(page.runs).toEqual([expect.objectContaining({ id: "r1", agent: "claude" })]);
    expect(page).not.toHaveProperty("more");
    expect(fed().page("coordinator", "Docs site")).toMatchObject({ project: "Docs site", state: "working" });
    expect(fed().page("coordinator", "Docs site")).not.toHaveProperty("task");
  });

  it("gives the Threads rows from the records alone", () => {
    project();
    expect(fed().threads("Docs site")).toEqual({
      program, name: "Docs site",
      threads: [
        { task: "a", title: "Fix export quoting", mark: "waits", line: "Keep the spaces?", at: expect.any(String), startedAt: "2026-12-20T10:00:00.000Z", agent: "claude", run: "r1" },
        { task: "b", title: "Long one", mark: "working", at: expect.any(String) },
      ],
    });
  });

  it("takes a long record's older pages as its page scrolls up, and no entry twice", () => {
    project();
    const store = fed();
    const first = store.page("b", "Docs site");
    expect(first.more).toBe(true);
    expect((first.entries as unknown[]).length).toBeLessThan(300);
    let more = true;
    for (let pages = 0; more && pages < 10; pages += 1) more = store.earlier("b").more;
    const texts = (store.page("b", "Docs site").entries as Array<{ text: string }>).map((entry) => entry.text);
    expect(texts).toEqual(Array.from({ length: 300 }, (_, index) => `line ${index}`));
    expect(store.page("b", "Docs site")).not.toHaveProperty("more");
  });

  it("tells a new subscriber what it holds, so a store fed by it gives the same pages", () => {
    project();
    const store = fed();
    store.take({ type: "host", record: "", url: "http://127.0.0.1:1", token: "t", cwd: program });
    const copy = new RecordStore(program);
    for (const line of store.snapshot()) copy.take(JSON.parse(JSON.stringify(line)));
    for (const name of ["coordinator", "a", "b"]) expect(copy.page(name, "Docs site")).toEqual(store.page(name, "Docs site"));
    expect(copy.threads("Docs site")).toEqual(store.threads("Docs site"));
  });

  it("forgets a thread that was deleted", () => {
    project();
    const store = fed();
    store.take({ type: "removed", record: "b" });
    expect((store.page("a", "Docs site").threads as Array<{ task: string }>).map((thread) => thread.task)).toEqual(["a"]);
  });
});

describe("what the user does on a page, as the app's commands", () => {
  const request = (action: string, more: Record<string, unknown> = {}) => ({ action, record: "a", ...more }) as Parameters<typeof actionArguments>[1];

  it("maps every action to the command the app runs for it", () => {
    expect(actionArguments(program, request("send", { text: "Trim them", steer: true, cid: "s1" })))
      .toEqual(["project", "send", "a", "--from", "user", "--program", program, "Trim them", "--steer", "--cid", "s1", "--json"]);
    expect(actionArguments(program, request("send", { text: "Trim", card: "q1" })))
      .toEqual(["project", "send", "a", "--from", "user", "--program", program, "Trim", "--card", "q1", "--json"]);
    // Where the user wrote it: only what is known of it, and nothing for a device nobody knows.
    expect(actionArguments(program, request("send", { text: "Trim", sentFrom: { device: "mac", name: 'Mac "mini"\n', here: true, page: "thread", pane: "%12", more: 1 } })))
      .toEqual(["project", "send", "a", "--from", "user", "--program", program, "Trim", "--sent-from", '{"device":"mac","name":"Mac mini","here":true,"page":"thread","pane":"%12"}', "--json"]);
    expect(actionArguments(program, request("send", { text: "Trim", sentFrom: { device: "toaster" } }))).not.toContain("--sent-from");
    expect(actionArguments(program, request("compact"))).toEqual(["project", "send", "a", "--from", "user", "--program", program, "--compact", "--json"]);
    expect(actionArguments(program, request("fresh"))).toEqual(["project", "send", "a", "--from", "user", "--program", program, "--fresh", "--json"]);
    expect(actionArguments(program, request("settings", { target: "thread", agent: "codex", model: "gpt-5", follow: true })))
      .toEqual(["project", "set", "--program", program, "--thread", "a", "--follow", "--agent", "codex", "--model", "gpt-5", "--json"]);
    expect(actionArguments(program, { action: "settings", record: "coordinator", target: "workers", restCompact: "on" }))
      .toEqual(["project", "set", "--program", program, "--workers", "--rest-compact", "on", "--json"]);
    expect(actionArguments(program, { action: "settings", record: "coordinator", target: "coordinator", noteWakes: "hold", screenerModel: "haiku" }))
      .toEqual(["project", "set", "--program", program, "--notes", "hold", "--screener-model", "haiku", "--json"]);
    expect(actionArguments(program, { action: "settings", record: "coordinator", target: "coordinator", otherProjects: "off" }))
      .toEqual(["project", "set", "--program", program, "--other-projects", "off", "--json"]);
    expect(actionArguments(program, request("settings", { target: "thread", forget: "3f".repeat(32) }))).toEqual(["project", "set", "--program", program, "--forget", "3f".repeat(32), "--json"]);
    expect(actionArguments(program, request("stop"))).toEqual(["project", "stop", "--program", program, "--thread", "a", "--json"]);
    // A new agent takes over when it is chosen: no Switch Now to send.
    expect(() => actionArguments(program, { action: "switch" as never, record: "coordinator" })).toThrow(/No action 'switch'/);
    expect(actionArguments(program, request("delete", { entry: "m1" }))).toEqual(["project", "delete", "a", "--program", program, "--entry", "m1", "--json"]);
    expect(actionArguments(program, request("undelete", { deleted: "d1" }))).toEqual(["project", "delete", "a", "--program", program, "--undo", "d1", "--json"]);
    expect(actionArguments(program, request("purge", { deleted: "d1" }))).toEqual(["project", "delete", "a", "--program", program, "--purge", "d1", "--json"]);
    expect(actionArguments(program, request("resolve"))).toEqual(["project", "resolve", "a", "--program", program, "--json"]);
    expect(actionArguments(program, request("reopen"))).toEqual(["project", "resolve", "a", "--program", program, "--reopen", "--json"]);
    expect(actionArguments(program, request("react", { post: "p1", emoji: "👍", cid: "s2" })))
      .toEqual(["project", "react", "a", "p1", "👍", "--from", "user", "--program", program, "--cid", "s2", "--json"]);
    expect(actionArguments(program, request("react", { post: "p1" }))).toEqual(["project", "react", "a", "p1", "--off", "--from", "user", "--program", program, "--json"]);
    expect(actionArguments(program, request("open-agent", { run: "r1" }))).toEqual(["subagent-window", "--program", program, "--task", "a", "--run", "r1", "--wake", "--json"]);
    expect(actionArguments(program, { action: "open-agent", record: "coordinator", run: "r1" })).toEqual(["subagent-window", "--program", program, "--run", "r1", "--wake", "--json"]);
  });

  it("refuses what makes no command", () => {
    expect(() => actionArguments(program, request("send"))).toThrow("Nothing to send");
    expect(() => actionArguments(program, { action: "resolve", record: "coordinator" })).toThrow("Only a thread");
    expect(() => actionArguments(program, request("settings", { target: "everyone" }))).toThrow("target");
    expect(() => actionArguments(program, request("settings", { target: "thread", noteWakes: "hold" }))).toThrow("coordinator's");
    expect(() => actionArguments(program, request("settings", { target: "thread", otherProjects: "off" }))).toThrow("project's own");
    expect(() => actionArguments(program, request("open-agent"))).toThrow("needs the run");
    expect(() => actionArguments(program, request("transcript" as never))).toThrow("No action");
  });

  it("saves a pasted file first and attaches it, then removes it", async () => {
    let seen: string[] = [];
    let saved = "";
    const run: CommandRunner = async (args) => {
      seen = args;
      saved = args[args.indexOf("--attach") + 1];
      expect(fs.readFileSync(saved, "utf8")).toBe("png bytes");
      return { status: 0, stdout: '{"ok":true,"result":{"queued":true}}\n' };
    };
    const result = await runAction(program, request("send", { text: "", files: [{ name: "Pasted image 10:12.png", data: Buffer.from("png bytes").toString("base64") }] }), run);
    expect(result).toEqual({ queued: true });
    expect(path.basename(saved)).toBe("Pasted-image-10-12.png");
    expect(seen.slice(0, 8)).toEqual(["project", "send", "a", "--from", "user", "--program", program, ""]);
    expect(fs.existsSync(saved)).toBe(false);
    expect(savedName("  ")).toBe("Pasted");
  });

  it("hands the command the app's act where it reads it, and never one of its own", async () => {
    const calls: Array<{ env: NodeJS.ProcessEnv; input?: string }> = [];
    const run: CommandRunner = async (_args, options) => { calls.push(options); return { status: 0, stdout: '{"ok":true,"result":{}}' }; };
    process.env.AGENTS_USER_ACT = "the host's own";
    await runAction(program, request("resolve", { act: "abc" }), run);
    await runAction(program, request("resolve"), run);
    process.env.AGENTS_USER_ACT_SOCKET = "/tmp/act.sock";
    await runAction(program, request("resolve", { act: "def" }), run);
    expect(calls[0].env.AGENTS_USER_ACT).toBe("abc");
    expect(calls[1].env.AGENTS_USER_ACT).toBeUndefined();
    expect(calls[2].env.AGENTS_USER_ACT).toBeUndefined();
    expect(calls[2].input).toBe("def\n");
  });

  it("says what the command refused", async () => {
    const run: CommandRunner = async () => ({ status: 2, stdout: '{"ok":false,"error":{"code":"userActRefused","message":"Only Agents Next sends a message as the user\'s; nothing was sent."}}\n' });
    const session = new RecordSession(program, new RecordStore(program), { run });
    expect(await session.handle({ op: "action", id: "1", action: "send", record: "a", text: "hi" })).toEqual({
      type: "reply", record: "", id: "1", ok: false, error: { code: "userActRefused", message: "Only Agents Next sends a message as the user's; nothing was sent." },
    });
  });
});

describe("a session answers the contract's requests", () => {
  it("answers a page only when it changed since the version the client has", async () => {
    project();
    const session = new RecordSession(program, fed());
    const first = await session.handle({ op: "page", id: "p", record: "a" });
    expect(first).toMatchObject({ type: "reply", record: "", id: "p", ok: true, page: { task: "a" }, version: { record: expect.any(Number), list: expect.any(Number) } });
    expect(await session.handle({ op: "page", record: "a", since: first.version })).toMatchObject({ ok: true, same: true });
    expect(await session.handle({ op: "page", record: "../x" })).toMatchObject({ ok: false, error: { code: "usage" } });
    // A host that started again counts from the start too: the same counts under another epoch
    // are another page, so the client gets it whole.
    const again = new RecordSession(program, fed());
    const after = await again.handle({ op: "page", record: "a", since: first.version });
    expect(after).toMatchObject({ ok: true, page: { task: "a" } });
    expect(after.same).toBeUndefined();
  });

  it("reads from the storage it is given", async () => {
    project();
    const read = vi.fn(() => ({ entries: [], more: false }));
    const session = new RecordSession(program, new RecordStore(program), { read });
    expect(await session.handle({ op: "read", record: "a", after: "m1" })).toMatchObject({ ok: true, entries: [], more: false });
    expect(read).toHaveBeenCalledWith(program, "a", { after: "m1" });
  });

  it("reads entries from a cursor, either way", async () => {
    project();
    const session = new RecordSession(program, new RecordStore(program));
    const newest = await session.handle({ op: "read", record: "b", limit: 50 }) as unknown as { entries: Array<{ id: string; text: string }>; more: boolean };
    expect(newest.entries.map((entry) => entry.text)).toEqual(Array.from({ length: 50 }, (_, index) => `line ${250 + index}`));
    expect(newest.more).toBe(true);
    const before = await session.handle({ op: "read", record: "b", before: newest.entries[0].id, limit: 10 }) as unknown as { entries: Array<{ text: string }> };
    expect(before.entries.at(-1)?.text).toBe("line 249");
    const after = await session.handle({ op: "read", record: "b", after: newest.entries[47].id }) as unknown as { entries: Array<{ text: string }>; more: boolean };
    expect(after).toMatchObject({ more: false });
    expect(after.entries.map((entry) => entry.text)).toEqual(["line 298", "line 299"]);
  });

  it("hands on the older entries it took for a page, as the stream's earlier line", async () => {
    project();
    const published: Array<Record<string, unknown>> = [];
    const session = new RecordSession(program, fed(), { publish: (line) => published.push(line) });
    expect(await session.handle({ op: "earlier", record: "b" })).toMatchObject({ ok: true, more: expect.any(Boolean) });
    expect(published).toEqual([expect.objectContaining({ type: "earlier", record: "b", entries: expect.any(Array) })]);
  });
});

describe("the record host on loopback", () => {
  let host: RecordHost | undefined;
  afterEach(() => { host?.close(); host = undefined; });

  async function started(run?: CommandRunner): Promise<RecordHost> {
    const web = path.join(program, "web");
    fs.mkdirSync(path.join(web, "assets"), { recursive: true });
    fs.writeFileSync(path.join(web, "index.html"), "<!doctype html><title>page</title>");
    fs.writeFileSync(path.join(web, "assets", "page.js"), "console.log(1)");
    host = await startRecordHost(program, { cwd: program, store: fed(), webRoot: web, ...(run ? { run } : {}) });
    return host;
  }
  const post = (body: unknown, token = host!.token) => fetch(`${host!.url}/api/record`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  it("serves the page bundle to anyone, and the records only with its token", async () => {
    project();
    await started();
    const shell = await fetch(`${host!.url}/?page=record&program=x&task=a`);
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain("<title>page</title>");
    expect((await fetch(`${host!.url}/assets/page.js`)).headers.get("content-type")).toContain("javascript");
    expect((await fetch(`${host!.url}/assets/..%2f..%2fprogram.json`)).status).toBe(404);
    expect((await post({ op: "page", record: "a" }, "wrong")).status).toBe(401);
    expect((await post({ hello: 1 })).status).toBe(400);
  });

  // The oldest client there can be: a page with no app around it and no extras at all. Reading,
  // writing and answering must work through the host alone.
  it("lets a page with no app read its record, write, and answer its question", async () => {
    const { question } = project();
    const commands: string[][] = [];
    const run: CommandRunner = async (args, options) => {
      commands.push(args);
      expect(options.env.AGENTS_USER_ACT).toBe("act-from-the-app");
      return { status: 0, stdout: '{"ok":true,"result":{"delivered":true}}\n' };
    };
    await started(run);
    const page = await (await post({ op: "page", id: "1", record: "a" })).json();
    expect(page).toMatchObject({ ok: true, page: { task: "a", state: "needs-you", entries: expect.arrayContaining([expect.objectContaining({ id: question.id, card: "q1" })]) } });
    const threads = await (await post({ op: "threads" })).json();
    expect(threads.threads.threads.map((row: { task: string }) => row.task)).toEqual(["a", "b"]);
    expect(await (await post({ op: "action", id: "2", action: "send", record: "a", text: "Thanks", act: "act-from-the-app" })).json())
      .toEqual({ type: "reply", record: "", id: "2", ok: true, result: { delivered: true } });
    expect(await (await post({ op: "action", action: "send", record: "a", text: "Trim them", card: "q1", act: "act-from-the-app" })).json())
      .toMatchObject({ ok: true });
    expect(commands.map((args) => args.slice(0, 3).concat(args.includes("--card") ? ["--card"] : []))).toEqual([
      ["project", "send", "a"], ["project", "send", "a", "--card"],
    ]);
  });

  it("streams hello, what it holds, then each line it is handed", async () => {
    project();
    await started();
    const controller = new AbortController();
    const response = await fetch(`${host!.url}/api/record/events?token=${host!.token}`, { signal: controller.signal });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    let text = "";
    const until = async (found: (text: string) => boolean) => {
      while (!found(text)) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
    };
    await until((seen) => seen.includes('"record":"b"') && seen.includes('"type":"state"'));
    const lines = text.split("\n\n").filter((chunk) => chunk.startsWith("data: ")).map((chunk) => JSON.parse(chunk.slice(6)));
    expect(lines[0]).toMatchObject({ type: "hello", contract: RECORD_CONTRACT, project: "Docs site" });
    host!.publish({ type: "state", record: "a", state: "working" });
    await until((seen) => seen.includes('"state":"working","record":"a"') || seen.includes('{"type":"state","record":"a","state":"working"}'));
    expect(text).toContain('{"type":"state","record":"a","state":"working"}');
    controller.abort();
  });

  it("sends all a big project holds, however much waits before the client reads its first line", async () => {
    project();
    await started();
    const words = "x".repeat(64 * 1024);
    for (let index = 0; index < 400; index += 1) host!.store.take({ type: "entry", record: `t${index % 8}`, entry: { id: `e${index}`, at: "2026-12-20T10:00:00.000Z", kind: "post", text: words } });
    const controller = new AbortController();
    const response = await fetch(`${host!.url}/api/record/events?token=${host!.token}`, { signal: controller.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let end = "";
    while (!end.includes('"state":"working"')) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size === 0) host!.publish({ type: "state", record: "a", state: "working" });
      size += value.length;
      end = (end + decoder.decode(value, { stream: true })).slice(-200);
    }
    expect(size).toBeGreaterThan(400 * words.length);
    expect(end).toContain('"state":"working"');
    controller.abort();
  });
});
