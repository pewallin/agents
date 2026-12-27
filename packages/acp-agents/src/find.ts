// Whether an agent on this computer can be used: is it there, is it new enough, is it signed in.
import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { AgentCheck, AgentKind, Run } from "./types.ts";

/** Where installers put agents, for an app whose PATH is a service's and not the person's. */
function usualPlaces(home: string): string[] {
  return [join(home, ".local", "bin"), join(home, ".npm-global", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
}

export function findProgram(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const endings = process.platform === "win32" ? [".exe", ".cmd"] : [""];
  for (const folder of [...(env.PATH ?? "").split(delimiter), ...usualPlaces(env.HOME ?? homedir())]) {
    for (const ending of endings) {
      const path = join(folder, name + ending);
      try {
        accessSync(path, constants.X_OK);
        if (folder && statSync(path).isFile()) return path;
      } catch {
        // Not here.
      }
    }
  }
  return undefined;
}

export function runner(program: string, base: NodeJS.ProcessEnv = process.env, timeoutMs = 10_000): Run {
  return (args, env) => new Promise((resolve) => {
    execFile(program, args, { env: { ...base, ...env }, timeout: timeoutMs, shell: program.endsWith(".cmd") }, (error, stdout) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout });
    });
  });
}

function olderThan(version: string, minimum: string): boolean {
  const [a, b] = [version, minimum].map((text) => text.split(".").map(Number));
  for (let index = 0; index < 3; index += 1) {
    const difference = (a![index] ?? 0) - (b![index] ?? 0);
    if (difference) return difference < 0;
  }
  return false;
}

/** `env` is what the agent will run with: a locked Codex is asked in its own folder. */
export async function checkAgent(kind: AgentKind, options: { program?: string; env?: Record<string, string>; base?: NodeJS.ProcessEnv; stateDir: string }): Promise<AgentCheck> {
  const { base = process.env, env = {} } = options;
  const program = options.program ?? findProgram(kind.program, base);
  if (!program) return { agent: kind.id, state: "missing", message: `${kind.name} is not installed on this computer.` };
  const run = runner(program, base);
  const version = /\d+\.\d+\.\d+/.exec((await run(["--version"], env)).stdout)?.[0];
  const found = { agent: kind.id, path: program, ...(version && { version }) };
  if (!version) return { ...found, state: "unknown", message: `${kind.name} is installed but does not answer.` };
  if (olderThan(version, kind.minimumVersion)) {
    return { ...found, state: "too-old", message: `${kind.name} ${version} is too old: ${kind.minimumVersion} or later is needed.` };
  }
  const signedIn = await kind.signedIn(run, env);
  if (signedIn === undefined) return { ...found, state: "unknown", message: `${kind.name} did not say whether it is signed in.` };
  if (signedIn) return { ...found, state: "ready", message: `${kind.name} ${version} is ready.` };
  const signIn = kind.signIn({ stateDir: options.stateDir, home: base.HOME ?? homedir(), env: base, program });
  return { ...found, state: "signed-out", message: `${kind.name} is not signed in.`, signIn };
}
