// Where the tools this CLI runs are found, most preferred first: the user's own installs
// (~/.local/bin holds the CLI Agents Next installs), Node's through nvm, then Homebrew and the
// system. Agents Next's ToolSearchPath (AgentsCore) has the same list.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOME_TOOL_DIRECTORIES = [".local/bin", ".npm-global/bin", ".bun/bin", ".cargo/bin"];
export const NVM_VERSIONS = ".nvm/versions/node";
export const SYSTEM_TOOL_DIRECTORIES = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** A PATH for a process: the directories above, then `existing`, each once. */
export function toolSearchPath(existing: string | undefined, home: string = homedir()): string {
  const nvmRoot = join(home, NVM_VERSIONS);
  let nvm: string[] = [];
  try {
    nvm = readdirSync(nvmRoot).sort().map((version) => join(nvmRoot, version, "bin")).filter((dir) => existsSync(dir));
  } catch {}
  const all = [...HOME_TOOL_DIRECTORIES.map((dir) => join(home, dir)), ...nvm, ...SYSTEM_TOOL_DIRECTORIES, ...(existing ?? "").split(":")];
  return [...new Set(all.filter(Boolean))].join(":");
}

/** Shell lines that give $PATH the directories above that exist, most preferred first, before a
 *  command. They run in the user's own shell, and zsh stops a whole line at a glob that matches
 *  nothing: nvm's versions are listed instead, so a computer without nvm runs the command too. */
export function toolSearchPathShellLines(fn = "agents_prepend_path_dir"): string[] {
  return [
    `${fn}() { [ -d "$1" ] || return 0; case ":$PATH:" in *":$1:"*) ;; *) PATH="$1\${PATH:+:$PATH}" ;; esac; }`,
    ...[...SYSTEM_TOOL_DIRECTORIES].reverse().map((dir) => `${fn} "${dir}"`),
    `for agents_tool_dir in $(command ls "$HOME/${NVM_VERSIONS}" 2>/dev/null); do ${fn} "$HOME/${NVM_VERSIONS}/$agents_tool_dir/bin"; done`,
    ...[...HOME_TOOL_DIRECTORIES].reverse().map((dir) => `${fn} "$HOME/${dir}"`),
    `unset -f ${fn}`,
    "export PATH",
  ];
}
