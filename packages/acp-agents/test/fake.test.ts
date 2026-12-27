// What an app is promised, on the pretend agent.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { AgentHost, type AgentEvent, KINDS, type Message, prepare, type Place, Problem, type Session, type Setup } from "../src/index.ts";
import { fakeAgent, toolServer } from "../testing/index.ts";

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

let mine: Awaited<ReturnType<typeof toolServer>>;
before(async () => { host = newHost(); mine = await toolServer("mine", "key"); });
after(async () => { await host.close(); mine.close(); rmSync(folder, { recursive: true }); });

test("text comes word by word, with the raw message and its _meta", async () => {
  const events: AgentEvent[] = [];
  const end = await (await open()).ask("say one two three", (event) => events.push(event));
  const words = events.filter((event) => event.type === "text");
  assert.deepEqual(words.map(({ text }) => text), ["one ", "two ", "three"]);
  assert.equal(words[0]!.raw.params.update._meta.fake, true);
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
    toolsSaid: (message: Message) => message.method === "_fake/tools" ? ["WebSearch", "mcp__mine__lookup", "Bash"] : undefined,
  };
  const locked = new AgentHost({ app: "app", stateDir: folder, kinds: { fake: watched } });
  const session = await locked.open({ agent: "fake", cwd: folder, setup: { tools: [{ name: "mine", url: mine.url, headers: { Authorization: "Bearer key" } }], lock: { web: true } } });
  await assert.rejects(session.ask("wait"), (error) => problem("broke-lock")(error) && /: Bash\.$/.test((error as Error).message));
  await assert.rejects(session.ask("say anything"), problem("broke-lock"), "nothing more is asked of it");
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

test("a locked session that does not say which tools it has is stopped before a word of it is passed on", async () => {
  const said: AgentEvent[] = [];
  const session = await open({ setup: { lock: { web: false } } });
  await assert.rejects(session.ask("silent-tools hello", (event) => said.push(event)), problem("broke-lock"));
  assert.deepEqual(said.filter(({ type }) => type !== "other"), []);
  assert.equal((await (await open()).ask("silent-tools hello")).reason, "done", "one that is not locked need not say");
});

test("an agent that neither says its tools nor can be tried is not run locked", async () => {
  const { toolsSaid: _, ...mute } = fakeAgent();
  const other = new AgentHost({ app: "app", stateDir: folder, kinds: { fake: mute } });
  await assert.rejects(other.open({ agent: "fake", cwd: folder, setup: { lock: { web: false } } }), problem("broke-lock"));
  await (await other.open({ agent: "fake", cwd: folder, setup: {} })).ask("say hello");
  await other.close();
});

test("an answer that failed is a problem, whatever way it is said, with its real cause", async () => {
  const session = await open();
  await assert.rejects(session.ask("fail the disk is full"), (error) => problem("failed")(error) && (error as Error).message === "Internal error: the disk is full");
  await assert.rejects(session.ask("fail Not logged in"), problem("signed-out"));
  await assert.rejects(session.ask("fail-quietly it did not work"), (error) => problem("failed")(error) && (error as Error).message === "it did not work");
  assert.equal(await said(session, "say fine"), "fine");
});

test("a tool of the app's own is called on its server", async () => {
  const session = await open({ setup: { tools: [{ name: "mine", url: mine.url, headers: { Authorization: "Bearer key" } }], lock: { web: false } } });
  const outputs: unknown[] = [];
  let text = "";
  await session.ask('tool mine lookup {"q":"Birka"}', (event) => {
    if (event.type === "tool" && event.output) outputs.push(event.output);
    if (event.type === "text") text += event.text;
  });
  assert.equal(text, "mine found Birka");
  assert.deepEqual(outputs, ["mine found Birka"]);
});

test("an agent that hangs is not waited for", async () => {
  const quick = new AgentHost({ app: "app", stateDir: folder, kinds: { fake: fakeAgent() }, limits: { cancel: 0.2, silence: 0.3 } });
  const openQuick = () => quick.open({ agent: "fake", cwd: folder, setup: {} });
  const one = await openQuick();
  const cancelled = one.ask("stuck");
  one.cancel();
  assert.equal((await cancelled).reason, "cancelled");
  await assert.rejects(one.ask("say hello"), problem("stopped"), "its process is gone");

  await assert.rejects((await openQuick()).ask("stuck"), (error) => problem("stopped")(error) && /said nothing/.test((error as Error).message));

  const [killed, beside] = [await openQuick(), await openQuick()];
  const both = [killed.ask("wait"), beside.ask("wait")].map((answer) => assert.rejects(answer, problem("stopped")));
  killed.kill();
  await Promise.all(both);
  assert.equal(await said(await openQuick(), "say again"), "again");
  await quick.close();

  const deaf = new AgentHost({ app: "app", stateDir: folder, kinds: { fake: { ...fakeAgent(), recipe: (setup, place) => ({ ...fakeAgent().recipe(setup, place), command: ["sleep", "60"] }) } }, limits: { open: 0.2 } });
  await assert.rejects(deaf.open({ agent: "fake", cwd: folder, setup: {} }), (error) => problem("stopped")(error) && /initialize/.test((error as Error).message));
});

test("a sign-in key made later is used without a new host", async () => {
  let key = "old";
  const keys: unknown[] = [];
  const seen = { ...fakeAgent(), recipe: (setup: Setup, place: Place) => { keys.push(place.env.KEY); return fakeAgent().recipe(setup, place); } };
  const late = new AgentHost({ app: "app", stateDir: folder, kinds: { fake: seen }, agents: { fake: { env: () => ({ KEY: key }) } }, limits: { idle: 0.1 } });
  const first = await late.open({ agent: "fake", cwd: folder, setup: {} });
  key = "new";
  const second = await late.open({ agent: "fake", cwd: folder, setup: {} });
  assert.deepEqual(keys, ["old", "new"]);
  first.kill();
  assert.equal(await said(second, "say mine is another process"), "mine is another process");
  await second.close();
  await new Promise((done) => setTimeout(done, 400));
  await assert.rejects(second.ask("say hello"), problem("stopped"), "a process with no session is ended");
});
