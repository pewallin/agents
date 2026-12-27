// Claude Code through @agentclientprotocol/claude-agent-acp. Everything is said per session, so one
// process serves sessions with different setups.
import { skillsNeed } from "../prepare.ts";
import { problemOf } from "../peer.ts";
import type { AgentKind, Json, JsonObject, Message, Unmet } from "../types.ts";

/** What the adapter passes on as Claude Code said it: its tools, that it waits to try again, and how an answer ended. */
const SAID: Json = [{ type: "system", subtype: "init" }, { type: "system", subtype: "api_retry" }, { type: "result" }];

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
    const { seconds, tokens } = setup.toolLimits ?? {};
    const env: JsonObject = { ...(tokens && { MAX_MCP_OUTPUT_TOKENS: String(tokens) }) };
    // A resumed session gets the instructions of now: by itself Claude Code keeps those it began with.
    const extraArgs: JsonObject = { "system-prompt-snapshot": "off" };
    const options: JsonObject = {
      env,
      extraArgs,
      // Here and not in ACP's own `mcpServers`, which has no room for the last two. `alwaysLoad` has the
      // tools there from the first answer.
      mcpServers: Object.fromEntries(servers.map(({ name, url, headers }) =>
        [name, { type: "http", url, headers: headers ?? {}, alwaysLoad: true, ...(seconds && { timeout: seconds * 1_000 }) }])),
    };
    if (skills) options.plugins = [{ type: "local", path: skills.path }];
    if (setup.lock) {
      // Only what is listed exists in the session, whatever the owner has set up.
      options.settingSources = [];
      options.tools = [...(setup.skills ? ["Skill"] : []), ...(setup.lock.web ? ["WebSearch"] : [])];
      options.allowedTools = [...servers.map(({ name }) => `mcp__${name}`), ...options.tools];
      extraArgs["strict-mcp-config"] = null;
      env.ENABLE_TOOL_SEARCH = "false"; // It is a tool of its own, for finding others.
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
        mcpServers: [],
        ...(setup.instructions && { systemPrompt: { mode: setup.instructions.replace ? "override" : "append", content: [{ type: "text", text: setup.instructions.text }] } }),
        configOptions: [
          ...(setup.model ? [{ configId: "model", value: setup.model }] : []),
          ...(setup.effort ? [{ configId: "effort", value: setup.effort }] : []),
        ],
        _meta: { claudeCode: { emitRawSDKMessages: SAID, options } },
      },
      processKey: "claude",
      webAddresses: true,
      ...(setup.lock && { allowed: { tools: options.tools as string[], toolPrefixes: servers.map(({ name }) => `mcp__${name}__`) } }),
    };
  },

  // Claude Code lists the session's tools before the model gets the first message.
  toolsSaid(message) {
    const said = sdkMessage(message);
    return said?.type === "system" && said.subtype === "init" && Array.isArray(said.tools) ? said.tools : undefined;
  },

  // The adapter makes an error of these itself. This holds if one that does not is used.
  failure(message) {
    const said = sdkMessage(message);
    if (said?.type !== "result" || !said.is_error) return undefined;
    // Work that ran to its end, with something refused on the way.
    if (said.subtype === "success" && said.terminal_reason === "completed") return undefined;
    return problemOf({ code: -32603, message: said.result || said.errors?.join(", ") || said.subtype, data: said });
  },
};

const sdkMessage = (message: Message): any => message.method === "_claude/sdkMessage" ? message.params?.message : undefined;
