// Claude's ACP adapter (claude-agent-acp) runs Anthropic's Claude Agent SDK, whose terms do not
// allow passing its code on, so the compiled CLI does not carry it. The first Claude ACP view
// installs the pinned adapter from npm into <shared home>/agents-cli/claude-agent-acp/<version>
// with the binary's own Bun (BUN_BE_BUN=1 makes a compiled binary act as the bun command), and
// later views run it from there with the same Bun. From dist/ or src/ (node), the adapter comes from
// node_modules, which npm installed on this machine.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { getManagedCliRoot, isCompiledBinary } from "./paths.js";

declare const AGENTS_CLAUDE_ACP_VERSION: string | undefined;
declare const AGENTS_CLAUDE_ACP_LOCK: string | undefined;

export const CLAUDE_ACP_PACKAGE = "@agentclientprotocol/claude-agent-acp";
const ENTRY = "dist/index.js";
const INSTALL_TIMEOUT_MS = 300_000;

/** The adapter version a compiled binary installs; build-binary.ts takes it from package.json. */
export function pinnedClaudeAcpVersion(): string | undefined {
  return typeof AGENTS_CLAUDE_ACP_VERSION === "undefined" ? undefined : AGENTS_CLAUDE_ACP_VERSION || undefined;
}

/** What a compiled binary installs it from (bun.lock): every package at the version this CLI was
 *  tested with, and its checksum. build-binary.ts takes it from src/claude-acp.lock.json. */
export function lockedClaudeAcp(): string | undefined {
  return typeof AGENTS_CLAUDE_ACP_LOCK === "undefined" ? undefined : AGENTS_CLAUDE_ACP_LOCK || undefined;
}

/** The registry may refuse a package for a moment: how often the install is tried, and the pauses between. */
const RETRY_MS = [2_000, 8_000];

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

interface LockedPackage { version?: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }> }

/** The adapter's part of a package-lock.json: itself and everything it needs, by its place there. */
export function packagesOf(packages: Record<string, LockedPackage>): Record<string, LockedPackage> {
  const found: Record<string, LockedPackage> = {};
  const resolvePlace = (from: string, name: string): string | undefined => {
    for (let base = from; ; base = base.slice(0, Math.max(0, base.lastIndexOf("/node_modules/")))) {
      const place = `${base ? `${base}/` : ""}node_modules/${name}`;
      if (packages[place]) return place;
      if (!base) return undefined;
    }
  };
  const walk = (place: string): void => {
    if (found[place]) return;
    const entry = packages[place]!;
    found[place] = entry;
    const peers = Object.keys(entry.peerDependencies ?? {}).filter((name) => !entry.peerDependenciesMeta?.[name]?.optional);
    for (const name of [...Object.keys(entry.dependencies ?? {}), ...peers]) {
      const next = resolvePlace(place, name);
      if (next) walk(next);
    }
  };
  walk(`node_modules/${CLAUDE_ACP_PACKAGE}`);
  return found;
}

const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

/** The child the process is waiting on, and what to remove if a signal ends the process first. */
let running: { child: ChildProcess; leftovers: string[] } | undefined;
let signalsHandled = false;

function handleSignals(): void {
  if (signalsHandled) return;
  signalsHandled = true;
  for (const signal of SIGNALS) {
    process.on(signal, () => {
      const current = running;
      if (!current) process.exit(128 + osConstants.signals[signal]);
      current.child.kill(signal);
      // An unfinished install is dropped; a running adapter ends on its own and the exit follows it.
      if (current.leftovers.length) {
        for (const path of current.leftovers) rmSync(path, { recursive: true, force: true });
        process.exit(128 + osConstants.signals[signal]);
      }
    });
  }
}

function exitCode(code: number | null, signal: NodeJS.Signals | null): number {
  return code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1);
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Removes temporary folders that an install ended by a crash or SIGKILL left behind. */
function removeAbandonedInstalls(parent: string): void {
  for (const name of readdirSync(parent)) {
    const match = /^\.(?:install|cache)-.+-(\d+)$/.exec(name);
    if (match && !processIsAlive(Number(match[1]))) rmSync(join(parent, name), { recursive: true, force: true });
  }
}

function runInstall(staging: string, cache: string): Promise<{ code: number; stderr: string }> {
  // A --cpu/--os pair the SDK ships no Claude Code for keeps Bun from fetching the SDK's
  // per-platform Claude Code (about 300 MB) even into its cache; --omit optional alone does not.
  // A cache of its own, removed afterwards, keeps the download out of ~/.bun.
  const child = spawn(
    process.execPath,
    ["install", "--production", "--omit", "optional", "--cpu", "ppc64", "--os", "freebsd", "--ignore-scripts",
      "--frozen-lockfile", "--no-progress", "--no-summary", "--cache-dir", cache],
    { cwd: staging, env: { ...process.env, BUN_BE_BUN: "1" }, stdio: ["ignore", "ignore", "pipe"] },
  );
  running = { child, leftovers: [staging, cache] };
  let stderr = "";
  child.stderr!.setEncoding("utf-8");
  child.stderr!.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8_192); });
  const timer = setTimeout(() => child.kill("SIGTERM"), INSTALL_TIMEOUT_MS);
  return new Promise((resolve) => {
    child.on("error", (error) => resolve({ code: 1, stderr: error.message }));
    child.on("exit", (code, signal) => resolve({ code: exitCode(code, signal), stderr: signal === "SIGTERM" && !code ? `${stderr}\ntimed out` : stderr }));
  }).finally(() => {
    clearTimeout(timer);
    running = undefined;
  }) as Promise<{ code: number; stderr: string }>;
}

