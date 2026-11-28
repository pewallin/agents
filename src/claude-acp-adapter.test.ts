import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLAUDE_ACP_PACKAGE, claudeAcpEntry, claudeAcpInstallDir, claudeAcpManifest, ensureClaudeAcpInstalled } from "./claude-acp-adapter.js";

describe("Claude ACP adapter install", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("keeps one folder per version under the managed root", () => {
    expect(claudeAcpInstallDir("0.100.0", "/m")).toBe("/m/claude-agent-acp/0.100.0");
    expect(claudeAcpEntry("/m/claude-agent-acp/0.100.0")).toBe(
      "/m/claude-agent-acp/0.100.0/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    );
  });

  it("asks npm for the adapter at its exact version and nothing else", () => {
    expect(JSON.parse(claudeAcpManifest("0.100.0"))).toEqual({ private: true, dependencies: { [CLAUDE_ACP_PACKAGE]: "0.100.0" } });
  });

  it("uses an existing install without downloading", () => {
    const root = mkdtempSync(join(tmpdir(), "claude-acp-"));
    roots.push(root);
    const entry = claudeAcpEntry(claudeAcpInstallDir("0.100.0", root));
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(entry, "");
    expect(ensureClaudeAcpInstalled("0.100.0", root)).toBe(entry);
  });
});
