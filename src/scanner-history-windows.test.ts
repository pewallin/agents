import { describe, expect, it } from "vitest";
import { codexCwdIs, encodeClaudeProjectDir } from "./scanner-history.js";

describe("agents history finds a Windows folder's conversations", () => {
  it("names Claude's projects folder as Claude Code does on Windows, and as before elsewhere", () => {
    expect(encodeClaudeProjectDir("C:\\code")).toBe("C--code");
    expect(encodeClaudeProjectDir("C:\\Users\\me\\my.app_2")).toBe("C--Users-me-my-app-2");
    expect(encodeClaudeProjectDir("D:/work/site")).toBe("D--work-site");
    expect(encodeClaudeProjectDir("/Users/me/my.app")).toBe("-Users-me-my.app");
  });

  it("matches Codex's long-path form of a Windows folder too, and only the folder elsewhere", () => {
    expect(codexCwdIs("C:\\code")).toBe("cwd in ('C:\\code', '\\\\?\\C:\\code')");
    expect(codexCwdIs("/repo/app")).toBe("cwd='/repo/app'");
    // The caller doubles quotes; the condition keeps them as given.
    expect(codexCwdIs("C:\\it''s")).toBe("cwd in ('C:\\it''s', '\\\\?\\C:\\it''s')");
  });
});
