import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostedSession } from "../acp-hosted-session.js";
import { vouchSocket } from "../record-host/vouch.js";
import { AlwaysLine, ALWAYS_OPTION, ruleOfOption, type AlwaysPlace } from "./always-line.js";
import { optionName, ruleOf, ruleWords } from "./always-rule.js";
import { allAllowed, allowedRows, allowedText, alwaysAllow, forget, isAllowed, listsChangedAt, ruleHash } from "./always.js";
import { offered, takeBack } from "./give.js";
import type { Waiting } from "./waiting.js";

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "always-"))); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const run = (command: unknown, more = {}) => ({ kind: "execute", title: "x", rawInput: { command, ...more } });

describe("what always covers", () => {
  it("is the exact command, with all that is asked beside it", () => {
    expect(ruleOf(run("npm test", { description: "Runs the tests", timeout: 5 }))).toEqual({ kind: "command", value: "npm test" });
    // Codex's is the same command: one list for every agent.
    expect(ruleOf(run(["npm", "test"]))).toEqual({ kind: "command", value: "npm test" });
    const hash = (call: object) => ruleHash(root, ruleOf(call)!);
    const plain = hash(run("npm test"));
    for (const other of [run("npm test -- cart"), run("npm test "), run("npm test", { cwd: "/etc" }), run("npm test", { url: "https://example.com" }), run("npm test", { dangerouslyDisableSandbox: true })]) expect(hash(other)).not.toBe(plain);
    expect(hash(run("a", { cwd: "/x", url: "y" }))).toBe(hash({ kind: "execute", rawInput: { url: "y", cwd: "/x", command: "a" } }));
    expect(ruleOf(run("x".repeat(20_001)))).toBeUndefined();
  });

  it("is one tool, one website, or one file to read", () => {
    expect(ruleOf({ name: "mcp__tracker__add_note", title: "Add a note", rawInput: { text: "a" } })).toEqual({ kind: "tool", value: "tracker/add_note" });
    expect(ruleOf({ title: "mcp.tracker.add_note", kind: "execute" })).toEqual({ kind: "tool", value: "tracker/add_note" });
    expect(ruleOf({ name: "WebSearch", kind: "fetch", rawInput: { query: "a" } })).toEqual({ kind: "tool", value: "WebSearch" });
    expect(ruleOf({ name: "WebFetch", kind: "fetch", rawInput: { url: "https://example.com/a" } })).toEqual({ kind: "site", value: "example.com" });
    expect(ruleOf({ kind: "read", rawInput: { file_path: "/etc/hosts" }, locations: [{ path: "/etc/hosts" }] })).toEqual({ kind: "file", value: "/etc/hosts" });
  });

  it("is nothing for an edit, a plan, or what names nothing exact", () => {
    for (const call of [{ kind: "edit", rawInput: { file_path: "/a" } }, { kind: "switch_mode", rawInput: { plan: "a" } }, { kind: "read", rawInput: { file_path: "/a/../b" } }, { kind: "read", locations: [{ path: "/a" }, { path: "/b" }] }, { kind: "fetch", rawInput: { url: "file:///etc" } }, { title: "post" }, { kind: "execute" }, {}, undefined]) expect(ruleOf(call)).toBeUndefined();
  });

  it("is said on the option, and whole in the list", () => {
    expect(optionName({ kind: "command", value: "npm test" }, true)).toBe("Yes, and don't ask again for this command in this project");
    expect(optionName({ kind: "tool", value: "tracker/add_note" }, false)).toBe("Yes, and don't ask again for add_note (tracker) in this folder");
    expect(ruleWords({ kind: "command", value: "npm test", with: { cwd: "/etc" } })).toBe('Run npm test with {"cwd":"/etc"}');
  });
});

