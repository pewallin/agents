import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

  it("uses an existing install without downloading", async () => {
    const root = mkdtempSync(join(tmpdir(), "claude-acp-"));
    roots.push(root);
    const entry = claudeAcpEntry(claudeAcpInstallDir("0.100.0", root));
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(entry, "");
    await expect(ensureClaudeAcpInstalled("0.100.0", root)).resolves.toBe(entry);
  });

  it("removes temporary folders that an ended install left behind, and keeps a live one's", async () => {
    const root = mkdtempSync(join(tmpdir(), "claude-acp-"));
    roots.push(root);
    const parent = join(root, "claude-agent-acp");
    const entry = claudeAcpEntry(claudeAcpInstallDir("0.100.0", root));
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(entry, "");
    for (const name of [".install-0.100.0-999999999", ".cache-0.100.0-999999999", `.install-0.100.0-${process.pid}`]) {
      mkdirSync(join(parent, name));
    }
    await ensureClaudeAcpInstalled("0.100.0", root);
    expect(readdirSync(parent).sort()).toEqual([`.install-0.100.0-${process.pid}`, "0.100.0"]);
  });
});
