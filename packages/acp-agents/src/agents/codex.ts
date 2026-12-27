// Codex through @agentclientprotocol/codex-acp. Tools, skills and instructions are said per session;
// the lock is not: Codex takes it as configuration when the process starts (CODEX_CONFIG), so a
// locked and an unlocked session never share a process.
import { join } from "node:path";
import { skillsNeed } from "../prepare.ts";
import type { AgentKind, JsonObject, Need, Unmet } from "../types.ts";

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

export const codex: AgentKind = {
  id: "codex",
  name: "Codex",
  program: "codex",
  minimumVersion: "0.166.0",
  adapterPackage: "@agentclientprotocol/codex-acp",

  async signedIn(run, env) {
    const { code } = await run(["login", "status"], env);
    return code === 0 ? true : code === 1 ? false : undefined;
  },

  signIn: ({ program }) => ({
    command: [program, "login"],
    env: {},
    service: "Codex keeps its sign-in in ~/.codex/auth.json, which a service of the same user can read. `codex login --device-auth` signs in without a browser on this computer. If the owner keeps it in the keychain, sign the app's own Codex folder in instead, with CODEX_HOME set to it.",
  }),

  recipe(setup, place) {
    const unmet: Unmet[] = [];
    const needs: Need[] = [];
    const servers = setup.tools ?? [];
    const skills = setup.skills && skillsNeed(setup.skills, place);
    const env: Record<string, string> = { CODEX_PATH: place.program };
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
      env.CODEX_CONFIG = JSON.stringify({
        features: LOCKED_FEATURES,
        web_search: setup.lock.web ? "live" : "disabled",
        sandbox_mode: "read-only",
        approval_policy: "never",
        project_doc_max_bytes: 0,
        skills: { bundled: { enabled: false } },
        cli_auth_credentials_store: "file",
        // The app's own tools run without asking: it put them there.
        ...(servers.length && { mcp_servers: Object.fromEntries(servers.map(({ name }) => [name, { default_tools_approval_mode: "approve" }])) }),
      });
    }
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
      ...(setup.lock && {
        allowed: {
          tools: [...LOCKED_TOOLS, ...(setup.lock.web ? ["web_search", "web__run"] : [])],
          toolPrefixes: [...servers.map(({ name }) => `mcp__${name}__`), "skills__"],
        },
      }),
    };
  },
};
