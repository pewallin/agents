// What a subagent of a project asks permission for that is the project's own plumbing, not work on
// the user's files: its agents CLI (post, report, status, spawn, send…), the agents MCP tools, and
// reading the project's own files (its brief, WORKER.md, MEMORY.md, the message files the CLI
// hands it). In Ask mode a Kiro coordinator otherwise asks the user for each of these: nine cards
// before its first word, about six per wake (coordinator test, 2026-12-04). The ACP host allows
// them once and asks the user only about the rest.
import { resolve, sep } from "node:path";

export interface PlumbingPlaces {
  /** The agents CLI the subagent was told to run (the shared agents-app-control). */
  cli: string;
  /** The project's folder (~/.agents/projects/<name>). */
  program: string;
  /** Folders whose files it may read without asking (the skills of the app). */
  readable?: string[];
}

interface AskedToolCall {
  title?: unknown;
  kind?: unknown;
  rawInput?: unknown;
  locations?: unknown;
}

/** A shell line cut into its commands at unquoted ; & | and line breaks; undefined when it has
 *  what this does not read (command substitution, a heredoc, a redirect into a file). */
export function shellCommands(line: string): string[] | undefined {
  const commands: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"') { current += char + (line[index + 1] ?? ""); index++; continue; }
      else if (quote === '"' && (char === "`" || (char === "$" && line[index + 1] === "("))) return undefined;
      current += char;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; current += char; continue; }
    if (char === "\\") { current += char + (line[index + 1] ?? ""); index++; continue; }
    if (char === "`" || (char === "$" && line[index + 1] === "(")) return undefined;
    if (char === "<" && line[index + 1] === "<") return undefined;
    if (char === ">") {
      // Only stderr into stdout (2>&1) or into nowhere.
      const rest = line.slice(index);
      if (/^>&[12]/.test(rest) && /2$/.test(current)) { current += ">&"; index += 1; continue; }
      if (/^>\s*\/dev\/null/.test(rest)) { const skip = /^>\s*\/dev\/null/.exec(rest)![0]; current += skip; index += skip.length - 1; continue; }
      return undefined;
    }
    if (char === ";" || char === "&" || char === "|" || char === "\n") {
      if (current.trim()) commands.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (quote) return undefined;
  if (current.trim()) commands.push(current.trim());
  return commands;
}

/** Where a line's `cd` into the project went, kept with its variables. */
const CWD = "\u0000cwd";

function unquote(word: string): string {
  return word.replace(/^(['"])(.*)\1$/s, "$2");
}

function inside(path: string, folder: string): boolean {
  const file = resolve(path);
  const root = resolve(folder);
  return file === root || file.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** Whether one command of a line is plumbing: the agents CLI (by its path, or a variable set to
 *  it on the same line), `echo`, or reading a file of the project. */
function plumbingCommand(command: string, places: PlumbingPlaces, names: Map<string, string>): boolean {
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(\S+)$/.exec(command);
  if (assignment) {
    const value = unquote(assignment[2]);
    if (value === places.cli || inside(value, places.program)) { names.set(assignment[1], value); return true; }
    return false;
  }
  const words = command.split(/\s+/);
  const expand = (word: string) => {
    const bare = unquote(word);
    const variable = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(.*)$/.exec(bare);
    return variable && names.has(variable[1]) ? `${names.get(variable[1])}${variable[2]}` : bare;
  };
  const program = expand(words[0]);
  if (program === places.cli) return true;
  // Into the project's folder: the files named after it are read there.
  if (program === "cd") {
    const folder = words[1] ? expand(words[1]) : "";
    if (folder && inside(folder, places.program)) { names.set(CWD, resolve(folder)); return true; }
    return false;
  }
  if (program === "echo" || program === "true") return true;
  if (["cat", "head", "tail", "ls", "wc"].includes(program)) {
    const cwd = names.get(CWD);
    const files = words.slice(1).map(expand).filter((word) => !word.startsWith("-") && !/^\d+$/.test(word))
      .map((file) => (file.startsWith("/") ? file : cwd ? resolve(cwd, file) : ""));
    return files.length > 0 && files.every((file) => inside(file, places.program) || (places.readable ?? []).some((folder) => inside(file, folder)));
  }
  return false;
}

/** Whether a permission ask is the project's own plumbing (above), to be allowed without the user. */
export function isPlumbingAsk(toolCall: AskedToolCall | undefined, places: PlumbingPlaces): boolean {
  if (!toolCall || !places.cli || !places.program) return false;
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  // The agents MCP tools (Kiro shows "@agents/post", Claude "mcp__agents__post").
  if (/^(@agents\/|mcp__agents__)[a-z_-]+$/.test(title)) return true;
  const input = (toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : {}) as Record<string, unknown>;
  // A file read (or an edit of the project's own records: MEMORY.md, CONTEXT.md, a brief): every
  // file it names is the project's own, or for a read a skill's.
  if (toolCall.kind === "read" || toolCall.kind === "edit") {
    const readable = toolCall.kind === "read" ? places.readable ?? [] : [];
    const paths = [
      ...(Array.isArray(toolCall.locations) ? toolCall.locations.map((location: { path?: unknown }) => location?.path) : []),
      input.path, input.file_path, ...(Array.isArray(input.paths) ? input.paths : []),
      ...(Array.isArray(input.ops) ? input.ops.map((op: { path?: unknown }) => op?.path) : []),
    ].filter((path): path is string => typeof path === "string" && path.length > 0);
    return paths.length > 0 && paths.every((path) => inside(path, places.program) || readable.some((folder) => inside(path, folder)));
  }
  // Kiro names a shell command only in its title.
  const line = typeof input.command === "string" ? input.command : toolCall.kind === "execute" || title.includes(places.cli) ? title : "";
  if (!line) return false;
  const commands = shellCommands(line);
  if (!commands || commands.length === 0) return false;
  const names = new Map<string, string>();
  return commands.every((command) => plumbingCommand(command, places, names));
}
