// Claude's ACP adapter (claude-agent-acp) runs Anthropic's Claude Agent SDK, whose terms do not
// allow passing its code on, so the compiled CLI does not carry it. The first Claude ACP view
// installs the pinned adapter from npm into <shared home>/agents-cli/claude-agent-acp/<version>
// with the binary's own Bun (BUN_BE_BUN=1 makes a compiled binary act as the bun command), and
// later views run it from there with the same Bun. From dist/ or src/ (node), the adapter comes from
// node_modules, which npm installed on this machine.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { getManagedCliRoot, isCompiledBinary } from "./paths.js";

declare const AGENTS_CLAUDE_ACP_VERSION: string | undefined;

export const CLAUDE_ACP_PACKAGE = "@agentclientprotocol/claude-agent-acp";
const ENTRY = "dist/index.js";

/** The adapter version a compiled binary installs; build-binary.ts takes it from package.json. */
export function pinnedClaudeAcpVersion(): string | undefined {
  return typeof AGENTS_CLAUDE_ACP_VERSION === "undefined" ? undefined : AGENTS_CLAUDE_ACP_VERSION || undefined;
}

export function claudeAcpInstallDir(version: string, root: string = getManagedCliRoot()): string {
  return join(root, "claude-agent-acp", version);
}

export function claudeAcpEntry(installDir: string): string {
  return join(installDir, "node_modules", ...CLAUDE_ACP_PACKAGE.split("/"), ENTRY);
}

/** package.json for the install folder: the adapter at its exact version and nothing else. */
export function claudeAcpManifest(version: string): string {
  return JSON.stringify({ private: true, dependencies: { [CLAUDE_ACP_PACKAGE]: version } }, null, 2) + "\n";
}

/**
 * Installs the adapter once per version. It goes to a temporary folder first and is renamed into
 * place, so two views starting together never load a half-written install; the second rename
 * loses and its copy is dropped. The adapter needs no native packages: it drives the user's own
 * Claude Code (CLAUDE_CODE_EXECUTABLE), so the SDK's optional per-platform binaries are left out.
 */
export function ensureClaudeAcpInstalled(version: string, root: string = getManagedCliRoot()): string {
  const dir = claudeAcpInstallDir(version, root);
  const entry = claudeAcpEntry(dir);
  if (existsSync(entry)) return entry;

  const parent = join(root, "claude-agent-acp");
  mkdirSync(parent, { recursive: true });
  const staging = join(parent, `.install-${version}-${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  try {
    writeFileSync(join(staging, "package.json"), claudeAcpManifest(version));
    process.stderr.write(`agents: downloading Claude's ACP adapter ${CLAUDE_ACP_PACKAGE}@${version} from npm (first use)\n`);
    const result = spawnSync(
      process.execPath,
      ["install", "--production", "--omit", "optional", "--ignore-scripts", "--no-progress", "--no-summary"],
      { cwd: staging, env: { ...process.env, BUN_BE_BUN: "1" }, stdio: ["ignore", "ignore", "pipe"], encoding: "utf-8", timeout: 300_000 },
    );
    if (result.status !== 0 || !existsSync(claudeAcpEntry(staging))) {
      const detail = (result.stderr || result.error?.message || "").trim().split("\n").slice(-5).join("\n");
      throw new Error(`could not download Claude's ACP adapter ${CLAUDE_ACP_PACKAGE}@${version} from npm; it needs a network connection the first time${detail ? `:\n${detail}` : ""}`);
    }
    try {
      renameSync(staging, dir);
    } catch (error) {
      if (!existsSync(entry)) throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return entry;
}

/**
 * Runs the installed adapter as a child of the binary's own Bun on the same stdio, and exits with
 * it. A compiled binary cannot import it in process: Bun resolves the adapter's own packages only
 * when it runs the file as a script.
 */
function runInstalledAdapter(entry: string): Promise<never> {
  const child = spawn(process.execPath, [entry], { env: { ...process.env, BUN_BE_BUN: "1" }, stdio: "inherit" });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => {
      child.kill(signal);
    });
  }
  return new Promise<never>((_, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      process.exit(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1));
    });
  });
}

/** Loads the adapter, which starts it on stdio. */
export async function loadClaudeAcpAdapter(): Promise<void> {
  const version = pinnedClaudeAcpVersion();
  if (isCompiledBinary() && version) {
    await runInstalledAdapter(ensureClaudeAcpInstalled(version));
    return;
  }
  // A specifier built at run time: Bun leaves it out of a compiled binary instead of bundling it.
  const specifier = [CLAUDE_ACP_PACKAGE, ENTRY].join("/");
  await import(specifier);
}
