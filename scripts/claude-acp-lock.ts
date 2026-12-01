// Writes src/claude-acp.lock.json: what a compiled binary installs as Claude's ACP adapter, every
// package at the version package-lock.json has and with its checksum, so a first use installs what
// was tested and nothing newer (src/claude-acp-adapter.ts). Run it after changing the adapter's
// version or package-lock.json; the test says when it is behind.
//
//   npx --yes bun@1.4.2 scripts/claude-acp-lock.ts
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLAUDE_ACP_PACKAGE, claudeAcpManifest, packagesOf } from "../src/claude-acp-adapter.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf-8"));
const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")).dependencies[CLAUDE_ACP_PACKAGE] as string;
const manifest = claudeAcpManifest(version);

const folder = mkdtempSync(join(tmpdir(), "claude-acp-lock-"));
try {
  writeFileSync(join(folder, "package.json"), manifest);
  // Only the adapter's own part of the tree: Bun takes the versions and the nesting over from it.
  writeFileSync(join(folder, "package-lock.json"), JSON.stringify({
    name: "claude-acp", lockfileVersion: 3, requires: true,
    packages: { "": JSON.parse(manifest), ...packagesOf(lock.packages) },
  }));
  execFileSync(process.execPath, ["install", "--lockfile-only", "--save-text-lockfile"], { cwd: folder, stdio: "inherit", env: { ...process.env, BUN_BE_BUN: "1" } });
  writeFileSync(join(ROOT, "src", "claude-acp.lock.json"), `${JSON.stringify({ version, bunLock: readFileSync(join(folder, "bun.lock"), "utf-8") }, null, 2)}\n`);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
