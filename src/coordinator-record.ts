// A project's coordinator reads and writes its own project's record without asking (Projects in the
// column, B3): the program folder (MEMORY.md, CONTEXT.md, thread.jsonl, its messages and tasks),
// and it reads the protocol the app ships. Only a tool call that says it reads or edits, and whose
// every path is in there, once symlinks and `..` are followed; or a command that only prints such
// files (readCommandPaths). program.json is the person's (the project's name, archived): a change
// to it is asked about.

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

interface ToolCall {
  kind?: unknown;
  locations?: unknown;
  content?: unknown;
  rawInput?: unknown;
}

const PATH_FIELDS = ["file_path", "filePath", "path", "abs_path", "absolute_path", "notebook_path", "target_file"];

/** The real path, of a file that may not be there yet: its deepest folder that is, followed. */
function real(path: string): string {
  let existing = resolve(path);
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(basename(existing));
    existing = parent;
  }
  try {
    return join(realpathSync(existing), ...rest);
  } catch {
    return resolve(path);
  }
}

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder + sep);

/** Every path a tool call names; undefined when one is not a path on its own (relative, a URL). */
function paths(call: ToolCall): string[] | undefined {
  const named: unknown[] = [];
  if (Array.isArray(call.locations)) named.push(...call.locations.map((location) => (location as { path?: unknown } | null)?.path));
  if (Array.isArray(call.content)) {
    for (const item of call.content as Array<{ type?: unknown; path?: unknown } | null>) if (item?.type === "diff") named.push(item.path);
  }
  const input = call.rawInput;
  if (input && typeof input === "object") {
    for (const field of PATH_FIELDS) {
      const value = (input as Record<string, unknown>)[field];
      if (value !== undefined) named.push(value);
    }
  }
  if (!named.every((path): path is string => typeof path === "string" && isAbsolute(path))) return undefined;
  return named;
}

/** What prints files and changes nothing. */
const PRINTERS = new Set(["cat", "head", "tail", "ls", "wc", "echo"]);

/** The simple commands of a command line, as words; undefined when the shell would expand, redirect
 *  or run anything in it, or when it is not understood with certainty. */
function simpleCommands(line: string): Array<{ words: string[]; then: string }> | undefined {
  const text = line.replace(/ 2>\s?\/dev\/null(?=\s|;|$)/g, "");
  // Not even in quotes: what the shell keeps as it is there is not worth telling apart.
  if (/[$`\\<>(){}*?[\]~!#\r]/.test(text)) return undefined;
  const commands: Array<{ words: string[]; then: string }> = [{ words: [], then: "" }];
  let at = 0;
  while (at < text.length) {
    const rest = text.slice(at);
    const space = /^[ \t]+/.exec(rest);
    const separator = /^(&&|\|\||[;|\n])/.exec(rest);
    // A word ends at a space, a separator or the end: never quotes joined to more of a word.
    const word = /^(?:'([^']*)'|"([^"]*)"|([^\s'";|&]+))(?=[ \t\n;|&]|$)/.exec(rest);
    const match = space ?? separator ?? word;
    if (!match) return undefined;
    if (space) {
      // Between words.
    } else if (separator) {
      commands.at(-1)!.then = separator[0];
      commands.push({ words: [], then: "" });
    } else if (word) {
      commands.at(-1)!.words.push(word[1] ?? word[2] ?? word[3]);
    }
    at += match[0].length;
  }
  return commands.filter((command) => command.words.length > 0);
}

/** The files a command line prints; undefined for one that could do anything else. Some agents read
 *  a file with `cat` rather than with their own tool. */
export function readCommandPaths(line: string): string[] | undefined {
  const named: string[] = [];
  const commands = simpleCommands(line);
  if (!commands) return undefined;
  // A first `cd` into a folder that is there says where the paths after it start; the folder is one
  // of them, so it must be in the record too.
  let folder: string | undefined;
  if (commands[0]?.words[0] === "cd") {
    const { words: [, to, ...more], then } = commands.shift()!;
    // In a pipe it changes the folder of nothing else.
    if (!to || more.length > 0 || !isAbsolute(to) || !existsSync(to) || !["&&", ";", "\n"].includes(then)) return undefined;
    folder = to;
    named.push(to);
  }
  for (const { words: [program, ...words] } of commands) {
    if (!PRINTERS.has(program)) return undefined;
    if (program === "echo") continue;
    const before = named.length;
    for (let index = 0; index < words.length; index += 1) {
      const word = words[index];
      if (/^-[A-Za-z0-9]+$/.test(word)) {
        // `tail -f` never ends.
        if (program === "tail" && /[fF]/.test(word)) return undefined;
        if (/^-[nc]$/.test(word) && /^\d+$/.test(words[index + 1] ?? "")) index += 1;
      } else if (isAbsolute(word)) {
        named.push(word);
      } else if (folder && word && !word.startsWith("-")) {
        named.push(join(folder, word));
      } else {
        return undefined;
      }
    }
    // `ls` alone lists the folder the agent works in.
    if (program === "ls" && named.length === before && !folder) return undefined;
  }
  return named;
}

/** Whether a permission a coordinator asks for is for its own project's record alone. */
export function isOwnRecord(toolCall: unknown, program: string | undefined, readable: readonly string[] = []): boolean {
  if (!program || !isAbsolute(program) || !toolCall || typeof toolCall !== "object") return false;
  const call = toolCall as ToolCall;
  // A call that carries a command is one, whatever kind it calls itself.
  const command = call.rawInput && typeof call.rawInput === "object" && "command" in call.rawInput ? call.rawInput.command : undefined;
  const isCommand = call.kind === "execute" || command !== undefined;
  if (!isCommand && call.kind !== "read" && call.kind !== "edit") return false;
  const named = isCommand ? (typeof command === "string" ? readCommandPaths(command) : undefined) : paths(call);
  if (!named || named.length === 0) return false;
  const record = real(program);
  return named.every((path) => {
    const target = real(path);
    if (!isCommand && call.kind === "edit") return inside(target, record) && target !== record && target !== join(record, "program.json");
    return inside(target, record) || readable.some((folder) => inside(target, real(folder)));
  });
}
