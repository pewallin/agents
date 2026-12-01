import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLAUDE_ACP_PACKAGE, claudeAcpEntry, claudeAcpInstallDir, claudeAcpManifest, ensureClaudeAcpInstalled, packagesOf, writeAdapterPreload } from "./claude-acp-adapter.js";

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

  it("locks every package it installs to the version package-lock.json has", () => {
    const lock = JSON.parse(readFileSync("src/claude-acp.lock.json", "utf-8")) as { version: string; bunLock: string };
    expect(lock.version).toBe(JSON.parse(readFileSync("package.json", "utf-8")).dependencies[CLAUDE_ACP_PACKAGE]);
    const wanted = Object.entries(packagesOf(JSON.parse(readFileSync("package-lock.json", "utf-8")).packages))
      .map(([place, entry]) => `${place.slice(place.lastIndexOf("node_modules/") + "node_modules/".length)}@${entry.version}`);
    const locked = [...lock.bunLock.matchAll(/\["((?:@[^/"]+\/)?[^@"]+@[^"]+)", "", .*"(sha512-[^"]+)"\]/g)].map((match) => match[1]);
    expect([...new Set(locked)].sort()).toEqual([...new Set(wanted)].sort());
  });

  it("installs from that lock, and tries again when the registry refuses for a moment", async () => {
    const root = mkdtempSync(join(tmpdir(), "claude-acp-"));
    roots.push(root);
    let tries = 0;
    const install = async (staging: string) => {
      tries += 1;
      expect(readFileSync(join(staging, "bun.lock"), "utf-8")).toBe("the lock");
      if (tries < 3) return { code: 1, stderr: "GET https://registry.npmjs.org/hono 404" };
      mkdirSync(join(claudeAcpEntry(staging), ".."), { recursive: true });
      writeFileSync(claudeAcpEntry(staging), "");
      return { code: 0, stderr: "" };
    };
    await ensureClaudeAcpInstalled("0.100.0", root, { lock: "the lock", install, retryMs: [1, 1] });
    expect(tries).toBe(3);
    await expect(ensureClaudeAcpInstalled("0.101.0", root, { lock: undefined, install })).rejects.toThrow(/without the lock/);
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

  it("keeps BUN_BE_BUN from what the adapter starts, in a script it writes anew each time", () => {
    const root = mkdtempSync(join(tmpdir(), "claude-acp-"));
    roots.push(root);
    const dir = claudeAcpInstallDir("0.100.0", root);
    const entry = claudeAcpEntry(dir);
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(join(dir, "agents-preload.mjs"), "an older one");

    const preload = writeAdapterPreload(entry);

    expect(preload).toBe(join(dir, "agents-preload.mjs"));
    expect(readFileSync(preload, "utf-8")).not.toContain("an older one");
    expect(readdirSync(dir).sort()).toEqual(["agents-preload.mjs", "node_modules"]);
    // Claude Code and its hooks get the adapter's environment: a child of it has no BUN_BE_BUN.
    const child = execFileSync(process.execPath, [
      "--import", preload, "-e", "process.stdout.write(require('child_process').execFileSync('/bin/sh', ['-c', 'echo ${BUN_BE_BUN:-unset}']))",
    ], { env: { ...process.env, BUN_BE_BUN: "1" }, encoding: "utf-8" });
    expect(child.trim()).toBe("unset");
  });
});
