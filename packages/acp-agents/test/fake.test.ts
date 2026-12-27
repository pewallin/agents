// What an app is promised, on the pretend agent.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { AgentHost, type AgentEvent, KINDS, type Message, prepare, Problem, type Session } from "../src/index.ts";
import { fakeAgent } from "../testing/index.ts";

const folder = mkdtempSync(join(tmpdir(), "acp-agents-"));
const wire: Message[] = [];
const newHost = () => new AgentHost({ app: "app", stateDir: folder, kinds: { fake: fakeAgent({ sessions: join(folder, "sessions") }) }, onWire: (_agent, _direction, message) => wire.push(message) });
let host: AgentHost;
const open = (more: object = {}) => host.open({ agent: "fake", cwd: folder, setup: {}, ...more });
async function said(session: Session, prompt: string): Promise<string> {
  let text = "";
  await session.ask(prompt, (event) => { if (event.type === "text") text += event.text; });
  return text;
}
const problem = (kind: string) => (error: unknown) => error instanceof Problem && error.kind === kind;

before(() => { host = newHost(); });
after(async () => { await host.close(); rmSync(folder, { recursive: true }); });

test("text comes word by word, with the raw message and its _meta", async () => {
  const events: AgentEvent[] = [];
  const end = await (await open()).ask("say one two three", (event) => events.push(event));
  assert.deepEqual(events.map((event) => event.type === "text" && event.text), ["one ", "two ", "three"]);
  assert.equal(events[0]!.raw.params.update._meta.fake, true);
  assert.equal(end.reason, "done");
  assert.ok(wire.some((message) => message.method === "session/prompt"));
});

test("two sessions answer at once, each its own", async () => {
  const [a, b] = await Promise.all([open(), open()]);
  assert.deepEqual(await Promise.all([said(a, "say to a"), said(b, "say to b")]), ["to a", "to b"]);
});

test("an answer is cancelled, or steered while it runs", async () => {
  const session = await open();
  const stopped = session.ask("wait", () => session.cancel());
  assert.equal((await stopped).reason, "cancelled");
  assert.equal(await session.steer("too late"), false);
  let text = "";
  let steered: Promise<boolean> | undefined;
  await session.ask("wait", (event) => {
    if (event.type === "tool") steered = session.steer("go left");
    if (event.type === "text") text += event.text;
  });
  assert.equal(await steered, true);
  assert.equal(text, "go left");
});

test("a question for permission is the app's to answer, and refused where it does not", async () => {
  assert.equal(await said(await open(), "ask"), "cancelled");
  assert.equal(await said(await open({ onPermission: async (params: any) => params.options[0].optionId }), "ask"), "yes");
  assert.equal(await said(await open({ setup: { lock: { web: false } }, onPermission: async () => "yes" }), "ask"), "cancelled");
});

test("problems have the same kinds for every agent", async () => {
  const session = await open();
  await assert.rejects(session.ask("sign-out"), problem("signed-out"));
  await assert.rejects(session.ask("used-up"), problem("used-up"));
  await assert.rejects(open({ resume: "nothing" }), problem("gone"));
});

test("a model the agent does not offer is told, not silently another", async () => {
  assert.deepEqual((await open({ setup: { model: "large" } })).unmet, []);
  assert.deepEqual((await open({ setup: { model: "huge" } })).unmet, [{ what: "model", why: "huge is not offered; it is small" }]);
});

test("a session goes on after the app and the agent have been restarted", async () => {
  const { id } = await (async () => { const session = await open(); await session.ask("say hello"); return session; })();
  await host.close();
  host = newHost();
  assert.equal(await said(await open({ resume: id }), "recall"), "say hello");
});

test("when the agent dies, the answer fails and the next session gets a new one", async () => {
  await assert.rejects((await open()).ask("crash"), problem("stopped"));
  assert.equal(await said(await open(), "say again"), "again");
});

test("check says plainly what is wrong", async () => {
  const state = async (kind: object) => (await new AgentHost({ app: "app", stateDir: folder, kinds: { fake: { ...fakeAgent(), ...kind } } }).check("fake")).state;
  assert.equal(await state({}), "ready");
  assert.equal(await state({ program: "no-such-agent" }), "missing");
  assert.equal(await state({ minimumVersion: "999.0.0" }), "too-old");
  assert.equal(await state({ signedIn: async () => false }), "signed-out");
});

test("an agent that is not here, or cannot be held to the lock, is told before it starts", async () => {
  const started: Message[] = [];
  const fake = fakeAgent();
  const openWith = (kind: object) => new AgentHost({ app: "app", stateDir: folder, kinds: { fake: { ...fake, ...kind } }, onWire: (_agent, _direction, message) => started.push(message) })
    .open({ agent: "fake", cwd: folder, setup: { lock: { web: false } } });
  await assert.rejects(openWith({ program: "no-such-agent" }), problem("missing"));
  await assert.rejects(openWith({ recipe: (...args: Parameters<typeof fake.recipe>) => ({ ...fake.recipe(...args), refused: "It always has a shell." }) }), problem("broke-lock"));
  assert.deepEqual(started, []);
});

test("a locked session that shows a tool it may not have is stopped", async () => {
  const fake = fakeAgent();
  const watched = {
    ...fake,
    recipe: (...args: Parameters<typeof fake.recipe>) => ({ ...fake.recipe(...args), allowed: { tools: ["WebSearch"], toolPrefixes: ["mcp__mine__"] } }),
    toolsSaid: (message: Message) => message.params?.update?.sessionUpdate === "tool_call" ? ["WebSearch", "mcp__mine__lookup", "Bash"] : undefined,
  };
  const locked = new AgentHost({ app: "app", stateDir: folder, kinds: { fake: watched } });
  const session = await locked.open({ agent: "fake", cwd: folder, setup: { lock: { web: true } } });
  await assert.rejects(session.ask("wait"), (error) => problem("broke-lock")(error) && /: Bash\.$/.test((error as Error).message));
  await locked.close();
});

test("sessions with different skills do not disturb each other", () => {
  const from = join(folder, "my-skills");
  for (const name of ["one", "two"]) { mkdirSync(join(from, name), { recursive: true }); writeFileSync(join(from, name, "SKILL.md"), "x"); }
  for (const kind of [KINDS.claude!, KINDS.codex!]) {
    const place = { app: "app", stateDir: join(folder, kind.id), cwd: folder, home: folder, program: kind.program, adapter: ["adapter"], env: {} };
    const laidOut = ["one", "two"].map((name) => {
      const need = kind.recipe({ skills: { folder: from, names: [name] } }, place).needs.find((each) => each.kind === "skills")!;
      prepare([need]);
      return need.path;
    });
    assert.deepEqual(laidOut.map((path) => readdirSync(join(path, "skills"))), [["one"], ["two"]]);
  }
});
