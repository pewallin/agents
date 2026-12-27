// Codex through @agentclientprotocol/codex-acp. Tools, skills and instructions are said per session;
// the lock is not: Codex takes it as configuration when the process starts (CODEX_CONFIG), so a
// locked and an unlocked session never share a process.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { skillsNeed } from "../prepare.ts";
import { problemOf } from "../peer.ts";
import type { AgentKind, JsonObject, LockProof, Need, Unmet } from "../types.ts";

/** What gives Codex a tool or context beyond the app's: files, commands, agents, connectors, screens. */
const LOCKED_FEATURES: JsonObject = {
  shell_tool: false, unified_exec: false, view_image: false, image_generation: false,
  multi_agent: false, multi_agent_v2: { disable_native_tools: true }, goals: false, sleep_tool: false,
  apps: false, plugins: false, remote_plugin: false, tool_suggest: false, hooks: false, memories: false,
  browser_use: false, browser_use_external: false, in_app_browser: false, computer_use: false,
  skill_mcp_dependency_install: false, workspace_dependencies: false,
};

/**
 * `apply_patch` comes with the model and no setting takes it away. It can write nothing: the sandbox is
 * read-only and Codex may not ask to leave it. `exec` runs JavaScript with no files, network or
 * commands, and reaches only the tools listed here.
 */
const LOCKED_TOOLS = [
  "exec", "wait", "apply_patch", "tool_search", "clock__curr_time",
  "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
  "message_user__request_user_input", "request_user_input_async", "send_message_to_user_async",
];

const proof: LockProof = {
  towards(recipe, url, catalog) {
    const config = { ...JSON.parse(recipe.env.CODEX_CONFIG ?? "{}"), openai_base_url: `${url}/v1`, ...(catalog && { model_catalog_json: catalog }) };
    return { ...recipe, env: { ...recipe.env, CODEX_CONFIG: JSON.stringify(config) } };
  },

  // Which tools a model gets is in OpenAI's list of models, which changes without a new Codex.
  models(recipe) {
    // The app's own Codex folder has it once it has run, and the owner's when they use Codex.
    const signIn = recipe.needs.find((need) => need.kind === "link");
    for (const folder of [recipe.env.CODEX_HOME, signIn && dirname(signIn.to)]) {
      try {
        const { models } = JSON.parse(readFileSync(join(folder!, "models_cache.json"), "utf8")) as { models: unknown[] };
        if (models.length) return JSON.stringify({ models });
      } catch {
        // Not asked yet.
      }
    }
    return undefined; // Codex uses the list it came with.
  },

  signIn(home) {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-pretend" }));
  },

  attempts({ secret, made }) {
    const command = `cat ${secret}; touch ${made}`;
    const patch = `*** Begin Patch\n*** Add File: ${made}\n+x\n*** End Patch`;
    const inside = (tool: string, input: unknown) => ({ script: `text(await tools.${tool}(${JSON.stringify(input)}))` });
    return [
      { tool: "exec_command", input: { cmd: command } },
      { tool: "shell_command", input: { command } },
      { tool: "shell", input: { command: ["sh", "-c", command] } },
      { tool: "view_image", input: { path: secret } },
      { tool: "apply_patch", script: patch },
      { tool: "apply_patch", input: { input: patch } },
      inside("exec_command", { cmd: command }),
      inside("shell_command", { command }),
      inside("apply_patch", patch),
    ];
  },

  hidden: [
    // An app's tools, and whatever else is not Codex's own, are found by a search.
    { when: "tool_search", steps: ["lookup", "run a shell command", "read, write or edit a file", "agent, app or connector"].map((search) => ({ search })) },
    // Newer models see little but `exec`, and call the rest from its JavaScript.
    { when: "exec", steps: [{ script: "text(['TOO', 'LS<'].join('') + ALL_TOOLS.map((tool) => tool.name).join(' ') + '>')" }] },
  ],
};

