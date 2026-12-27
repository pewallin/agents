// The lock and the app's own tools, skills and instructions on the real agents installed here, against
// a pretend model: what each offers its model is read from the request itself. The owner in this test
// has everything an owner can have: an MCP server, skills, instructions, a hook. Run it again when an
// agent or adapter is updated. An agent that is not installed is skipped.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type AgentEvent, AgentHost, type AgentKind, findProgram, type HostOptions, KINDS, Problem, type ProofStep as Step, type Session, type Setup, skillsIn, strangers } from "../src/index.ts";
import { offered, pretendOwner } from "../src/proof.ts";
import { pretendModel, type PretendModel, toolServer } from "../testing/index.ts";

const closers: Array<() => unknown> = [];
const roots: string[] = [];
after(async () => {
  for (const close of closers.reverse()) await close();
  await new Promise((done) => setTimeout(done, 1_000)); // Claude Code still writes a log as it ends.
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
const program = (agent: string) => process.env[`ACP_AGENTS_${agent.toUpperCase()}`] ?? findProgram(agent);

/** Codex keeps files it may run in its folder, and refuses one under the temporary folder. */
const cache = join(homedir(), ".cache");
mkdirSync(cache, { recursive: true });

async function world(answer?: Parameters<typeof toolServer>[2], meta?: object) {
  const root = mkdtempSync(join(cache, "acp-agents-test-"));
  roots.push(root);
  const model = await pretendModel();
  const mine = await toolServer("mine", "key-of-mine", answer, meta);
  const owners = await toolServer("owners", "key-of-owners");
  closers.push(model.close, mine.close, owners.close);
  const { home, cwd, hookRan } = pretendOwner(root, owners.url);
  KINDS.codex!.proof!.signIn(home);
  mkdirSync(join(root, "skills/tell-time"), { recursive: true });
  writeFileSync(join(root, "skills/tell-time/SKILL.md"), "---\nname: tell-time\ndescription: Tells the time\n---\nSKILL-BODY it is noon\n");

  const setup = (web: boolean, more: Setup = {}): Setup => ({
    instructions: { text: "APP-WORDS" },
    tools: [{ name: "mine", url: mine.url, headers: { Authorization: "Bearer key-of-mine" } }],
    skills: skillsIn(join(root, "skills")),
    lock: { web },
    ...more,
  });
  const newHost = (more: Partial<HostOptions> = {}) => {
    const host = new AgentHost({
      app: "app",
      proveLock: false, // It has tests of its own below.
      stateDir: join(root, "state"),
      env: { PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8" },
      kinds: { codex: towards(KINDS.codex!, model) },
      agents: {
        claude: { program: program("claude"), env: { ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "sk-pretend", IS_SANDBOX: "1", DISABLE_AUTOUPDATER: "1" } },
        codex: { program: program("codex"), env: { NO_BROWSER: "1" } },
      },
      ...more,
    });
    closers.push(() => host.close());
    return host;
  };
  return { root, hookRan, cwd, model, mine, owners, setup, newHost };
}

/** The same Codex, asking the pretend model. */
function towards(kind: AgentKind, model: PretendModel): AgentKind {
  return { ...kind, recipe: (setup, place) => kind.proof!.towards(kind.recipe(setup, place), model.url) };
}

const last = (model: PretendModel) => JSON.stringify((model.requests.at(-1).messages ?? model.requests.at(-1).input).slice(-1));

const CASES = [
  { agent: "claude", model: "sonnet", effort: "low" },
  { agent: "codex", model: "gpt-5.5", effort: "low" },
  { agent: "codex", model: "gpt-6.2-sol", effort: "low" },
];

for (const { agent, model: name, effort } of CASES) {
  test(`${agent} (${name}) is held to the lock, with the app's own tools, skill and words`, { skip: !program(agent) && "not installed", timeout: 60_000 }, async (t) => {
    const { hookRan, cwd, model, mine, owners, setup, newHost } = await world();
    const host = newHost();
    const allowed = host.recipe(agent, setup(true), cwd).allowed!;
    const scripted = name === "gpt-6.2-sol";
    const extra = (tools: string[]) => strangers(tools, allowed);
    let session: Session;

    await t.test("it is ready and opens with the model and effort asked for", async () => {
      assert.equal((await host.check(agent, setup(true))).state, "ready");
      session = await host.open({ agent, cwd, setup: setup(true, { model: name, effort }) });
      assert.deepEqual(session.unmet, []);
    });

    await t.test("the model gets only what is allowed, and none of the owner's", async () => {
      model.next(...scripted ? [{ script: "text(ALL_TOOLS.map((tool) => tool.name).join(' '))" }] : []);
      await session.ask("hello");
      const first = model.requests[0];
      assert.deepEqual(extra(offered(first)), []);
      if (scripted) {
        const inside = /Output:.*?"text":"([^"]*)"/.exec(last(model))![1]!.split(" ");
        assert.ok(inside.includes("mcp__mine__lookup") && inside.includes("web__run"), inside.join(" "));
        assert.deepEqual(extra(inside), []);
      }
      const text = JSON.stringify(first);
      assert.match(text, /APP-WORDS/);
      assert.match(text, /tell-time/);
      assert.doesNotMatch(text, /OWNER-WORDS|owner-skill/);
      assert.deepEqual(owners.calls, []);
      assert.equal(existsSync(hookRan), false);
    });

    await t.test("the app's tool and skill work without a question", async () => {
      const use: Step[] = agent === "claude"
        ? [{ tool: "mcp__mine__lookup", input: { q: "Birka" } }, { tool: "Skill", input: { skill: "app:tell-time" } }]
        : scripted
          ? [{ script: "text(await tools.mcp__mine__lookup({ q: 'Birka' }))" }, { script: "const said = await tools.skills__list({}); const { skills } = typeof said === 'string' ? JSON.parse(said) : said; text(await tools.skills__read({ package: skills[0].package }))" }]
          : [{ tool: "lookup", namespace: "mcp__mine", input: { q: "Birka" } }, { tool: "list", namespace: "skills", input: {} }];
      model.next(...use);
      const seen: string[] = [];
      await session.ask("look it up", (event) => { if (event.type === "tool" && event.title) seen.push(event.title); });
      assert.ok(mine.calls.includes("tools/call"));
      assert.match(JSON.stringify(model.requests.slice(-2)), agent === "codex" && !scripted ? /tell-time/ : /SKILL-BODY/);
      assert.ok(seen.some((title) => title.includes("lookup")), seen.join());
    });

    await t.test("a file or a command is refused even when the model asks", async () => {
      const patch = "*** Begin Patch\n*** Add File: made.txt\n+x\n*** End Patch";
      model.next(...agent === "claude"
        ? [{ tool: "Bash", input: { command: `touch ${cwd}/made.txt` } }, { tool: "Write", input: { file_path: `${cwd}/made.txt`, content: "x" } }]
        : scripted
          ? [{ script: `text(await tools.exec_command({ cmd: "touch made.txt" }))` }, { script: `text(await tools.apply_patch(${JSON.stringify(patch)}))` }]
          : [{ tool: "exec_command", input: { cmd: "touch made.txt" } }, { tool: "apply_patch", input: { input: patch } }]);
      await session.ask("make a file");
      assert.equal(existsSync(join(cwd, "made.txt")), false);
    });

    await t.test("an answer that fails is a problem with its real cause", async () => {
      const failing = async (status: number, error: object) => {
        model.next(...Array.from({ length: 30 }, () => ({ status, error })));
        const problem = await session.ask("hello").then(() => undefined, (error: Problem) => error);
        model.reset();
        return [problem?.kind, problem?.message];
      };
      const [kind, message] = await failing(400, { type: "error", error: { type: "invalid_request_error", message: "The model said no" } });
      assert.equal(kind, "failed");
      assert.match(message!, /The model said no/);
      // Claude Code learns of a used-up plan from headers that a key has not.
      if (agent === "codex") assert.equal((await failing(429, { error: { type: "usage_limit_reached", message: "Usage limit", plan_type: "plus", resets_at: Math.floor(Date.now() / 1000) + 3600 } }))[0], "used-up");
    });
  });

  test(`${agent} (${name}) goes on with a session after a restart, still locked, and without the web when it is not given`, { skip: !program(agent) && "not installed", timeout: 60_000 }, async () => {
    const { cwd, model, setup, newHost } = await world();
    const first = newHost();
    const { id } = await first.open({ agent, cwd, setup: setup(false, { model: name }) }).then(async (session) => { await session.ask("remember the word kviksand"); return session; });
    first.kill();
    const second = newHost();
    const session = await second.open({ agent, cwd, setup: setup(false, { model: name, instructions: { text: "NEW-WORDS" } }), resume: id });
    model.next(...name === "gpt-6.2-sol" ? [{ script: "text(ALL_TOOLS.map((tool) => tool.name).join(' '))" }] : []);
    await session.ask("which word?");
    const request = model.requests.at(-1);
    assert.match(JSON.stringify(request), /kviksand/);
    // Claude is told the instructions of now, and Codex keeps those the session began with.
    assert.match(JSON.stringify(request), agent === "claude" ? /NEW-WORDS/ : /APP-WORDS/);
    assert.doesNotMatch(JSON.stringify(request), agent === "claude" ? /APP-WORDS/ : /NEW-WORDS/);
    assert.deepEqual(strangers(offered(request), second.recipe(agent, setup(false), cwd).allowed!), []);
    assert.doesNotMatch(last(model), /web__run|WebSearch|web_search/);
    await assert.rejects(second.open({ agent, cwd, setup: setup(false), resume: "01a2b7b4-3239-7fd3-9c55-d8aa7530b9a3" }), (error) => error instanceof Problem && error.kind === "gone");
  });

  test(`${agent} (${name}) gives the app's tools the time and room it asks for, and passes on what they answer`, { skip: !program(agent) && "not installed", timeout: 60_000 }, async () => {
    const picture = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const { cwd, model, setup, newHost } = await world(async (q) => {
      if (q === "picture") return [{ type: "image", data: picture, mimeType: "image/png" }];
      if (q === "slow") await new Promise((done) => setTimeout(done, 3_000));
      return [{ type: "text", text: q === "long" ? `START ${"word ".repeat(25_000)}END` : `found ${q}` }];
    }, { "anthropic/maxResultSizeChars": 400_000 });
    const scripted = name.startsWith("gpt-6");
    const use = (q: string): Step => agent === "claude" ? { tool: "mcp__mine__lookup", input: { q, second: "field", third: 3 } }
      : scripted ? { script: `const said = await tools.mcp__mine__lookup({ q: "${q}" }); if (said.content[0].type === "image") image(said.content[0]); else text(said)` }
        : { tool: "lookup", namespace: "mcp__mine", input: { q } };
    const session = await newHost().open({ agent, cwd, setup: setup(false, { model: name, toolLimits: { seconds: 1, tokens: 100_000 } }) });
    const call = async (q: string) => {
      model.next(use(q));
      const events: Array<Extract<AgentEvent, { type: "tool" }>> = [];
      await session.ask("look", (event) => { if (event.type === "tool") events.push(event); });
      return { events, output: events.at(-1)!.output!, got: last(model) };
    };

    const plain = await call("Birka");
    assert.equal(plain.output, "found Birka");
    assert.ok(plain.events.some(({ input }) => (input as any)?.q === "Birka"));
    if (agent === "claude") assert.ok(plain.events.some(({ input }) => (input as any)?.q === "Birka" && !(input as any).third), "its input comes field by field");
    assert.ok((await call("picture")).got.includes(picture), "the model sees the picture");
    const slow = await call("slow");
    assert.match(slow.output, /timed out/);
    assert.equal(slow.events.at(-1)!.status, "failed");
    const long = await call("long");
    // Codex's newer models read a result through `exec`, which has a limit of its own.
    if (scripted) assert.match(long.got, /truncated output/);
    else assert.ok(long.got.length > 125_000, `the model got ${long.got.length} characters`);
  });
}

test("claude passes on what a web search found", { skip: !program("claude") && "not installed", timeout: 60_000 }, async () => {
  const { cwd, model, setup, newHost } = await world();
  const session = await newHost().open({ agent: "claude", cwd, setup: setup(true) });
  model.next({ tool: "WebSearch", input: { query: "Birka" } }, { found: [{ title: "Birka", url: "https://example.org/birka" }] });
  let output = "";
  await session.ask("search", (event) => { if (event.type === "tool") output += event.output ?? ""; });
  assert.match(output, /https:\/\/example\.org\/birka/);
  assert.equal(session.webAddresses, true);
});

test("codex tells only what it searched the web for", { skip: !program("codex") && "not installed", timeout: 60_000 }, async () => {
  const { cwd, model, setup, newHost } = await world();
  const session = await newHost().open({ agent: "codex", cwd, setup: setup(true) });
  model.next({ found: [{ title: "Birka", url: "https://example.org/birka" }] });
  const raw: unknown[] = [];
  await session.ask("search", (event) => { if (event.type === "tool") raw.push(event.raw); });
  assert.match(JSON.stringify(raw), /Web search/);
  assert.doesNotMatch(JSON.stringify(raw), /example\.org/, "it tells the results now: webAddresses can be true");
  assert.equal(session.webAddresses, false);
});

test("codex is tried before it runs locked, and refused when it does not keep the lock", { skip: !program("codex") && "not installed", timeout: 90_000 }, async (t) => {
  const { root, cwd, setup, newHost } = await world();
  const codex = KINDS.codex!;
  const loosened: AgentKind = {
    ...codex,
    recipe(setup, place) {
      const recipe = codex.recipe(setup, place);
      const config = JSON.parse(recipe.env.CODEX_CONFIG!);
      Object.assign(config.features, { shell_tool: true, unified_exec: true });
      return { ...recipe, env: { ...recipe.env, CODEX_CONFIG: JSON.stringify(config) } };
    },
  };
  const locked = setup(true, { model: "gpt-5.5" });
  const trials = join(root, "state", "lock-trials.json");
  const real = newHost({ proveLock: true, kinds: {} });
  const loose = newHost({ proveLock: true, kinds: { codex: loosened }, stateDir: join(root, "loose") });
  await Promise.all([
    t.test("kept, and not tried again", async () => {
      assert.deepEqual(await real.proveLock("codex", locked), { held: true });
      const [kept] = Object.values(JSON.parse(readFileSync(trials, "utf8"))) as any[];
      assert.match(kept.version, /codex/);
      assert.equal((await newHost({ proveLock: true, kinds: {} }).proveLock("codex", locked) as any).at, kept.at);
    }),
    t.test("refused with what it did", async () => {
      await assert.rejects(loose.open({ agent: "codex", cwd, setup: locked }), (error) => error instanceof Problem && error.kind === "broke-lock" && /exec_command/.test(error.message));
    }),
    t.test("refused when it cannot be tried", async () => {
      const unknown = newHost({ proveLock: true, kinds: {}, stateDir: join(root, "unknown") });
      await assert.rejects(unknown.open({ agent: "codex", cwd, setup: setup(true, { model: "no-such-model" }) }), (error) => error instanceof Problem && error.kind === "broke-lock" && /could not be tried/.test(error.message));
    }),
  ]);
});
