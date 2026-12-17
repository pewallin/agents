import { describe, expect, it } from "vitest";
import { agentMarkID, agentMarkName, latestTurnAgent, severalAgents } from "./agent-marks";

describe("agents' marks", () => {
  it("knows an agent by its id, command or name, as the app's catalog does", () => {
    expect(agentMarkID("claude")).toBe("claude");
    expect(agentMarkID("kiro-cli")).toBe("kiro");
    expect(agentMarkID("Codex")).toBe("codex");
    expect(agentMarkID("OpenCode")).toBe("opencode");
    expect(agentMarkID("gemini")).toBeUndefined();
    expect(agentMarkID(undefined)).toBeUndefined();
    expect(agentMarkName("kiro-cli")).toBe("Kiro");
    expect(agentMarkName("gemini")).toBe("Gemini");
  });

  it("finds the agent of a record's latest turn: the last turn begun, else the newest run", () => {
    const runs = [{ id: "r2", agent: "codex" }, { id: "r1", agent: "claude" }];
    expect(latestTurnAgent([], [])).toBeUndefined();
    expect(latestTurnAgent([{ kind: "message" }], runs)).toEqual({ agent: "codex", run: "r2" });
    expect(latestTurnAgent([{ kind: "turn", run: "r2" }, { kind: "turn", run: "r1" }, { kind: "post" }], runs)).toEqual({ agent: "claude", run: "r1" });
  });

  it("says which agent a Show Agent opens only where more than one kind worked", () => {
    expect(severalAgents([{ agent: "claude" }, { agent: "claude" }])).toBe(false);
    expect(severalAgents([{ agent: "kiro" }, { agent: "kiro-cli" }])).toBe(false);
    expect(severalAgents([{ agent: "claude" }, { agent: "codex" }])).toBe(true);
  });
});
