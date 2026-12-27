// Claude Code through @agentclientprotocol/claude-agent-acp. Everything is said per session, so one
// process serves sessions with different setups.
import { skillsNeed } from "../prepare.ts";
import type { AgentKind, JsonObject, Unmet } from "../types.ts";

export const claude: AgentKind = {
  id: "claude",
  name: "Claude",
  program: "claude",
  minimumVersion: "2.1.327",
  adapterPackage: "@agentclientprotocol/claude-agent-acp",

  async signedIn(run, env) {
    const { stdout } = await run(["auth", "status", "--json"], env);
    try {
      const said = (JSON.parse(stdout) as { loggedIn?: unknown }).loggedIn;
      return typeof said === "boolean" ? said : undefined;
    } catch {
      return undefined;
    }
  },

  signIn: ({ program }) => ({
    command: [program, "auth", "login"],
    env: {},
    service: "`claude setup-token` makes a key that works without a keychain: give it to the agent as CLAUDE_CODE_OAUTH_TOKEN.",
  }),

  recipe(setup, place) {
    const unmet: Unmet[] = [];
    const servers = setup.tools ?? [];
    const skills = setup.skills && skillsNeed(setup.skills, place);
    const options: JsonObject = {};
    if (skills) options.plugins = [{ type: "local", path: skills.path }];
    if (setup.lock) {
      // Only what is listed exists in the session, whatever the owner has set up.
      options.settingSources = [];
      options.tools = [...(setup.skills ? ["Skill"] : []), ...(setup.lock.web ? ["WebSearch"] : [])];
      options.allowedTools = [...servers.map(({ name }) => `mcp__${name}`), ...options.tools];
      options.extraArgs = { "strict-mcp-config": null };
      // Claude Code brings skills of its own: only those named here can be used.
      options.skills = (setup.skills?.names ?? []).map((name) => `${place.app}:${name}`);
    }
    return {
      agent: claude.id,
      unmet,
      command: place.adapter,
      env: { CLAUDE_CODE_EXECUTABLE: place.program },
      needs: skills ? [skills] : [],
      session: {
        cwd: place.cwd,
        mcpServers: servers.map(({ name, url, headers }) => ({ type: "http", name, url, headers: Object.entries(headers ?? {}).map(([key, value]) => ({ name: key, value })) })),
        ...(setup.instructions && { systemPrompt: { mode: setup.instructions.replace ? "override" : "append", content: [{ type: "text", text: setup.instructions.text }] } }),
        configOptions: [
          ...(setup.model ? [{ configId: "model", value: setup.model }] : []),
          ...(setup.effort ? [{ configId: "effort", value: setup.effort }] : []),
        ],
        _meta: { claudeCode: { emitRawSDKMessages: [{ type: "system", subtype: "init" }], options } },
      },
      processKey: "claude",
      ...(setup.lock && { allowed: { tools: options.tools as string[], toolPrefixes: servers.map(({ name }) => `mcp__${name}__`) } }),
    };
  },

  // Claude Code lists the session's tools before the model gets the first message.
  toolsSaid(message) {
    if (message.method !== "_claude/sdkMessage") return undefined;
    const said = message.params?.message ?? message.params;
    return said?.type === "system" && said.subtype === "init" && Array.isArray(said.tools) ? said.tools : undefined;
  },
};