describe("the list", () => {
  const rule = { kind: "command", value: "npm test" } as const;

  it("counts in one project, and can be taken back", () => {
    const lists = { own: path.join(root, "own"), roots: path.join(root, "roots") };
    const [shop, other] = ["shop", "other"].map((name) => { fs.mkdirSync(path.join(root, name)); return path.join(root, name); });
    expect(isAllowed(shop, rule, false, lists)).toBe(false);
    alwaysAllow(shop, rule, lists);
    expect([isAllowed(shop, rule, false, lists), isAllowed(other, rule, false, lists), isAllowed(shop, { ...rule, value: "npm" }, false, lists)]).toEqual([true, false, false]);
    expect(allAllowed(lists)).toMatchObject([{ rule, scope: shop, roots: false }]);
    // One that says another thing than it allows is not shown as that.
    fs.writeFileSync(path.join(lists.own, "0".repeat(64)), allowedText(shop, rule));
    expect(allAllowed(lists)).toHaveLength(1);
    forget(allAllowed(lists)[0].id, lists);
    expect(isAllowed(shop, rule, false, lists)).toBe(false);
  });

  it("is shown where it holds, in words, without the app's own commands", () => {
    const lists = { own: path.join(root, "own"), roots: path.join(root, "roots") };
    const before = listsChangedAt(lists);
    for (const each of [rule, { kind: "command", value: "ls\u202e", with: { cwd: "/etc" } }, { kind: "tool", value: "tracker/add_note" }, { kind: "tool", value: "WebSearch" }, { kind: "site", value: "example.com" }, { kind: "file", value: "/etc/hosts" }, { kind: "app", value: "pane.zoom" }] as const) alwaysAllow(root, each, lists);
    alwaysAllow(os.tmpdir(), rule, lists);
    expect(listsChangedAt(lists)).not.toBe(before);
    const rows = allowedRows(root, false, lists);
    expect(rows.map(({ title }) => title).sort()).toEqual(["Read /etc/hosts", "WebSearch", "add_note (tracker)", "example.com", expect.stringMatching(/^ls.+/), "npm test"]);
    expect(rows.find(({ title }) => title === "npm test")).toEqual({ id: ruleHash(root, rule), title: "npm test", code: true });
    // What would turn the text round is said, and what was asked beside the command is on its second line.
    expect(rows.find(({ title }) => title.startsWith("ls"))).toMatchObject({ title: expect.not.stringContaining("\u202e"), detail: "cwd: /etc" });
    // Where a yes takes the password, what was allowed without it holds again only once it does not.
    expect(allowedRows(root, true, lists).find(({ title }) => title === "npm test")?.detail).toBe("Off while approving takes the password");
    // The same rule in both lists is one.
    fs.mkdirSync(lists.roots);
    fs.writeFileSync(path.join(lists.roots, ruleHash(root, rule)), allowedText(root, rule));
    expect(allowedRows(root, true, { ...lists, alone: (file) => fs.existsSync(file) }).filter(({ title }) => title === "npm test")).toEqual([{ id: ruleHash(root, rule), title: "npm test", code: true }]);
  });

  it("is taken back from where it holds alone", () => {
    const home = process.env.AGENTS_HOME;
    process.env.AGENTS_HOME = path.join(root, "home");
    try {
      const [shop, other] = ["shop", "other"].map((name) => { fs.mkdirSync(path.join(root, name)); return path.join(root, name); });
      alwaysAllow(shop, rule);
      alwaysAllow(shop, { kind: "app", value: "pane.zoom" });
      expect(allowedRows(shop, false)).toHaveLength(1);
      expect(takeBack(other, ruleHash(shop, rule))).toBeUndefined();
      expect(takeBack(shop, ruleHash(shop, { kind: "app", value: "pane.zoom" }))).toBeUndefined();
      expect(allAllowed()).toHaveLength(2);
      expect(takeBack(shop, ruleHash(shop, rule))).toBeUndefined();
      expect(allAllowed().map((each) => each.rule.kind)).toEqual(["app"]);
    } finally { if (home === undefined) delete process.env.AGENTS_HOME; else process.env.AGENTS_HOME = home; }
  });

  it("holds the app's own commands too, also for an agent on a computer it reaches", () => {
    const lists = { own: path.join(root, "own"), roots: path.join(root, "roots") };
    const close = { kind: "app", value: "pane.close" } as const;
    alwaysAllow("mini:/Users/dev/shop", close, lists);
    expect([isAllowed("mini:/Users/dev/shop", close, false, lists), isAllowed("/Users/dev/shop", close, false, lists)]).toEqual([true, false]);
    expect(allAllowed(lists)).toMatchObject([{ scope: "mini:/Users/dev/shop", rule: close }]);
    expect(ruleWords(close)).toBe("In Agents Next: pane.close");
  });

  it("is added to by the app alone, which vouches that the user said so", async () => {
    const add = (env: NodeJS.ProcessEnv) => new Promise<void>((resolve) => {
      const child = spawn(process.execPath, ["./node_modules/.bin/vite-node", "--script", "src/cli.ts", "allowed", "add", "--app", "pane.close", "--in", root], { env: { ...process.env, AGENTS_HOME: path.join(root, "home"), ...env }, stdio: ["pipe", "ignore", "ignore"] });
      // The end kept open: vite-node ends with its stdin, before the app has answered.
      child.stdin.write("act\n");
      child.on("close", () => resolve());
    });
    const kept = () => allAllowed({ own: path.join(root, "home", "always-allowed"), roots: path.join(root, "none") }).length;
    for (const [by, said, count] of [["computer", "other", 0], ["project", "act", 0], ["computer", "act", 1]] as const) {
      const socket = await vouchSocket(async (act) => act === said, by);
      // The list tells, not the exit code: vite-node hides it when a command is refused.
      await add({ AGENTS_USER_ACT_SOCKET: socket.path });
      expect(kept()).toBe(count);
      socket.close();
    }
  }, 30_000);

  it("counts from root alone where a yes takes the password", () => {
    const lists = { own: path.join(root, "own"), roots: path.join(root, "roots") };
    alwaysAllow(root, rule, lists);
    expect(isAllowed(root, rule, true, lists)).toBe(false);
    fs.mkdirSync(lists.roots);
    fs.writeFileSync(path.join(lists.roots, ruleHash(root, rule)), allowedText(root, rule));
    // Written by the user, as an agent would: not root's.
    if (process.getuid?.() !== 0) expect(isAllowed(root, rule, true, lists)).toBe(false);
    const alone = (file: string) => fs.existsSync(file);
    expect(isAllowed(root, rule, true, { ...lists, alone })).toBe(true);
    expect(allAllowed({ ...lists, alone }).map(({ roots }) => roots).sort()).toEqual([false, true]);
  });
});

