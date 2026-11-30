import { describe, expect, it } from "vitest";
import { withApprovals } from "./approvals.js";

describe("the approval level a worker starts with", () => {
  it("is its coordinator's as the user has it now, stricter or looser than the command", () => {
    const claude = (command: string, mode: string) => withApprovals(command, { agent: "claude-acp", mode });
    expect(claude("claude --model opus", "acceptEdits")).toBe("claude --model opus --permission-mode acceptEdits");
    expect(claude("claude --dangerously-skip-permissions", "default")).toBe("claude --permission-mode default");
    expect(claude("claude --permission-mode bypassPermissions --model opus", "default")).toBe("claude --model opus --permission-mode default");
    const kiro = (command: string, allowAll: boolean) => withApprovals(command, { agent: "kiro", allowAll });
    expect(kiro("kiro-cli chat", true)).toBe("kiro-cli chat --trust-all-tools");
    expect(kiro("kiro-cli chat -a --model auto", false)).toBe("kiro-cli chat --model auto");
    expect(kiro("kiro-cli", true)).toBe("kiro-cli chat --trust-all-tools");
    expect(withApprovals("opencode --auto", { agent: "opencode", allowAll: false })).toBe("opencode");
  });

  it("never takes a looser level from the command than a coordinator that plans has", () => {
    for (const mode of ["plan", "something-new"]) {
      expect(withApprovals("claude --dangerously-skip-permissions", { agent: "claude-acp", mode })).toBe("claude --permission-mode default");
    }
  });

  it("leaves a command alone that it says nothing about", () => {
    expect(withApprovals("codex --yolo", { agent: "claude-acp", mode: "default" })).toBe("codex --yolo");
    expect(withApprovals("claude", undefined)).toBe("claude");
    // Kiro's mode is which agent it runs.
    expect(withApprovals("kiro-cli chat -a", { agent: "kiro", mode: "agents-reporting" })).toBe("kiro-cli chat -a");
  });
});
