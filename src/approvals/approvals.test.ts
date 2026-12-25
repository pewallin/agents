import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordedToolCall } from "../acp-host.js";
import { HostedSession } from "../acp-hosted-session.js";
import { LooserLevel, effectiveSettings, looser, writeSettings } from "../app-control/agent-settings.js";
import { appendEntry, readRecord, recordDir } from "../app-control/record.js";
import { answerCard } from "../app-control/record-send.js";
import { verifyOverSocket } from "../app-control/user-act.js";
import { vouchSocket } from "../record-host/vouch.js";
import { listed } from "./cli.js";
import { allow, offered } from "./give.js";
import { asksAlways, cannotProve, allowAsRoot, forgetAsRoot, prove, proven, requestHash, rootsAlone, setAsksAlways } from "./proof.js";
import { keptElsewhere, mayAnswer, saysNo } from "./rule.js";
import { answer, waitingApprovals } from "./waiting.js";

let root: string;
let program: string;
const asked = { ask: "permission" as const, text: "May it run this?", options: ["Yes", "Yes, always", "No"], kinds: ["allow_once", "allow_always", "reject_once"], tool: { title: "npm publish", kind: "execute", rawInput: { command: "npm publish" } } };

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "approvals-")));
  program = path.join(root, "projects", "shop");
  fs.mkdirSync(path.join(program, "tasks", "cart"), { recursive: true });
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder: root, agent: "claude", approvals: "acceptEdits" }));
  fs.writeFileSync(path.join(program, "tasks", "cart", "task.json"), JSON.stringify({ title: "Cart" }));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("an app that answers for this computer", () => {
  const rule = { kind: "command" as const, value: "npm publish" };
  const waits = () => {
    appendEntry(recordDir(program, "cart"), { kind: "card", card: "perm-1", ...asked, rule });
    return waitingApprovals(program)[0];
  };

  it("is given each request whole, and what an always covers", () => {
    const all = listed(program, "Shop", waits(), undefined);
    expect(all).toMatchObject({ card: "perm-1", name: "Shop", task: "cart", title: "Cart", options: [{ name: "Yes" }, { name: "Yes, always", always: "Run npm publish" }, { name: "No", no: true }] });
    expect(all.ask).toMatch(/^[0-9a-f]{64}$/);
    expect(listed(program, "Shop", waits(), "sudo asks for none").options).toEqual([{ name: "No", no: true }]);
  });

  it("names exactly what was shown: another request by the same card is another", () => {
    const waiting = waits();
    const other = { ...waiting, card: { ...waiting.card, tool: { rawInput: { command: "npm publish --force" } } } };
    expect(listed(program, "Shop", other, undefined).ask).not.toBe(listed(program, "Shop", waiting, undefined).ask);
  });

  it("gives the password on sudo's stdin, one try of it", () => {
    const sudo = path.join(root, "sudo");
    const said = path.join(root, "said");
    fs.writeFileSync(sudo, `#!/bin/sh\nprintf '%s|' "$@" >> "${said}"\nread -r given\n[ "$given" = "open sesame" ] || exit 1\nshift 4\nexec "$@"\n`, { mode: 0o755 });
    const hash = "a".repeat(64);
    const file = path.join(root, hash);
    fs.writeFileSync(file, "");
    expect(forgetAsRoot(hash, root, { sudo, password: "wrong" })).toBe(false);
    expect(forgetAsRoot(hash, root, { sudo, password: "wrong\nopen sesame" })).toBe(false);
    expect(fs.existsSync(file)).toBe(true);
    expect(forgetAsRoot(hash, root, { sudo, password: "open sesame" })).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(prove("not a hash", { sudo, password: "open sesame" })).toBe(false);
    // A rule given as the computer joins a project goes on the same list, whole.
    const given = { folder: path.join(root, "list"), hash, text: "{\"rule\":\"npm test -- 'a b' $HOME\"}" };
    expect(allowAsRoot(given, { sudo, password: "wrong" })).toBe(false);
    expect(allowAsRoot(given, { sudo, password: "open sesame" })).toBe(true);
    expect(fs.readFileSync(path.join(root, "list", hash), "utf8")).toBe(given.text);
    expect(allowAsRoot({ ...given, hash: "../x" }, { sudo, password: "open sesame" })).toBe(false);
    const words = fs.readFileSync(said, "utf8");
    expect(words.startsWith("-k|-S|-p||/bin/rm|")).toBe(true);
    expect(words).not.toContain("sesame");
  });
});

