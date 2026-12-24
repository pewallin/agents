// What "always allow" would cover for one call of an agent's (docs/approvals.md): one exact command, one
// tool, one website, one file to read or one command of the app's, whichever agent asks. Pure: no file is read here.
import { commandOf, mcpTool } from "../permission-ask.js";

export interface Rule {
  kind: "command" | "tool" | "site" | "file" | "app";
  /** The command, `server/tool`, the website's name, the file's path, or one of Agents Next's own commands, which the app asks about. */
  value: string;
  /** What else was asked with it, which the same ask must say again (the folder of a command, that it goes outside the sandbox). */
  with?: Record<string, unknown>;
}

/** Longer than this a request is not kept whole in the record (recordedToolCall), so not for always. */
const LONGEST = 20_000;
/** Said about a command, not part of what it does. */
const SAID_ABOUT = new Set(["command", "description", "timeout", "run_in_background"]);
/** Tools of the agent's own that are one thing, whatever they are given. */
const WHOLE_TOOLS = new Set(["WebSearch"]);

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** What always allowing this call would cover; undefined where nothing exact does. Editing files
 *  unasked, or leaving a plan, is a level of the agent's. */
export function ruleOf(call: unknown): Rule | undefined {
  const { name, title, kind, rawInput, locations } = record(call);
  const input = record(rawInput);
  if (["edit", "delete", "move", "switch_mode"].includes(String(kind))) return undefined;
  const command = commandOf({ rawInput });
  if (command?.trim()) {
    const others = Object.fromEntries(Object.entries(input).filter(([key, value]) => !SAID_ABOUT.has(key) && value !== undefined && value !== null).sort(([a], [b]) => a.localeCompare(b)));
    const rule: Rule = { kind: "command", value: command, ...(Object.keys(others).length ? { with: others } : {}) };
    return JSON.stringify(rule).length > LONGEST ? undefined : rule;
  }
  const tool = mcpTool({ title: typeof name === "string" && name.startsWith("mcp__") ? name : title, rawInput });
  if (tool?.server) return { kind: "tool", value: `${tool.server}/${tool.name}` };
  if (typeof name === "string" && WHOLE_TOOLS.has(name)) return { kind: "tool", value: name };
  if (kind === "fetch" && typeof input.url === "string") {
    try { const { host, protocol } = new URL(input.url); return host && /^https?:$/.test(protocol) ? { kind: "site", value: host } : undefined; } catch { return undefined; }
  }
  if (kind === "read") {
    const files = [...new Set([input.file_path, input.path, ...(Array.isArray(locations) ? locations.map((each) => record(each).path) : [])].filter((each) => typeof each === "string" && each))] as string[];
    // By its whole path: one that climbs could be another file by another name.
    return files.length === 1 && /^(\/|[A-Za-z]:[\\/])/.test(files[0]) && !/(^|[\\/])\.\.([\\/]|$)/.test(files[0]) ? { kind: "file", value: files[0] } : undefined;
  }
  return undefined;
}

/** The rule in the words of a card's option. The request itself stands above them. */
export function optionName(rule: Rule, inProject: boolean): string {
  const [server, tool] = rule.value.split("/");
  const what = rule.kind === "command" ? "this command" : rule.kind === "file" ? "reading this file" : rule.kind === "tool" && tool ? `${tool} (${server})` : rule.value;
  return `Yes, and don't ask again for ${what} in this ${inProject ? "project" : "folder"}`;
}

/** The rule whole, for the list. */
export function ruleWords({ kind, value, with: others }: Rule): string {
  const more = others ? ` with ${JSON.stringify(others)}` : "";
  const does = { command: "Run", tool: "Use", site: "Open", file: "Read", app: "In Agents Next:" }[kind];
  return `${does} ${value}${more}`;
}
