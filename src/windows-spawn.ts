// A command line run on Windows as `/bin/sh -c 'exec <command>'` runs it elsewhere: its words as
// sh reads them, leading NAME=value words as its environment, and its executable found on PATH
// with PATHEXT. An .exe starts directly; a .cmd or .bat (an npm shim) through cmd.exe, and a .ps1
// through PowerShell, since neither starts by itself.
import { existsSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import { commandWords } from "./command-words.js";

export interface WindowsSpawn {
  file: string;
  args: string[];
  /** The environment the command line sets before its executable. */
  env: Record<string, string>;
  /** The arguments are one cmd.exe line already: no quoting on the way. */
  verbatim: boolean;
}

function pathOf(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? "";
}

/** An executable by name or path, as cmd.exe finds it: as it is when it has an extension, else
 *  with each of PATHEXT's; a bare name in each folder of PATH. */
export function findWindowsExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const extensions = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((extension) => extension.toLowerCase());
  const candidates = (base: string) => [...(extname(base) ? [base] : []), ...extensions.map((extension) => base + extension)];
  if (/[\\/]/.test(name)) return candidates(name).find((candidate) => existsSync(candidate));
  for (const directory of pathOf(env).split(delimiter)) {
    if (!directory) continue;
    const found = candidates(join(directory, name)).find((candidate) => existsSync(candidate));
    if (found) return found;
  }
  return undefined;
}

/** One word on a cmd.exe line, quoted as the C runtime reads it back. */
export function cmdQuote(word: string): string {
  if (/^[A-Za-z0-9_\-.:/\\=@+,]+$/.test(word)) return word;
  return `"${word.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** One word on a PowerShell line: a literal string, its quotes doubled. */
export function pwshQuote(word: string): string {
  if (/^[A-Za-z0-9_\-.:/\\=+]+$/.test(word)) return word;
  return `'${word.replace(/['‘’‚‛]/g, "$&$&")}'`;
}

/** How to start `command` on Windows. */
export function windowsSpawnOf(command: string, env: NodeJS.ProcessEnv = process.env): WindowsSpawn {
  const words = commandWords(command);
  const assigned: Record<string, string> = {};
  while (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
    const word = words.shift()!;
    const at = word.indexOf("=");
    assigned[word.slice(0, at)] = word.slice(at + 1);
  }
  const [first, ...rest] = words;
  if (!first) throw new Error("No command specified");
  return { ...windowsSpawnOfArgv(first, rest, { ...env, ...assigned }), env: assigned };
}

/** How to start an executable with its arguments on Windows, as `spawn(file, args)` starts it
 *  elsewhere: one that is a .cmd or .bat (an npm shim) or a .ps1 through its interpreter. */
export function windowsSpawnOfArgv(file: string, args: string[], env: NodeJS.ProcessEnv = process.env): WindowsSpawn {
  const resolved = findWindowsExecutable(file, env) ?? file;
  const extension = extname(resolved).toLowerCase();
  if (extension === ".cmd" || extension === ".bat") {
    const line = [resolved, ...args].map(cmdQuote).join(" ");
    return { file: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], env: {}, verbatim: true };
  }
  if (extension === ".ps1") {
    return { file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolved, ...args], env: {}, verbatim: false };
  }
  return { file: resolved, args, env: {}, verbatim: false };
}
