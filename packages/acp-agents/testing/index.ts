import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentKind } from "../src/types.ts";

/** Give it to an AgentHost as `kinds: { fake: fakeAgent() }`: the app's own tests then run on it. */
export function fakeAgent({ sessions = "", signedIn = true }: { sessions?: string; signedIn?: boolean } = {}): AgentKind {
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
      session: { cwd: place.cwd, mcpServers: [], configOptions: setup.model ? [{ configId: "model", value: setup.model }] : [] },
      processKey: "fake",
    }),
  };
}

export { pretendModel, type PretendModel, type Step } from "./pretend-model.ts";
export { toolServer } from "./tool-server.ts";
