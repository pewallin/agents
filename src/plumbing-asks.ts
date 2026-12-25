// What a subagent of a project asks permission for that is the project's own plumbing, not work on
// the user's files: its agents CLI (post, report, status, spawn, send…), the agents MCP tools, and
// reading the project's own files (its brief, WORKER.md, MEMORY.md, the message files the CLI
// hands it). In Ask mode a Kiro coordinator otherwise asks the user for each of these: nine cards
// before its first word, about six per wake (coordinator test, 2026-12-04). The ACP host allows
// them once and asks the user only about the rest.
import fs from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { agentsTool } from "./permission-ask.js";

export interface PlumbingPlaces {
  /** The agents CLI the subagent was told to run (the shared launcher, ~/.local/share/<app>/bin/agents). */
  cli: string;
  /** The project's folder (~/.local/share/agents-next/projects/<name>). */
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

/** A command's words, split at whitespace outside quotes: a quoted path with a space (the app's
 *  own skills sit in "Agents Next.app") stays one word, its quotes kept for `unquote`. */
export function shellWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote) {
      if (char === quote) quote = undefined;
      current += char;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; current += char; continue; }
    if (char === "\\") { current += char + (command[index + 1] ?? ""); index++; continue; }
    if (/\s/.test(char)) { if (current) words.push(current); current = ""; continue; }
    current += char;
  }
  if (current) words.push(current);
  return words;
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

/** Whether a file of the project is one its agents write themselves: MEMORY.md, CONTEXT.md, a brief, a
 *  report. The CLI alone writes the others: a line of an agent's own in a record (conversation.jsonl)
 *  would stand as the user's answer to what that agent asked leave to do. */
function agentsOwn(path: string, program: string): boolean {
  const inProject = resolve(path).slice(resolve(program).length + 1);
  return inside(path, program) && /\.md$/i.test(inProject) && !inProject.split(sep).some((part) => part.startsWith("."));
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
  const words = shellWords(command);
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
    // With no file it reads only what is piped into it (`… | head -150`); ls would list a folder.
    if (files.length === 0) return program !== "ls";
    return files.every((file) => inside(file, places.program) || (places.readable ?? []).some((folder) => inside(file, folder)));
  }
  return false;
}

/** Whether a permission ask is the project's own plumbing (above), to be allowed without the user. */
export function isPlumbingAsk(toolCall: AskedToolCall | undefined, places: PlumbingPlaces): boolean {
  if (!toolCall || !places.cli || !places.program) return false;
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  // The agents MCP tools, however the harness titles them (Kiro 2 "@agents/post", Claude
  // "mcp__agents__post", Codex "mcp.agents.post", a bare "post" whose input is the agents tool's).
  if (agentsTool(toolCall)) return true;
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
    return paths.length > 0 && paths.every((path) => (toolCall.kind === "edit" ? agentsOwn(path, places.program) : inside(path, places.program)) || readable.some((folder) => inside(path, folder)));
  }
  // Kiro names a shell command only in its title.
  const line = typeof input.command === "string" ? input.command : toolCall.kind === "execute" || title.includes(places.cli) ? title : "";
  if (!line) return false;
  const commands = shellCommands(line);
  if (!commands || commands.length === 0) return false;
  const names = new Map<string, string>();
  return commands.every((command) => plumbingCommand(command, places, names));
}

/** The folders of the skills a subagent is pointed at, which it may read without asking: the
 *  app's skills as the shared CLI pins them (AGENTS_APP_SKILL_DIR, the app bundle's, which
 *  a coordinator's start names), and where this host finds them itself, each also through its links
 *  (~/.agents/skills/agents-next links into the bundle). */
export function skillFolders(cli: string, found: string | undefined = undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  let pinned: string | undefined;
  try {
    const line = /^export AGENTS_APP_SKILL_DIR=(.+)$/m.exec(fs.readFileSync(cli, "utf8"))?.[1]?.trim();
    pinned = line ? line.replace(/^'(.*)'$/s, "$1").replace(/'\\''/g, "'") : undefined;
  } catch { pinned = undefined; }
  const skills = [pinned, env.AGENTS_APP_SKILL_DIR, found].filter((folder): folder is string => Boolean(folder));
  const folders = skills.flatMap((folder) => {
    let real: string | undefined;
    try { real = fs.realpathSync(folder); } catch { real = undefined; }
    return [dirname(resolve(folder)), ...(real ? [dirname(real)] : [])];
  });
  return [...new Set(folders)];
}