describe("between an agent and who answers it", () => {
  const options = [{ optionId: "1", name: "Yes", kind: "allow_once" }, { optionId: "2", name: "For this session", kind: "allow_always" }, { optionId: "3", name: "For npm", kind: "allow_always" }, { optionId: "4", name: "No", kind: "reject_once" }];
  const ask = (toolCall: object, given: object[] = options, id: unknown = 7) => JSON.stringify({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "s", toolCall, options: given } });
  const pick = (optionId: string, id: unknown = 7) => JSON.stringify({ jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId } } });
  const picked = (line: string) => JSON.parse(line).result.outcome.optionId;
  let place: AlwaysPlace;
  let kept: string[];
  let told: string[];
  let between: AlwaysLine;
  beforeEach(() => {
    [place, kept, told] = [{ scope: "/shop", project: true, password: false }, [], []];
    between = new AlwaysLine({ place: () => place, toAgent: (line) => told.push(line), allowed: (_place, rule) => kept.includes(rule.value), remember: (_place, rule) => kept.push(rule.value) });
  });

  it("puts one always of ours for the agent's own, and tells the agent once", () => {
    const shown = JSON.parse(between.agentLine(ask(run("npm test")))!).params.options;
    expect(shown.map((option: { optionId: string }) => option.optionId)).toEqual(["1", ALWAYS_OPTION, "4"]);
    expect(ruleOfOption(shown[1])).toEqual({ kind: "command", value: "npm test" });
    expect(picked(between.clientLine(pick(ALWAYS_OPTION)))).toBe("1");
    expect(kept).toEqual(["npm test"]);
    expect(between.agentLine(ask(run("npm test"), options, 8))).toBeUndefined();
    expect(told.map((line) => [JSON.parse(line).id, picked(line)])).toEqual([[8, "1"]]);
    expect(between.agentLine(ask(run("npm test -- cart"), options, 9))).toBeDefined();
  });

  it("offers none where the agent offers none, and then asks although it is on the list", () => {
    kept.push("npm test");
    const line = ask(run("npm test"), [options[0], options[3]]);
    expect(between.agentLine(line)).toBe(line);
  });

  it("offers none for an edit, and leaves the ways out of a plan as they are", () => {
    expect(JSON.parse(between.agentLine(ask({ kind: "edit", rawInput: { file_path: "/a" } }))!).params.options.map((option: { optionId: string }) => option.optionId)).toEqual(["1", "4"]);
    const plan = ask({ kind: "switch_mode" });
    expect(between.agentLine(plan)).toBe(plan);
    expect(between.clientLine(pick("2"))).toBe(pick("2"));
  });

  it("knows a call asked about by its id alone from what was said of it before", () => {
    const update = (more: object) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { toolCallId: "t", ...more } } });
    between.agentLine(update({ sessionUpdate: "tool_call", title: "mcp.tracker.add_note", kind: "execute" }));
    expect(ruleOfOption(JSON.parse(between.agentLine(ask({ toolCallId: "t", kind: "execute" }))!).params.options[1])).toEqual({ kind: "tool", value: "tracker/add_note" });
    between.agentLine(update({ sessionUpdate: "tool_call_update", status: "completed" }));
    expect(JSON.parse(between.agentLine(ask({ toolCallId: "t", kind: "execute" }))!).params.options).toHaveLength(2);
  });

  it("passes every other line on as it is, and an answer it did not offer as a plain one", () => {
    for (const line of ["not json", '{"id":7,"result":{}}', '{"method":"session/update","params":{"update":{"sessionUpdate":"tool_call"}}}']) expect([between.agentLine(line), between.clientLine(line)]).toEqual([line, line]);
    between.agentLine(ask(run("npm test")));
    expect(between.clientLine(pick("1"))).toBe(pick("1"));
    // Answered: the same id says nothing more.
    expect(between.clientLine(pick(ALWAYS_OPTION))).toBe(pick(ALWAYS_OPTION));
    expect(kept).toEqual([]);
  });

  it("is on the host's own session: its views and its record's card answer the same way", async () => {
    const AGENT = `
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const ask = (id) => send({ id, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: id, kind: "execute", rawInput: { command: "npm test" } }, options: ${JSON.stringify(options)} } });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (message.method === "session/new") { send({ id: message.id, result: { sessionId: "s1" } }); ask("a"); }
  else if (message.id === "a" || message.id === "b") { send({ method: "said", params: { id: message.id, said: message.result.outcome.optionId } }); if (message.id === "a") ask("b"); }
});`;
    const home = process.env.AGENTS_HOME;
    process.env.AGENTS_HOME = path.join(root, "home");
    const asked: string[] = [];
    const session = new HostedSession(spawn(process.execPath, ["-e", AGENT], { stdio: ["pipe", "pipe", "pipe"] }), { always: () => ({ scope: root, project: true, password: false }), onAsk: (id) => asked.push(id) });
    const got: Array<Record<string, any>> = [];
    session.attach((line) => got.push(JSON.parse(line)));
    try {
      await session.start("/tmp");
      for (let tries = 0; tries < 300 && !asked.length; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(session.answerAsk("a", ALWAYS_OPTION)).toBe(true);
      const said = () => got.filter((message) => message.method === "said").map((message) => [message.params.id, message.params.said]);
      for (let tries = 0; tries < 300 && said().length < 2; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(said()).toEqual([["a", "1"], ["b", "1"]]);
      expect(asked).toEqual(["a"]);
      expect(allAllowed({ roots: path.join(root, "none") })).toMatchObject([{ scope: root, rule: { value: "npm test" } }]);
    } finally {
      await session.stop();
      if (home === undefined) delete process.env.AGENTS_HOME; else process.env.AGENTS_HOME = home;
    }
  });
});

it("is offered at a terminal only where it says what it covers", () => {
  const card = { options: ["Yes", "Always", "No"], kinds: ["allow_once", "allow_always", "reject_once"] };
  const waiting = (more = {}) => ({ card: { ...card, ...more }, options: card.options }) as unknown as Waiting;
  expect(offered(waiting())).toEqual(["Yes", "No"]);
  expect(offered(waiting({ rule: { kind: "command", value: "npm test" } }))).toEqual(["Yes", "Always", "No"]);
});