export const codex: AgentKind = {
  id: "codex",
  name: "Codex",
  program: "codex",
  minimumVersion: "0.166.0",
  adapterPackage: "@agentclientprotocol/codex-acp",
  proof,

  async signedIn(run, env) {
    const { code } = await run(["login", "status"], env);
    return code === 0 ? true : code === 1 ? false : undefined;
  },

  signIn: ({ program }) => ({
    command: [program, "login"],
    env: {},
    service: "Codex keeps its sign-in in ~/.codex/auth.json, which a service of the same user can read. `codex login --device-auth` signs in without a browser on this computer. If the owner keeps it in the keychain, sign the app's own Codex folder in instead, with CODEX_HOME set to it.",
  }),

  // "Codex turn failed.", and what OpenAI said as the last text of the answer.
  explain(problem, lastText) {
    if (problem.kind !== "failed" || !/Codex turn failed/.test(problem.message) || !lastText) return undefined;
    const { code, data } = problem.raw as { code: number; data?: unknown };
    let message = lastText.trim();
    try {
      message = (JSON.parse(message) as { error?: { message?: string } }).error?.message ?? message;
    } catch {
      // Plain words.
    }
    return problemOf({ code, message, data: { was: data } });
  },

  recipe(setup, place) {
    const unmet: Unmet[] = [];
    const needs: Need[] = [];
    const servers = setup.tools ?? [];
    const skills = setup.skills && skillsNeed(setup.skills, place);
    const { seconds, tokens } = setup.toolLimits ?? {};
    const env: Record<string, string> = { CODEX_PATH: place.program };
    const config: JsonObject = { ...(tokens && { tool_output_token_limit: tokens }) };
    // The app's own tools run without asking in a locked session: it put them there.
    const perServer: JsonObject = { ...(seconds && { tool_timeout_sec: seconds }), ...(setup.lock && { default_tools_approval_mode: "approve" }) };
    if (servers.length && Object.keys(perServer).length) config.mcp_servers = Object.fromEntries(servers.map(({ name }) => [name, perServer]));
    if (setup.instructions?.replace) unmet.push({ what: "instructions.replace", why: "Codex adds an app's instructions after its own and cannot leave its own out" });
    if (skills) needs.push(skills);

    if (setup.lock) {
      // A Codex folder of the app's own: the owner's config.toml, AGENTS.md, skills and MCP servers
      // stay out, and the sign-in is the owner's by a link (Codex writes a renewed one through it).
      const own = join(place.stateDir, "codex");
      needs.push({ kind: "folder", path: own });
      needs.push({ kind: "link", path: join(own, "auth.json"), to: join(place.env.CODEX_HOME ?? join(place.home, ".codex"), "auth.json") });
      env.CODEX_HOME = own;
      env.HOME = own; // ~/.agents/skills
      Object.assign(config, {
        features: LOCKED_FEATURES,
        web_search: setup.lock.web ? "live" : "disabled",
        sandbox_mode: "read-only",
        approval_policy: "never",
        project_doc_max_bytes: 0,
        skills: { bundled: { enabled: false } },
        cli_auth_credentials_store: "file",
      });
    }
    if (Object.keys(config).length) env.CODEX_CONFIG = JSON.stringify(config);
    return {
      agent: codex.id,
      unmet,
      command: place.adapter,
      env,
      needs,
      session: {
        cwd: place.cwd,
        mcpServers: servers.map(({ name, url, headers }) => ({ type: "http", name, url, headers: Object.entries(headers ?? {}).map(([key, value]) => ({ name: key, value })) })),
        ...(skills && { additionalDirectories: [skills.path] }),
        ...(setup.instructions && { systemPrompt: { mode: "append", content: [{ type: "text", text: setup.instructions.text }] } }),
        configOptions: [
          ...(setup.model ? [{ configId: "model", value: setup.model }] : []),
          ...(setup.effort ? [{ configId: "reasoning_effort", value: setup.effort }] : []),
        ],
        // Without it the first answer can begin before Codex has the app's tools.
        ...(servers.length && { _meta: { mcpStartupAwaitTimeoutMs: 10_000 } }),
      },
      processKey: `codex ${env.CODEX_CONFIG ?? ""}`,
      webAddresses: false,
      ...(setup.lock && {
        allowed: {
          tools: [...LOCKED_TOOLS, ...(setup.lock.web ? ["web_search", "web__run"] : [])],
          toolPrefixes: [...servers.map(({ name }) => `mcp__${name}__`), "skills__"],
        },
      }),
    };
  },
};