describe("the choice that every yes takes the password", () => {
  it("is a file root alone could have written, put there and taken away with the password", () => {
    const sudo = path.join(root, "sudo");
    fs.writeFileSync(sudo, `#!/bin/sh\nread -r given\n[ "$given" = "open sesame" ] || exit 1\nshift 4\nexec "$@"\n`, { mode: 0o755 });
    const file = path.join(root, "agents-next", "ask-always");
    setAsksAlways(true, { sudo, file, password: "wrong" });
    expect(fs.existsSync(file)).toBe(false);
    setAsksAlways(true, { sudo, file, password: "open sesame" });
    expect(fs.existsSync(file)).toBe(true);
    expect(asksAlways(file, () => true)).toBe(true);
    // One the user, and so an agent, could have written counts for nothing.
    expect(asksAlways(file, (each) => rootsAlone(each, process.getuid!() + 1))).toBe(false);
    setAsksAlways(false, { sudo, file, password: "open sesame" });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("makes an app come back with the password, and what it is for", () => {
    appendEntry(recordDir(program, "cart"), { kind: "card", card: "perm-1", ...asked });
    const waiting = waitingApprovals(program)[0];
    const refusal = allow(program, waiting, "Yes", undefined);
    // A machine whose sudo asks for none says so instead.
    expect(["passwordNeeded", "onlyNo"]).toContain(refusal?.code);
    if (refusal?.asks) expect(refusal.asks).toMatchObject({ ask: listed(program, "Shop", waiting, undefined).ask, title: "Cart", detail: "npm publish" });
    expect(readRecord(recordDir(program, "cart")).some((entry) => entry.kind === "answer")).toBe(false);
  });

  it("knows the level a change would give, by name", () => {
    let refused: unknown;
    try { writeSettings(program, { kind: "coordinator" }, { approvals: "bypassPermissions", noLooser: true }); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(LooserLevel);
    expect(refused).toMatchObject({ level: "bypassPermissions", levelName: "Bypass permissions" });
  });
});

describe("who may say yes", () => {
  it("is whoever has access to the computer; the project alone gives a no", async () => {
    expect(["Yes", "Yes, always", "No", "Something else"].map((option) => mayAnswer(asked, option, "project"))).toEqual([false, false, true, false]);
    expect(mayAnswer(asked, "Yes", "computer")).toBe(true);
    // Without its kinds nothing says which one refuses.
    expect(saysNo({ options: ["Yes", "No"] }, "No")).toBe(false);
    const dir = recordDir(program, "cart");
    appendEntry(dir, { kind: "card", card: "perm-1", ...asked });
    await expect(answerCard(program, "cart", "perm-1", "Yes", undefined, "project")).rejects.toThrow();
    expect(readRecord(dir).some((entry) => entry.kind === "answer")).toBe(false);
    expect(await answerCard(program, "cart", "perm-1", "No", undefined, "project")).toMatchObject({ permission: true });
    appendEntry(dir, { kind: "card", card: "perm-2", ...asked });
    expect(await answerCard(program, "cart", "perm-2", "Yes")).toMatchObject({ permission: true });
  });

  it("is told with the act: a hub's client has the project alone", async () => {
    for (const by of ["project", "computer"] as const) {
      const socket = await vouchSocket(async (act) => act === "a", by);
      expect(await verifyOverSocket(socket.path, "a")).toEqual({ verified: true, ...(by === "project" ? { by } : {}) });
      expect(await verifyOverSocket(socket.path, "b")).toMatchObject({ verified: false });
      socket.close();
    }
  });

  it("knows a project kept on another computer by where it lies, also through a link", () => {
    const copies = path.join(root, "runner", "projects");
    fs.mkdirSync(path.join(copies, "a"), { recursive: true });
    fs.symlinkSync(copies, path.join(root, "link"));
    expect([path.join(copies, "a"), path.join(root, "link", "a"), copies, program].map((each) => keptElsewhere(each, copies))).toEqual([true, true, false, false]);
  });
});

describe("a looser level from the project alone", () => {
  const settings = () => JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8"));
  const set = (change: Parameters<typeof writeSettings>[2]) => writeSettings(program, { kind: "coordinator" }, { ...change, noLooser: true });

  it("is refused, a stricter one is not", () => {
    expect(() => set({ approvals: "bypassPermissions" })).toThrow(/without asking/);
    expect(() => set({ agent: "claude --dangerously-skip-permissions", approvals: "bypassPermissions" })).toThrow(/without asking/);
    expect(settings().approvals).toBe("acceptEdits");
    set({ model: "opus" });
    set({ approvals: "default" });
    expect(settings()).toMatchObject({ model: "opus" });
    expect(effectiveSettings(program).command).not.toMatch(/acceptEdits|bypass|dangerously/);
    // Its own words for asking about everything are the command's, which may say otherwise.
    expect(() => set({ agent: "claude --dangerously-skip-permissions" })).toThrow(/without asking/);
    // From the computer itself it is the user's to choose.
    writeSettings(program, { kind: "coordinator" }, { approvals: "bypassPermissions" });
    expect(settings().approvals).toBe("bypassPermissions");
  });

  it("comes with no other agent either, nor with another command of the same", () => {
    set({ agent: "claude --dangerously-skip-permissions" });
    expect(settings().approvals).toBe("acceptEdits");
    set({ agent: "codex" });
    expect(settings()).toMatchObject({ agent: "codex", approvals: "read-only" });
    expect(() => set({ approvals: "agent" })).toThrow(/without asking/);
    // Pi asks about nothing.
    expect(() => set({ agent: "pi" })).toThrow(/without asking/);
    // Back to the one before, with the level the user chose for it.
    set({ agent: "claude" });
    expect(settings()).toMatchObject({ agent: "claude", approvals: "acceptEdits" });
  });

  it("is not got by following another choice", () => {
    writeSettings(program, { kind: "thread", task: "cart" }, { approvals: "default" });
    expect(() => writeSettings(program, { kind: "thread", task: "cart" }, { follow: true, noLooser: true })).toThrow(/without asking/);
    writeSettings(program, { kind: "coordinator" }, { approvals: "default" });
    writeSettings(program, { kind: "thread", task: "cart" }, { follow: true, noLooser: true });
    expect(looser({ agent: "claude" }, { agent: "claude", approvals: "auto" })).toBe(true);
    expect(looser({ agent: "claude" }, { agent: "claude", approvals: "something-new" })).toBe(true);
  });
});

describe("the proof of a yes", () => {
  const card = { card: "perm-1", ...asked };
  const mine = (file: string) => fs.existsSync(file);

  it("is for one request and one answer, as they were shown", () => {
    const hash = requestHash(program, card, "Yes");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    // The record's own copy of it gives the same.
    expect(requestHash(program, JSON.parse(JSON.stringify({ id: "c-1", kind: "card", at: "now", ...card })), "Yes")).toBe(hash);
    for (const other of [{ ...card, card: "perm-2" }, { ...card, tool: { ...card.tool, rawInput: { command: "npm publish --force" } } }, { ...card, text: "May it?" }]) expect(requestHash(program, other, "Yes")).not.toBe(hash);
    expect(requestHash(program, card, "Yes, always")).not.toBe(hash);
  });

  it("is a fresh file that root alone could have written", () => {
    const hash = requestHash(program, card, "Yes");
    const file = path.join(root, hash);
    expect(proven(hash, { folder: root, alone: mine })).toBe(false);
    fs.writeFileSync(file, "");
    expect(proven(hash, { folder: root, alone: mine })).toBe(true);
    expect(proven(hash, { folder: root, alone: mine, now: Date.now() + 6 * 60_000 })).toBe(false);
    expect(proven("../x", { folder: root, alone: mine })).toBe(false);
    // A folder anyone may write in is on the way to it (/tmp), whoever owns the file.
    expect(proven(hash, { folder: root })).toBe(false);
  });

  it("needs a computer that asks for a password", () => {
    const can = { platform: "darwin" as const, uid: 501, sudo: "/usr/bin/sudo", unasked: () => false };
    expect(cannotProve(can)).toBeUndefined();
    expect(cannotProve({ ...can, unasked: () => true })).toMatch(/no password here/);
    expect(cannotProve({ ...can, uid: 0 })).toMatch(/root/);
    expect(cannotProve({ ...can, platform: "win32" })).toMatch(/Windows/);
  });
});

describe("what waits at a terminal", () => {
  it("is every request of the coordinator and the threads, whole, with no rule that lasts", () => {
    appendEntry(recordDir(program), { kind: "card", card: "perm-1", ...asked });
    appendEntry(recordDir(program, "cart"), { kind: "card", card: "perm-2", ...asked, tool: { title: "x", kind: "execute", rawInput: { command: "echo \u001b[2Khidden", cwd: "/etc" } } });
    appendEntry(recordDir(program, "cart"), { kind: "card", card: "perm-3", ...asked });
    appendEntry(recordDir(program, "cart"), { kind: "answer", card: "perm-3" });
    const waits = waitingApprovals(program);
    expect(waits.map(({ title, card }) => [title, card.card])).toEqual([["Coordinator", "perm-1"], ["Cart", "perm-2"]]);
    expect(waits[1].detail).toBe('echo \\u{1b}[2Khidden\n{\n  "cwd": "/etc"\n}');
    expect(offered(waits[0])).toEqual(["Yes", "No"]);
    expect(answer(program, waits[0], "Yes")).toBe(true);
    expect(answer(program, waits[0], "Yes")).toBe(false);
  });

  it("says when not all of it was kept, and keeps a long command", () => {
    expect(recordedToolCall({ rawInput: { command: "x".repeat(15_000) } })).toEqual({ rawInput: { command: "x".repeat(15_000) } });
    expect(recordedToolCall({ rawInput: { command: ["sh", "-c", "x".repeat(15_000)] } }).cut).toBeUndefined();
    expect(recordedToolCall({ rawInput: { command: "x".repeat(25_000) } }).cut).toBe(true);
    expect(recordedToolCall({ rawInput: { content: "x".repeat(2_001) } }).cut).toBe(true);
    expect(recordedToolCall({ rawInput: { edits: Array.from({ length: 51 }, () => 1) } }).cut).toBe(true);
  });
});

describe("a view of an agent whose project is kept elsewhere", () => {
  // Asks at once, and says what it was answered and set to.
  const AGENT = `
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (message.method === "session/new") { send({ id: message.id, result: { sessionId: "s1", configOptions: [{ id: "model", category: "model" }, { id: "mode", category: "mode" }] } });
    send({ id: "perm-1", method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "t" }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } }); }
  else if (message.id === "perm-1") send({ method: "said", params: { said: message.result.outcome.optionId } });
  else send({ id: message.id, result: { took: message.method } });
});`;

  it("gives its no, no yes, and no level", async () => {
    const session = new HostedSession(spawn(process.execPath, ["-e", AGENT], { stdio: ["pipe", "pipe", "pipe"] }), { onlyRefuses: () => true });
    const got: Array<Record<string, any>> = [];
    const view = session.attach((line) => got.push(JSON.parse(line)));
    const next = async (match: (message: Record<string, any>) => boolean) => { for (let tries = 0; tries < 300; tries += 1) { const found = got.find(match); if (found) return found; await new Promise((resolve) => setTimeout(resolve, 10)); } throw new Error(JSON.stringify(got)); };
    try {
      await session.start("/tmp");
      const ask = await next((message) => message.method === "session/request_permission");
      expect(ask.params.options.map((option: { optionId: string }) => option.optionId)).toEqual(["no"]);
      view.fromView(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: "yes" } } }));
      expect(session.pendingAsks()).toHaveLength(1);
      view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/set_mode", params: { sessionId: "s1", modeId: "bypassPermissions" } }));
      view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/set_config_option", params: { sessionId: "s1", configId: "mode", value: "bypassPermissions" } }));
      view.fromView(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { sessionId: "s1", configId: "model", value: "opus" } }));
      expect([await next((message) => message.id === 1), await next((message) => message.id === 2)].every((message) => message.error)).toBe(true);
      expect((await next((message) => message.id === 3)).result).toEqual({ took: "session/set_config_option" });
      view.fromView(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: "no" } } }));
      expect((await next((message) => message.method === "said")).params.said).toBe("no");
    } finally { await session.stop(); }
  });
});
