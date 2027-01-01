// What a permission ask says, in plain words: the chat view's card and a project's or thread's
// page both ask with these words (the page through its record's card), so a question reads the
// same wherever it waits. It names what the agent would do, from the tool call's title, kind and
// input, never only a tool's bare name: "May it: post?" left the user guessing (Peter, 2026-12-16).
// Pure: the web view imports it as it is.

export interface AskedToolCall {
  title?: unknown;
  kind?: unknown;
  rawInput?: unknown;
  locations?: unknown;
}

export interface AskWords {
  /** The question, with the agent named: "May Kiro post this to you?" */
  question: string;
  /** What it would do, whole: the command, the text it would post, the tool's arguments. */
  detail?: string;
  /** The detail reads as text the user is shown (a post), not code. */
  prose?: boolean;
  /** The shell command, when the ask is to run one. */
  command?: string;
  /** What a trace line names (the page shortens a command): "Allowed post", "Refused git push …". */
  short: string;
}

/** The input names of the agents MCP tools (src/app-control/mcp.ts; a test keeps them in step).
 *  An ask titled with a bare tool name is one of these only when its input fits. */
export const AGENTS_TOOL_INPUTS: Record<string, string[]> = {
  post: ["text", "status", "notify", "about", "attach", "as"],
  report: ["status", "state", "outputs", "details", "as"],
  ask: ["question", "to", "project", "forward", "questions", "background", "final", "withdraw", "to_user", "attach", "timeout_seconds", "as"],
  send: ["text", "to", "project", "mode", "reply_to", "supersedes", "id", "forward", "as"],
  steps: ["steps", "done", "as"],
  edit: ["text", "match", "turn", "as"],
  quiet: ["as"],
  status: ["all", "overview", "as"],
  delivery: ["message_id", "cancel", "as"],
  app_ls: [],
  app_help: ["command"],
  app_run: ["command", "args", "subject", "wait_seconds"],
  report_feedback: ["command", "happened", "suggestion"],
};

const AGENTS_SERVER = "agents";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A tool's server and name, from the ways harnesses title an MCP tool: mcp__agents__post
 *  (Claude), @agents/post (Kiro), mcp.agents.post (Codex), agents/post, agents_post (OpenCode),
 *  or the bare name, with the server from the input when the harness puts it there. */
export function mcpTool(call: AskedToolCall): { server?: string; name: string } | undefined {
  const title = text(call.title);
  const input = record(call.rawInput);
  const named = /^mcp__([^_][^]*?)__(.+)$/.exec(title) ?? /^@([\w.-]+)\/([\w.-]+)$/.exec(title)
    ?? /^mcp\.([\w-]+)\.([\w.-]+)$/.exec(title) ?? /^([\w-]+)\/([\w-]+)$/.exec(title);
  if (named) return { server: named[1], name: named[2] };
  // OpenCode joins them with an underscore: only the agents server's own are read so.
  const joined = /^agents_(\w+)$/.exec(title);
  if (joined && joined[1] in AGENTS_TOOL_INPUTS) return { server: AGENTS_SERVER, name: joined[1] };
  if (/^[a-z][\w-]*$/.test(title)) {
    const server = text(input.server) || text(input.serverName) || undefined;
    return { ...(server ? { server } : {}), name: text(input.tool) || title };
  }
  return undefined;
}

/** A tool call's arguments: the input itself, or what a harness wraps them in (Codex's
 *  {server, tool, arguments}). */
export function toolArguments(call: AskedToolCall): Record<string, unknown> {
  const input = record(call.rawInput);
  for (const key of ["arguments", "args", "input"]) {
    let inner = input[key];
    if (typeof inner === "string") { try { inner = JSON.parse(inner); } catch { /* not JSON */ } }
    if (inner && typeof inner === "object" && !Array.isArray(inner) && Object.keys(input).every((other) => other === key || ["server", "serverName", "tool"].includes(other))) return inner as Record<string, unknown>;
  }
  return input;
}

/** Which agents MCP tool the call is, when it is one: titled with the agents server, or with a
 *  bare name of one whose input fits that tool's (so a "post" of another server is not taken
 *  for it). */
export function agentsTool(call: AskedToolCall): string | undefined {
  const tool = mcpTool(call);
  if (!tool || !(tool.name in AGENTS_TOOL_INPUTS)) return undefined;
  if (tool.server) return tool.server === AGENTS_SERVER ? tool.name : undefined;
  const keys = Object.keys(toolArguments(call));
  return keys.every((key) => AGENTS_TOOL_INPUTS[tool.name].includes(key)) ? tool.name : undefined;
}

/** The shell command a call runs, when it runs one. */
export function commandOf(call: AskedToolCall): string | undefined {
  const input = record(call.rawInput);
  if (Array.isArray(input.command)) return input.command.join(" ");
  if (typeof input.command === "string") return input.command;
  return undefined;
}

