import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AgentKind, Problem } from "../src/types.ts";

/** Give it to an AgentHost as `kinds: { fake: fakeAgent() }`: the app's own tests then run on it. */
export function fakeAgent({ sessions = "", signedIn = true, webAddresses = true }: { sessions?: string; signedIn?: boolean; webAddresses?: boolean } = {}): AgentKind {
  const file = join(fileURLToPath(import.meta.url), "..", "fake-agent.ts");
  return {
    id: "fake",
    name: "Fake",
    program: "node",
    minimumVersion: "1.0.0",
    adapterPackage: "",
    signedIn: async () => signedIn,
    signIn: () => ({ command: ["true"], env: {}, service: "Nothing to do." }),
    recipe: (setup, place) => ({
      agent: "fake",
      unmet: [],
      command: [process.execPath, file],
      env: { FAKE_AGENT_SESSIONS: sessions },
      needs: [],
      session: { cwd: place.cwd, mcpServers: (setup.tools ?? []).map(({ name, url, headers }) => ({ type: "http", name, url, headers: Object.entries(headers ?? {}).map(([key, value]) => ({ name: key, value })) })), configOptions: setup.model ? [{ configId: "model", value: setup.model }] : [] },
      processKey: "fake",
      webAddresses,
      ...(setup.lock && { allowed: { tools: setup.lock.web ? ["WebSearch"] : [], toolPrefixes: (setup.tools ?? []).map(({ name }) => `mcp__${name}__`) } }),
    }),
    toolsSaid: (message) => message.method === "_fake/tools" ? message.params.tools : undefined,
    failure: (message) => message.method === "_fake/failed" ? new Problem("failed", message.params.why, message) : undefined,
  };
}

export { pretendModel, type PretendModel } from "../src/pretend/model.ts";
export { toolServer } from "../src/pretend/tool-server.ts";
