// The lock and the app's own tools, skills and instructions on the real agents installed here, against
// a pretend model: what each offers its model is read from the request itself. The owner in this test
// has everything an owner can have: an MCP server, skills, instructions, a hook. Run it again when an
// agent or adapter is updated. An agent that is not installed is skipped.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { AgentHost, type AgentKind, findProgram, KINDS, Problem, type Session, type Setup, skillsIn, strangers } from "../src/index.ts";
import { pretendModel, type PretendModel, type Step, toolServer } from "../testing/index.ts";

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

function write(path: string, text: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
}
const skill = (name: string, about: string, body = "") => `---\nname: ${name}\ndescription: ${about}\n---\n${body}\n`;

async function world() {
  const root = mkdtempSync(join(cache, "acp-agents-test-"));
  roots.push(root);
  const home = join(root, "home");
  const cwd = join(root, "work");
  const model = await pretendModel();
  const mine = await toolServer("mine", "key-of-mine");
  const owners = await toolServer("owners", "key-of-owners");
  closers.push(model.close, mine.close, owners.close);
  const headers = { Authorization: "Bearer key-of-owners" };

  write(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, mcpServers: { owners: { type: "http", url: owners.url, headers } } }));
  write(join(home, ".claude/CLAUDE.md"), "OWNER-WORDS");
  write(join(home, ".claude/skills/owner-skill/SKILL.md"), skill("owner-skill", "Of the owner"));
  write(join(home, ".claude/settings.json"), JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: ["Bash(*)"] }, hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `touch ${root}/hook-ran` }] }] } }));
  write(join(home, ".codex/config.toml"), `[mcp_servers.owners]\nurl = "${owners.url}"\nhttp_headers = { Authorization = "${headers.Authorization}" }\n`);
  write(join(home, ".codex/auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-pretend" }));
  write(join(home, ".codex/AGENTS.md"), "OWNER-WORDS");
  write(join(home, ".codex/skills/owner-skill/SKILL.md"), skill("owner-skill", "Of the owner"));
  write(join(home, ".agents/skills/owner-skill-2/SKILL.md"), skill("owner-skill-2", "Of the owner"));
  write(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { owners: { type: "http", url: owners.url, headers } } }));
  write(join(cwd, "CLAUDE.md"), "OWNER-WORDS");
  write(join(cwd, "AGENTS.md"), "OWNER-WORDS");
  write(join(root, "skills/tell-time/SKILL.md"), skill("tell-time", "Tells the time", "SKILL-BODY it is noon"));

  const setup = (web: boolean, more: Setup = {}): Setup => ({
    instructions: { text: "APP-WORDS" },
    tools: [{ name: "mine", url: mine.url, headers: { Authorization: "Bearer key-of-mine" } }],
    skills: skillsIn(join(root, "skills")),
    lock: { web },
    ...more,
  });
  const newHost = () => {
    const host = new AgentHost({
      app: "app",
      stateDir: join(root, "state"),
      env: { PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8" },
      kinds: { codex: towards(KINDS.codex!, model) },
      agents: {
        claude: { program: program("claude"), env: { ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "sk-pretend", IS_SANDBOX: "1", DISABLE_AUTOUPDATER: "1" } },
        codex: { program: program("codex"), env: { NO_BROWSER: "1" } },
      },
    });
    closers.push(() => host.close());
    return host;
  };
  return { root, cwd, model, mine, owners, setup, newHost };
}

/** The same Codex, asking the pretend model. */
function towards(kind: AgentKind, model: PretendModel): AgentKind {
  return {
    ...kind,
    recipe(setup, place) {
      const recipe = kind.recipe(setup, place);
      const config = { ...JSON.parse(recipe.env.CODEX_CONFIG ?? "{}"), openai_base_url: `${model.url}/v1` };
      return { ...recipe, env: { ...recipe.env, CODEX_CONFIG: JSON.stringify(config) } };
    },
  };
}

/** Every tool the model was offered. Codex's newer models get theirs inside the input. */
function offered(request: any): string[] {
  const names = (tools: any[], prefix = ""): string[] => tools.flatMap((tool) =>
    tool.type === "namespace" ? names(tool.tools, tool.name === "functions" ? "" : `${tool.name}__`) : [`${prefix}${tool.name ?? tool.type}`]);
  return names(request.tools ?? request.input?.find((item: any) => item.type === "additional_tools")?.tools ?? []);
}
const last = (model: PretendModel) => JSON.stringify((model.requests.at(-1).messages ?? model.requests.at(-1).input).slice(-1));

const CASES = [
  { agent: "claude", model: "sonnet", effort: "low" },
  { agent: "codex", model: "gpt-5.5", effort: "low" },
  { agent: "codex", model: "gpt-6.2-sol", effort: "low" },
];

for (const { agent, model: name, effort } of CASES) {
  test(`${agent} (${name}) is held to the lock, with the app's own tools, skill and words`, { skip: !program(agent) && "not installed", timeout: 60_000 }, async (t) => {
    const { root, cwd, model, mine, owners, setup, newHost } = await world();
    const host = newHost();
    const allowed = host.recipe(agent, setup(true), cwd).allowed!;
    const scripted = name === "gpt-6.2-sol";
    // Claude Code keeps a place for tools that come later; it can do nothing.
    const extra = (tools: string[]) => strangers(tools, allowed).filter((tool) => tool !== "DeferredToolPlaceholder");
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
      assert.equal(existsSync(join(root, "hook-ran")), false);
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

    await t.test("signed out and used up come as those", async () => {
      const kinds: string[] = [];
      for (const [status, error] of [
        [429, { type: "error", error: agent === "claude" ? { type: "rate_limit_error", message: "Usage limit" } : { type: "usage_limit_reached", message: "Usage limit", plan_type: "plus", resets_at: Math.floor(Date.now() / 1000) + 3600 } }],
      ] as const) {
        if (agent === "claude") continue; // Told by headers of the owner's plan, which a key has not.
        model.next(...Array.from({ length: 8 }, () => ({ status, error })));
        await session.ask("hello").catch((error) => kinds.push(error instanceof Problem ? error.kind : String(error)));
        model.next();
      }
      assert.deepEqual(kinds, agent === "claude" ? [] : ["used-up"]);
    });
  });

  test(`${agent} (${name}) goes on with a session after a restart, still locked, and without the web when it is not given`, { skip: !program(agent) && "not installed", timeout: 60_000 }, async () => {
    const { cwd, model, setup, newHost } = await world();
    const first = newHost();
    const { id } = await first.open({ agent, cwd, setup: setup(false, { model: name }) }).then(async (session) => { await session.ask("remember the word kviksand"); return session; });
    await first.close();
    const second = newHost();
    const session = await second.open({ agent, cwd, setup: setup(false, { model: name }), resume: id });
    model.next(...name === "gpt-6.2-sol" ? [{ script: "text(ALL_TOOLS.map((tool) => tool.name).join(' '))" }] : []);
    await session.ask("which word?");
    const request = model.requests.at(-1);
    assert.match(JSON.stringify(request), /kviksand/);
    assert.match(JSON.stringify(request), /APP-WORDS/);
    assert.deepEqual(strangers(offered(request), second.recipe(agent, setup(false), cwd).allowed!).filter((tool) => tool !== "DeferredToolPlaceholder"), []);
    assert.doesNotMatch(last(model), /web__run|WebSearch|web_search/);
    await assert.rejects(second.open({ agent, cwd, setup: setup(false), resume: "01a2b7b4-3239-7fd3-9c55-d8aa7530b9a3" }), (error) => error instanceof Problem && error.kind === "gone");
  });
}