/** The files a call names: its locations, or the paths in its input. */
function filesOf(call: AskedToolCall): string[] {
  const input = record(call.rawInput);
  const paths = [
    ...(Array.isArray(call.locations) ? call.locations.map((location) => record(location).path) : []),
    input.path, input.file_path, input.filePath, ...(Array.isArray(input.paths) ? input.paths : []),
  ];
  return [...new Set(paths.filter((path): path is string => typeof path === "string" && path.length > 0))];
}

/** A value as the card shows it: a string as it is, else its JSON, cut long. */
function shown(value: unknown, limit = 400): string {
  const said = typeof value === "string" ? value : JSON.stringify(value);
  return said.length > limit ? `${said.slice(0, limit - 1)}…` : said;
}

/** The arguments, one "name: value" line each, those left empty out. */
function argumentLines(args: Record<string, unknown>, leave: string[] = []): string | undefined {
  const lines = Object.entries(args)
    .filter(([key, value]) => !leave.includes(key) && value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0))
    .map(([key, value]) => `${key}: ${shown(value)}`);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** The agents tools in words: what each would do, and what it would say. */
function agentsToolWords(name: string, args: Record<string, unknown>, who: string): Omit<AskWords, "short"> {
  switch (name) {
    case "post": return { question: `May ${who} post this to you?`, detail: text(args.text) || undefined, prose: true };
    case "edit": return { question: `May ${who} change its earlier post to this?`, detail: text(args.text) || undefined, prose: true };
    case "report": return { question: `May ${who} report to its coordinator?`, detail: text(args.status) || undefined, prose: true };
    case "ask": if (args.withdraw !== undefined) return { question: `May ${who} take back its question to you?`, detail: text(args.withdraw) || undefined, prose: true };
      if (Array.isArray(args.questions)) return { question: `May ${who} ask you this?`, detail: args.questions.map((each) => text(record(each).question)).filter(Boolean).join("\n") || undefined, prose: true };
      return { question: args.to_user ? `May ${who} ask you this?` : `May ${who} ask its coordinator this?`, detail: text(args.question) || undefined, prose: true };
    case "send": return { question: `May ${who} send this to ${text(args.to) === "parent" ? "its coordinator" : text(args.to) || "another agent"}?`, detail: text(args.text) || undefined, prose: true };
    case "steps": return { question: `May ${who} update its list of steps?`, detail: Array.isArray(args.steps) ? args.steps.map((step) => `· ${shown(step, 120)}`).join("\n") : undefined, prose: true };
    case "quiet": return { question: `May ${who} end its turn without a word to you?` };
    case "status": return { question: `May ${who} read its workers' status?` };
    case "delivery": return { question: args.cancel ? `May ${who} take back a message it sent?` : `May ${who} check where a message it sent stands?` };
    case "app_ls": return { question: `May ${who} see what is open in Agents Next?` };
    case "app_help": return { question: `May ${who} read Agents Next's commands?`, detail: text(args.command) || undefined };
    case "app_run": return { question: `May ${who} run ${text(args.command) || "a command"} in Agents Next?`, detail: argumentLines(record(args.args)) };
    case "report_feedback": return { question: `May ${who} send feedback on its tools?`, detail: text(args.happened) || undefined, prose: true };
    default: return { question: `May ${who} use ${name}?`, detail: argumentLines(args) };
  }
}

/** What a permission ask says: its question, with `who` (the agent's name) asking, and what it
 *  would do. `place` writes a path as the card shows it (relative to the work folder). */
export function askWords(call: AskedToolCall, who: string, place: (path: string) => string = (path) => path): AskWords {
  const title = text(call.title);
  const kind = text(call.kind);
  if (kind === "switch_mode") return { question: `Should ${who} carry out the plan?`, short: "the plan" };
  // An agents tool first: app_run's input has a command too, the app's, not a shell's.
  const agents = agentsTool(call);
  if (agents) return { ...agentsToolWords(agents, toolArguments(call), who), short: agents };
  const command = commandOf(call);
  if (command) return { question: `May ${who} run this?`, detail: command, command, short: command };
  const files = filesOf(call).map(place);
  if (files.length > 0 && (kind === "edit" || kind === "delete" || kind === "move" || kind === "read")) {
    const verb = kind === "read" ? "read" : kind === "delete" ? "delete" : kind === "move" ? "move" : "edit";
    return { question: `May ${who} ${verb} ${files.join(", ")}?`, ...(title && !files.some((file) => title.includes(file)) ? { detail: title } : {}), short: `${verb} ${files.join(", ")}` };
  }
  const tool = mcpTool(call);
  if (tool) {
    const from = tool.server ? ` from ${tool.server}` : "";
    return { question: `May ${who} use ${tool.name}${from}?`, detail: argumentLines(toolArguments(call)), short: tool.name };
  }
  const input = record(call.rawInput);
  const url = text(input.url);
  if (url) return { question: `May ${who} open this?`, detail: url, short: url };
  if (title) return { question: `May ${who} do this?`, detail: title, short: title.split("\n")[0].slice(0, 60) };
  return { question: `May ${who} go on?`, short: "its next step" };
}