/**
 * Installs the adapter once per version. It goes to a temporary folder first and is renamed into
 * place, so two views starting together never load a half-written install; the second rename
 * loses and its copy is dropped. The adapter needs no native packages: it drives the user's own
 * Claude Code (CLAUDE_CODE_EXECUTABLE), so the SDK's optional per-platform binaries are left out.
 */
export async function ensureClaudeAcpInstalled(
  version: string,
  root: string = getManagedCliRoot(),
  { lock = lockedClaudeAcp(), install = runInstall, retryMs = RETRY_MS }: { lock?: string; install?: typeof runInstall; retryMs?: number[] } = {},
): Promise<string> {
  const dir = claudeAcpInstallDir(version, root);
  const entry = claudeAcpEntry(dir);
  const parent = join(root, "claude-agent-acp");
  if (existsSync(parent)) removeAbandonedInstalls(parent);
  if (existsSync(entry)) return entry;

  mkdirSync(parent, { recursive: true });
  const staging = join(parent, `.install-${version}-${process.pid}`);
  const cache = join(parent, `.cache-${version}-${process.pid}`);
  handleSignals();
  mkdirSync(staging, { recursive: true });
  try {
    writeFileSync(join(staging, "package.json"), claudeAcpManifest(version));
    // Without its lock nothing says which versions were tested: it is not installed.
    if (!lock) throw new Error(`this agents CLI was built without the lock of ${CLAUDE_ACP_PACKAGE}@${version}`);
    writeFileSync(join(staging, "bun.lock"), lock);
    process.stderr.write(`agents: downloading Claude's ACP adapter ${CLAUDE_ACP_PACKAGE}@${version} from npm (first use)\n`);
    let result = await install(staging, cache);
    for (const pause of retryMs) {
      if (result.code === 0) break;
      await new Promise((done) => setTimeout(done, pause));
      result = await install(staging, cache);
    }
    if (result.code !== 0 || !existsSync(claudeAcpEntry(staging))) {
      const detail = result.stderr.trim().split("\n").slice(-5).join("\n");
      throw new Error(`could not download Claude's ACP adapter ${CLAUDE_ACP_PACKAGE}@${version} from npm; it needs a network connection the first time${detail ? `:\n${detail}` : ""}`);
    }
    try {
      renameSync(staging, dir);
    } catch (error) {
      if (!existsSync(entry)) throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
  return entry;
}

/**
 * A script the adapter's Bun loads before the adapter. BUN_BE_BUN is only for that one process:
 * Claude Code, its hooks and the commands it runs inherit the adapter's environment, and an
 * `agents` started with it would be the bun command instead of the agents CLI (a hook's `agents
 * report` failed, and so did `agents app` in Claude's shell). It lies beside the adapter's
 * package.json, written again at every start so that it is never an older one's.
 */
export function writeAdapterPreload(entry: string): string {
  const path = join(dirname(entry), "..", "..", "..", "..", "agents-preload.mjs");
  const temporary = `${path}.${process.pid}`;
  writeFileSync(temporary, "delete process.env.BUN_BE_BUN;\n");
  renameSync(temporary, path);
  return path;
}

/**
 * Runs the installed adapter as a child of the binary's own Bun on the same stdio, and exits with
 * it. A compiled binary cannot import it in process: Bun resolves the adapter's own packages only
 * when it runs the file as a script.
 */
function runInstalledAdapter(entry: string): Promise<never> {
  handleSignals();
  const child = spawn(process.execPath, ["--preload", writeAdapterPreload(entry), entry], { env: { ...process.env, BUN_BE_BUN: "1" }, stdio: "inherit" });
  running = { child, leftovers: [] };
  return new Promise<never>((_, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => process.exit(exitCode(code, signal)));
  });
}

/** Loads the adapter, which starts it on stdio. */
export async function loadClaudeAcpAdapter(): Promise<void> {
  const version = pinnedClaudeAcpVersion();
  if (isCompiledBinary() && version) {
    await runInstalledAdapter(await ensureClaudeAcpInstalled(version));
    return;
  }
  // A specifier built at run time: Bun leaves it out of a compiled binary instead of bundling it.
  const specifier = [CLAUDE_ACP_PACKAGE, ENTRY].join("/");
  await import(specifier);
}
