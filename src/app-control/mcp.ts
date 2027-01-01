// The agents MCP server: the coordination commands as MCP tools.

import { appControlArgv } from "./self.js";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { agentStateDirectory } from "./agent-state.js";
import { ASK_TIMEOUT_STATUS } from "./ask.js";
import { feedbackEnabled, recordFailure } from "./feedback.js";
import { localPaneRef, runTMux, runsUnderDetachedCodex } from "./panes.js";
import { processTable, type ProcessEntry, type ProcessTable } from "./processes.js";
import { readJSON } from "./program.js";
import { cliVersion } from "./supervisor-control.js";
import { processIdentity } from "./watch.js";
import type { CommandError, CommandOf } from "./types.js";

// The MCP server: the coordination commands of an agent as tools, for harnesses whose shell
// cannot run them (Codex's sandbox denies tmux and ~/.agents) and agents that prefer tools. Each
// call runs this same CLI, as the agent the server belongs to, and answers with its JSON line.
//
// The server is a child of its harness, so its process tree names the agent's pane, as it does
// for the CLI, with one exception: a Codex TUI on the shared app-server daemon (`codex app-server
// --managed-daemon`) gets its MCP servers from that daemon, which is a child of the Codex that
// started it, in another pane. There the tree names the wrong agent. The thread id Codex sends
// with every call (`_meta.threadId`) is then looked up in the agents hooks' state files, which
// keep each pane's Codex session; without a match the call is refused, and `as` names the agent.
export const MCP_PROTOCOL_VERSION = "2025-06-18";

export function isSharedCodexDaemon(entry: ProcessEntry) {
  return /(^|[\s/])codex\s+app-server\b/.test(entry.args) && /\s--managed-daemon\b/.test(entry.args);
}

// A Codex TUI that uses the shared daemon: no --no-daemon or --remote, and no subcommand that runs
// without a TUI (as pewallin/agents's codex-shared-app-server.ts tells them).
export const CODEX_NON_TUI = new Set(["app-server", "exec", "e", "review", "mcp", "mcp-server", "exec-server", "login", "logout", "apply", "a", "cloud", "sandbox", "debug", "features", "completion", "doctor", "update"]);

export function isSharedCodexClient(entry: ProcessEntry) {
  const tokens = String(entry.args || "").trim().split(/\s+/);
  let rest: string[] | undefined;
  if (path.basename(tokens[0] || "") === "codex") rest = tokens.slice(1);
  else if (["node", "bun", "env"].includes(path.basename(tokens[0] || "")) && path.basename(tokens[1] || "") === "codex") rest = tokens.slice(2);
  if (!rest) return false;
  if (rest[0] && CODEX_NON_TUI.has(rest[0])) return false;
  return !rest.some(token => token === "--no-daemon" || token === "--remote" || token.startsWith("--remote="));
}

/** What names the agent a call comes from: the server's own process tree, or Codex's thread. */
interface Caller {
  table: ProcessTable;
  pid: number;
  /** A pane's process id to its pane. */
  panes: Map<number, string>;
  threadId?: string;
  threadPane: (threadId: string) => string | undefined;
}

// Which pane an MCP server serves: { paneID, via }, { refused } or {} (the tree names no pane;
// the CLI's own fallbacks decide). `panes` maps a pane's process id to its pane; `threadPane`
// looks up a Codex thread id.
export function identifyMCPCaller({ table, pid, panes, threadId, threadPane }: Caller): { paneID?: string; via?: string; refused?: string } {
  const chain: ProcessEntry[] = [];
  let paneID;
  const seen = new Set();
  for (let current = table.byPid.get(pid); current && !seen.has(current.pid); current = table.byPid.get(current.ppid)) {
    if (panes.has(current.pid)) {
      paneID = panes.get(current.pid);
      break;
    }
    seen.add(current.pid);
    chain.push(current);
  }
  const shared = chain.some(isSharedCodexDaemon);
  if (shared || (!paneID && runsUnderDetachedCodex(chain))) {
    const found = threadId ? threadPane(threadId) : undefined;
    if (found) return { paneID: found, via: "codex thread" };
    return {
      refused: `This MCP server runs under Codex's shared app-server daemon, which serves the Codex of every pane that uses it${paneID ? ` (its process tree leads to pane ${paneID}, the Codex that started the daemon)` : ""}, and ${threadId ? `no pane is known to run Codex thread ${threadId}` : "Codex sent no thread id"}. Nothing was done. Pass "as" with your task name (or coordinator-<id>), or start Codex with --no-daemon.`,
    };
  }
  return paneID ? { paneID, via: "process tree" } : {};
}

// The live pane whose Codex runs the thread, by the agents hooks' state files (codex-<pane>.json
// keeps the session id, which is the thread id): one pane only, which runs a Codex on the
// shared daemon now, and whose record is no older than that Codex.
export function codexPaneOfThread(threadId: string, panes: Map<number, string>, table: ProcessTable) {
  const stateDir = agentStateDirectory();
  let names: string[] = [];
  try {
    names = fs.readdirSync(stateDir).filter(name => /^codex-%\d+\.json$/.test(name));
  } catch {
    return undefined;
  }
  const byPane = new Map([...panes].map(([pid, paneID]) => [paneID, pid]));
  const matches: string[] = [];
  for (const name of names) {
    const state = readJSON<{ externalSessionId?: string; ts?: number } | undefined>(path.join(stateDir, name), undefined);
    if (state?.externalSessionId !== threadId) continue;
    const paneID = name.slice("codex-".length, -".json".length);
    const panePid = byPane.get(paneID);
    if (!panePid) continue;
    const clients: ProcessEntry[] = [];
    const walk = (pid: number, depth: number) => {
      const entry = table.byPid.get(pid);
      if (entry && isSharedCodexClient(entry)) clients.push(entry);
      if (depth < 6) for (const child of table.children.get(pid) || []) walk(child, depth + 1);
    };
    walk(panePid, 0);
    const started = clients.map(client => Date.parse(processIdentity(client.pid)?.lstart || "") || 0);
    const recordedAt = (Number(state.ts) || 0) * 1000;
    if (clients.length > 0 && started.some(at => at <= recordedAt + 1000)) matches.push(paneID);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export function mcpPanes() {
  const output = runTMux(["list-panes", "-a", "-F", "#{pane_id}\t#{pane_pid}"]);
  if (!output) return new Map();
  return new Map(output.split(/\r?\n/).map(line => line.split("\t")).filter(([paneID]) => paneID).map(([paneID, pid]) => [Number(pid), paneID]));
}

export const MCP_AS = { type: "string", description: "Only when a call is refused for not knowing who you are: your task name, or coordinator-<id> as your instructions name it." };

export const MCP_TOOLS = [
  {
    name: "post",
    description: "Say something to the user on your page (a thread's, or the coordinator's): short, in their language. Anything they must decide on, or that changes what they get, goes in a post, never only in a report. notify (coordinator only) asks the app to notify them: waiting, done or failed.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "What the user reads, in Markdown: a command they run in a fenced block with its language; backticks only for what they would type or copy (a command, a path, an id, a version); a pull request as a link to it; repository, service and job names as plain words." },
        status: { type: "string", description: "A thread's status after this post, a few plain words (no links), e.g. \"Waiting for your OK to deploy\" or \"PR open, CI running\". Its row in the app shows it under the title." },
        notify: { type: "string", enum: ["waiting", "done", "failed"] },
        about: { type: "string", description: "Coordinator: the thread the post is about (its task), shown as a line over it that opens the thread; do not open the text with its title then. Left out, it is the one thread the text names; none for no line." },
        attach: { type: "array", items: { type: "string" }, description: "Files to attach (a plan, a report): each shows as a card under the post that opens it beside the user's page. A file you say is attached goes here, or it does not reach them. Paths to files you wrote, Markdown best." },
        as: MCP_AS,
      },
      required: ["text"],
    },
  },
  {
    name: "report",
    description: "Report your status as a worker to your coordinator: one short line that stands on its own. done and blocked change your row in the app and wake your coordinator. Progress (no state) wakes nobody. Ask the user with the ask tool (questions).",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "One short line, e.g. \"Fixed the token refresh; MR !123 is open\"." },
        state: { type: "string", enum: ["progress", "done", "blocked"], description: "progress (the default), done or blocked." },
        outputs: { type: "array", items: { type: "string" }, description: "URLs or files you produced." },
        details: { type: "string", description: "A longer write-up that goes into your report." },
        as: MCP_AS,
      },
      required: ["status"],
    },
  },
  {
    name: "ask",
    description: "Ask your coordinator a question (or, with to or project, another thread or another project) and wait for its answer, so you go on in the same turn. It gets the question whole, line breaks and all, however long. When no answer comes in time (answered: false), the question stays open and the answer arrives in your prompt later as an <agents-event> line. To ask the person you work for, give questions (or to_user with a question they must answer in words): whenever they are to decide something, and never as a question in a post. Work the answers out first: two to four, each with what it means, and your recommendation first. They press one, or write. It does not wait: end your turn, the answer comes in your prompt. A new question takes the place of your open one.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string" },
        to: { type: "string", description: "Another thread of this project, by its task name or title." },
        project: { type: "string", description: "Another project, by its name: its coordinator answers. Read `agents project look <project>` first." },
        forward: { type: "array", items: { type: "string" }, description: "With to or project: messages of the user's to pass on word for word, as send's." },
        questions: { type: "array", description: "For the person you work for: 1-4 questions they answer together.", items: { type: "object", properties: {
          question: { type: "string", description: "The one sentence that asks, at most 200 characters. What it rests on goes in background." },
          choices: { type: "array", description: "2-4 answers.", items: { type: "object", properties: { label: { type: "string", description: "A few words, at most 60 characters." }, detail: { type: "string", description: "What it means, costs or leads to, at most 140 characters." } }, required: ["label"] } },
          recommended: { type: "integer", description: "The number of the answer you recommend, from 1." },
          multi: { type: "boolean", description: "They may choose several." },
        }, required: ["question", "choices"] } },
        background: { type: "string", description: "With questions or to_user: what the decision rests on, Markdown, shown over the question. Never points at a post or your session." },
        final: { type: "boolean", description: "With questions or to_user: a yes here cannot be undone (something deleted, paid or sent to other people)." },
        withdraw: { type: "string", description: "Alone: takes back your open question to the person you work for, and says why." },
        to_user: { type: "boolean", description: "The question is for the person you work for, and they must write the answer: no choices can be named." },
        attach: { type: "array", items: { type: "string" }, description: "With questions or to_user: files to attach (the plan or proposal they decide on), shown under the question on their page. A file you say is attached goes here, or it does not reach them. Paths to files you wrote, Markdown best." },
        timeout_seconds: { type: "number", description: "How long to wait, 1-600 seconds; 50 by default." },
        as: MCP_AS,
      },
    },
  },
  {
    name: "send",
    description: "Send a message to another agent: to your coordinator (to: \"parent\"), as a coordinator to a worker by its task name, or to another thread (to) or project (project), whose agent gets it with its next turn unless it forwards the user's words. To your coordinator or your worker it always wakes the agent, at its prompt unless mode is steer. reply_to alone answers a question from anywhere (a worker with one open question for you is answered by itself); supersedes replaces your earlier message. Information that need not wake anyone is a progress report.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        to: { type: "string", description: "parent, a task name, a pane (%12) or an agent uuid." },
        project: { type: "string", description: "Instead of to: another project, by its name." },
        mode: { type: "string", enum: ["queue", "steer"], description: "queue (the default) or steer, into the agent's current turn." },
        reply_to: { type: "string", description: "The id of the question this answers." },
        supersedes: { type: "string", description: "The id of your earlier message this replaces." },
        id: { type: "string", description: "A message id of your own, which makes the send safe to repeat." },
        forward: { type: "array", items: { type: "string" }, description: "The user's own messages from the project chat, or your page, to pass on word for word, by the id=\"m-…\" of the line that brought each (or \"last\"); the thread shows them as theirs, and text is what you add." },
        as: MCP_AS,
      },
      required: ["text"],
    },
  },
  {
    name: "steps",
    description: "Your thread's list of steps, which the user sees change in place. Use it for work of several steps when you have no todo list tool of your own: give the whole list each time, with how many are done, when you start and as each step ends. Nobody is notified.",
    inputSchema: {
      type: "object",
      properties: {
        steps: { type: "array", items: { type: "string" }, description: "Every step, in order, a few words each in the user's language. Empty removes the list." },
        done: { type: "number", description: "How many of them are done, from the first; the next one is the step under way." },
        as: MCP_AS,
      },
      required: ["steps"],
    },
  },
  {
    name: "edit",
    description: "Edit one of your own earlier posts to the user in place, when it turned out wrong or needs a correction: the user sees the new text where that post was, marked edited, and nobody is notified. By default your latest post; match picks the latest that holds those words, turn one by number. A new result or question still goes in a new post, so the user sees it at the bottom. Your open question to the user is edited the same way, with match, until they answer it.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The post's whole new text." },
        match: { type: "string", description: "Words from the post to edit: the latest post that holds them, or your open question when it does." },
        turn: { type: "number", description: "Which post: 1 your first, -1 your latest, -2 the one before." },
        as: MCP_AS,
      },
      required: ["text"],
    },
  },
  {
    name: "quiet",
    description: "End a turn a wake or your coordinator's message began without a word to the user, when it needs nothing from them and did nothing they would expect to hear of (a coordinator's turn that starts a thread, takes over a handover or holds something back posts one line instead). A turn that tells the user something posts it instead, never both, and a turn the user's own message began always wants its answer. Nothing of a quiet turn shows or notifies, and a thread is not asked to post after it; after it write only \"·\" (hidden: a turn that ends with no text at all makes some agents ask again for text), and never that you stay quiet. Ending a turn with only \"·\" as its text is a quiet end by itself, without this tool.",
    inputSchema: { type: "object", properties: { as: MCP_AS } },
  },
  {
    name: "status",
    description: "List your workers (all: every task of the program) with their status, report line, latest question and queued messages. overview: instead, where each open thread stands in a few lines, grouped as the user sees them (waiting on the user, asking you, working, done, idle), with the open questions: read it before you tell the user how things stand.",
    inputSchema: { type: "object", properties: { all: { type: "boolean" }, overview: { type: "boolean" }, as: MCP_AS } },
  },
  {
    name: "delivery",
    description: "Where a message stands, by the messageId a send returned; cancel takes it back while it has not reached the agent.",
    inputSchema: { type: "object", properties: { message_id: { type: "string" }, cancel: { type: "boolean" }, as: MCP_AS }, required: ["message_id"] },
  },
];

// The app's commands as three tools, not one per command (each listed tool costs every call its
// tokens): what is open, help, and run one. They run `agents app ...` as the agent the server
// belongs to, so an agent whose shell cannot reach the app (Codex's sandbox) drives it as any
// agent does, with the same consent and the same answers.
export const MCP_APP_TOOLS = [
  {
    name: "app_ls",
    description: "What is open in Agents Next: every session, its workspaces and their panes, each with its ref (what subject and the pane argument take), kind (terminal, agent, agent-view, web, markdown, file), title, folder and agent status. `you` is your own pane, isFocused the user's focus.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "app_help",
    description: "The app's commands. Without command: every command with what it does. With a command id (pane.split): that one, with its arguments and allowed values. With a topic (open, review, surface, setting, asks, settings): that topic.",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string", description: "A command id such as pane.split or web.open, or a topic." } },
    },
  },
  {
    name: "app_run",
    description: "Run one of the app's commands (app_help lists them), as `agents app <noun> <verb>` does: it acts on your own pane unless subject names another, a command that opens a pane answers with its ref in result.newPane (and made), and one that asks the user first waits for the answer, then answers result.pending with an id if none came (read it later with command pending, args {id}). Also: open {target: file or URL}, review {cwd, base, commit}, window.snapshot, setting.<key> {value}, pending {id}, activity {limit}, surface.run {text} (types a command into a terminal pane, waits for its prompt and answers its new output), web.read {html} / web.snapshot {path} / web.console / web.eval {script} / web.picked (a web pane's page as it shows now: its text, a picture, its console, the element the user last picked in it; subject names the web pane).",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command id, e.g. pane.split, file.open, web.open, workspace.rename, surface.read, setting.appearance.mode." },
        args: { type: "object", description: "The command's arguments by name, e.g. {\"direction\": \"right\"} or {\"path\": \"README.md\"}; true and false for a bool.", additionalProperties: true },
        subject: { type: "string", description: "The pane it acts on, as app_ls lists it (local:%12 or %12); your own pane when left out." },
        wait_seconds: { type: "number", description: "For a command that asks the user first: how long to wait for the answer, 0-600 seconds; 50 by default." },
      },
      required: ["command"],
    },
  },
];

// Listed only while Agents Next's development setting collects feedback, so nobody else pays for it.
export const MCP_FEEDBACK_TOOL = {
  name: "report_feedback",
  description: "Agents Next is in development and collects feedback on its own tools: these MCP tools, the agents commands, and the skills' instructions. Use it when one of them failed, misled you or took several tries, once per problem; not to say that things went well. Name the exact tool or command and what happened; your recent failed calls are attached by themselves.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The tool or command line it is about, e.g. \"agents app open notes.md --direction left\"." },
      happened: { type: "string", description: "What you tried and what happened, concretely." },
      suggestion: { type: "string", description: "What would have helped: a clearer message, an option, a fix to the instructions." },
    },
    required: ["command", "happened"],
  },
};

export function mcpTools(env = process.env) {
  const tools = [...MCP_TOOLS, ...MCP_APP_TOOLS];
  return feedbackEnabled(env) ? [...tools, MCP_FEEDBACK_TOOL] : tools;
}

/** The command line a tool call runs, or why it is refused. `app`: one of the app's commands;
 *  `text`: it answers words, not JSON. */
interface ToolCommand { argv?: string[]; error?: string; app?: boolean; text?: boolean }

// The CLI arguments of a tool call, or a usage error.
export function mcpArguments(name: string | undefined, input: Record<string, any> | undefined): ToolCommand {
  const args = input || {};
  const text = (value: unknown) => (value === undefined || value === null ? undefined : String(value));
  switch (name) {
  case "post":
    return { argv: ["post", text(args.text) || "", ...(args.status !== undefined ? ["--status", String(args.status)] : []), ...(args.notify !== undefined ? ["--notify", String(args.notify)] : []), ...(args.about !== undefined ? ["--about", String(args.about)] : []), ...[].concat(args.attach || []).flatMap((file) => ["--attach", String(file)])] };
  case "report": {
    const argv = ["report", text(args.status) || ""];
    const state = args.state || "progress";
    if (state === "done") argv.push("--done");
    else if (state === "blocked") argv.push("--blocked");
    // ask-user, from before the ask tool's to_user.
    else if (state === "ask-user") return { argv: ["ask", "--user", text(args.status) || ""] };
    else if (state !== "progress") return { error: "state is progress, done or blocked; ask with the ask tool (to_user for the person you work for)." };
    for (const output of [].concat(args.outputs || [])) argv.push("--output", String(output));
    if (args.details !== undefined) argv.push("--details", String(args.details));
    return { argv };
  }
  case "ask": {
    const attach = [].concat(args.attach || []).flatMap((file) => ["--attach", String(file)]);
    if (args.withdraw !== undefined) return { argv: ["ask", "--withdraw", text(args.withdraw) || ""] };
    const about = [...(args.background !== undefined ? ["--background", text(args.background) || ""] : []), ...(args.final ? ["--final"] : [])];
    if (args.questions !== undefined) {
      if (args.question !== undefined || args.to !== undefined || args.project !== undefined) return { error: "questions is for the person you work for: question, to and project ask another agent. Put what it rests on in background." };
      return { argv: ["ask", "--user", "--questions", JSON.stringify(args.questions), ...about, ...attach] };
    }
    if (args.to_user) return { argv: ["ask", "--user", text(args.question) || "", ...about, ...attach] };
    if (about.length) return { error: "background and final go with a question for the person you work for (questions)." };
    if (!text(args.question)) return { error: "ask needs question (your coordinator, or to or project), or questions (the person you work for)." };
    const others = [...(args.to !== undefined ? ["--to", String(args.to)] : []), ...(args.project !== undefined ? ["--project", String(args.project)] : []), ...[].concat(args.forward || []).flatMap((id) => ["--forward", String(id)])];
    if (attach.length) return { error: "attach goes with a question for the user (questions, or to_user): your coordinator reads files by their paths, so name them in the question." };
    const argv = ["ask", text(args.question) || "", ...(others.length ? others : ["--to", "parent"])];
    if (args.timeout_seconds !== undefined) {
      const seconds = Math.round(Number(args.timeout_seconds));
      if (!(seconds >= 1 && seconds <= 600)) return { error: "timeout_seconds is 1-600." };
      argv.push("--timeout", String(seconds));
    }
    return { argv };
  }
  case "send": {
    const argv = ["send", text(args.text) || "", ...(args.to !== undefined || (args.project === undefined && args.reply_to === undefined) ? ["--to", text(args.to) || "parent"] : [])];
    for (const [key, flag] of [["project", "--project"], ["mode", "--mode"], ["reply_to", "--reply-to"], ["supersedes", "--supersedes"], ["id", "--id"]]) {
      if (args[key] !== undefined) argv.push(flag, String(args[key]));
    }
    if (args.no_wake) argv.push("--no-wake");
    for (const id of [].concat(args.forward || [])) argv.push("--forward", String(id));
    return { argv };
  }
  case "steps": {
    if (!Array.isArray(args.steps)) return { error: "steps is a list of texts." };
    // A step is never read as an option.
    const list = args.steps.map(item => (text(item) || "").replace(/^[\s-]+/, "")).filter(Boolean);
    return { argv: list.length === 0 ? ["steps", "--clear"] : ["steps", ...(args.done !== undefined ? ["--done", String(args.done)] : []), ...list] };
  }
  case "edit": {
    if (args.match !== undefined && args.turn !== undefined) return { error: "Give match or turn, not both." };
    const argv = ["edit", text(args.text) || ""];
    if (args.match !== undefined) argv.push("--match", String(args.match));
    if (args.turn !== undefined) argv.push("--turn", String(args.turn));
    return { argv };
  }
  case "quiet":
    return { argv: ["quiet"] };
  case "status":
    return { argv: ["status", ...(args.all ? ["--all"] : []), ...(args.overview ? ["--overview"] : [])] };
  case "delivery":
    return { argv: ["delivery", text(args.message_id) || "", ...(args.cancel ? ["--cancel"] : [])] };
  case "app_ls":
    return { argv: ["app", "ls"], app: true };
  case "app_help": {
    const topic = text(args.command)?.trim().replace(/^agents\s+app\s+/, "");
    return { argv: ["app", "help", ...(topic ? topic.split(/[\s.]+/).filter(Boolean).slice(0, 2) : ["commands"])], text: true };
  }
  case "app_run":
    return appRunArguments(args);
  case "report_feedback": {
    const argv = ["feedback", text(args.happened) || "", "--command", text(args.command) || ""];
    if (args.suggestion !== undefined) argv.push("--suggestion", String(args.suggestion));
    return { argv };
  }
  default:
    return { error: `Unknown tool ${name}.` };
  }
}

// Commands whose words come as a positional argument on the command line, by the argument's name.
const APP_POSITIONAL: Record<string, string> = {
  "surface.send-text": "text",
  "surface.send-key": "key",
  "surface.run": "text",
  "web.eval": "script",
  "workspace.rename": "name",
  "open": "target",
  "pending": "id",
};
// Flags that stand alone on those command lines (no value).
const APP_FLAGS: Record<string, string[]> = { "surface.send-text": ["submit"], "web.read": ["html"], "pane.new-tab": ["dry-run"], "pane.split": ["dry-run"] };

// `agents app ...` for an app_run call: {command, args, subject, wait_seconds}.
export function appRunArguments(input: Record<string, any>): ToolCommand {
  const raw = input.command === undefined || input.command === null ? "" : String(input.command).trim();
  const id = raw.replace(/^agents\s+app\s+/, "").replace(/\s+/, ".").replace(/\s+/g, "-");
  if (!/^[a-z][a-z0-9-]*(\.[a-zA-Z0-9.-]+)?$/.test(id)) return { error: "command is a command id such as pane.split (app_help lists them)." };
  if (id === "ls") return { argv: ["app", "ls"], app: true };
  if (id === "help" || id.startsWith("help.")) return { error: "Use the app_help tool for help." };
  const args = input.args && typeof input.args === "object" && !Array.isArray(input.args) ? { ...input.args } : {};
  if (input.subject !== undefined && input.subject !== null && String(input.subject).trim()) {
    const subject = String(input.subject).trim();
    if (!/^([A-Za-z0-9._-]+:)?%?\d+$/.test(subject)) return { error: `subject is a pane ref as app_ls lists it (local:%12 or %12), not '${subject}'; a workspace's commands take one of its panes.` };
    if (args.pane !== undefined && String(args.pane) !== subject) return { error: "Give the pane once: subject or args.pane." };
    args.pane = subject;
  }
  if (input.wait_seconds !== undefined) {
    const seconds = Math.round(Number(input.wait_seconds));
    if (!(seconds >= 0 && seconds <= 600)) return { error: "wait_seconds is 0-600." };
    args.wait = seconds;
  }
  let words;
  if (id === "open" || id === "review" || id === "pending" || id === "activity") words = [id];
  else if (id.startsWith("setting.")) {
    words = ["setting", id.slice("setting.".length)];
  } else if (id.includes(".")) {
    const dot = id.indexOf(".");
    words = [id.slice(0, dot), id.slice(dot + 1)];
  } else return { error: `No command '${id}': a command id is <noun>.<verb>, such as pane.split (app_help lists them).` };
  const positionalName = APP_POSITIONAL[id];
  const positional = [];
  if (positionalName) {
    const value = args[positionalName] ?? (id === "open" ? (args.path ?? args.url) : undefined);
    if (value === undefined || value === null) return { error: `${id} needs args.${positionalName}.` };
    if (id === "open") { delete args.path; delete args.url; }
    positional.push(String(value));
    delete args[positionalName];
  }
  const flags = [];
  const standalone = new Set(APP_FLAGS[id] || []);
  for (const [name, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(name)) return { error: `'${name}' is not an argument name.` };
    if (standalone.has(name)) {
      if (value === true || value === "true") flags.push(`--${name}`);
      continue;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      const textValue = typeof item === "object" ? JSON.stringify(item) : String(item);
      if (textValue.startsWith("--")) return { error: `args.${name} cannot start with --.` };
      flags.push(`--${name}`, textValue);
    }
  }
  if (positional.some(value => value.startsWith("--"))) return { error: `args.${positionalName} cannot start with --.` };
  return { argv: ["app", ...words, ...positional, ...flags], app: true };
}

export function runCLIChild(argv: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(resolve => {
    const [command, ...commandArgs] = appControlArgv();
    const child = spawn(command, [...commandArgs, ...argv, "--json"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("close", status => resolve({ status, stdout, stderr }));
  });
}

/** A tool call as the harness sends it, Codex's thread with it. */
interface ToolCall { name?: string; arguments?: Record<string, any>; _meta?: { threadId?: string; "x-codex-turn-metadata"?: { thread_id?: string } } }
/** A JSON-RPC line from the harness; one without an id is a notification. */
interface RPCRequest { id?: string | number | null; method?: string; params?: ToolCall & { protocolVersion?: string } }

export async function mcpToolCall(params: ToolCall | undefined, serverAs: string | undefined) {
  const name = params?.name;
  const input = params?.arguments || {};
  const { argv, error, app, text: answersText } = mcpArguments(name, input);
  const answer = (payload: unknown, isError: boolean) => ({ content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) });
  // A call refused here fails like a command: kept for the agent's feedback while that is collected.
  const refuse = (code: string, message: string) => {
    let failure: CommandError = { code, message };
    try {
      const invitation = recordFailure(failure, [`${name} (MCP tool)`, JSON.stringify(input)]);
      if (invitation) failure = { ...failure, feedback: invitation };
    } catch {}
    return answer({ ok: false, error: failure }, true);
  };
  if (error) return refuse("usage", error);
  const as = input.as || serverAs;
  const identity: string[] = [];
  // An app command acts as the pane the agent runs in (its own pane, and the actor the app's
  // consent goes by), which the environment names; `--pane` is what it acts on. Help needs no one.
  const appTool = app || answersText;
  let appPane;
  if (answersText) {
    // Nothing to identify.
  } else if (appTool) {
    const panes = mcpPanes();
    const table = processTable();
    const threadId = params?._meta?.threadId || params?._meta?.["x-codex-turn-metadata"]?.thread_id;
    const caller = identifyMCPCaller({ table, pid: process.pid, panes, threadId, threadPane: (id: string) => codexPaneOfThread(id, panes, table) });
    if (caller.refused) return refuse("identityUnavailable", caller.refused);
    appPane = caller.paneID;
  } else if (as && name !== "report_feedback") {
    identity.push("--as", String(as));
  } else if (name !== "report_feedback") {
    const panes = mcpPanes();
    const table = processTable();
    const threadId = params?._meta?.threadId || params?._meta?.["x-codex-turn-metadata"]?.thread_id;
    const caller = identifyMCPCaller({ table, pid: process.pid, panes, threadId, threadPane: (id: string) => codexPaneOfThread(id, panes, table) });
    if (caller.refused) return refuse("identityUnavailable", caller.refused);
    if (caller.paneID) identity.push("--pane", localPaneRef(caller.paneID)!);
  }
  // The pane named above, never one an inherited environment names: the shared daemon's is
  // another agent's.
  const env = { ...process.env };
  if (identity.length > 0 || appTool) {
    delete env.AGENTS_APP_TMUX_PANE_ID;
    delete env.AGENTS_APP_AGENT_UUID;
  }
  if (appTool) {
    // Never the user's: a user-act token the harness inherited would make the agent's command theirs.
    delete env.AGENTS_USER_ACT;
    if (appPane) env.AGENTS_APP_TMUX_PANE_ID = appPane;
  }
  const result = await runCLIChild([...argv!, ...identity], env);
  if (answersText) {
    const helpText = result.stdout.trim();
    return answer(helpText || (result.stderr || `agents exited with ${result.status}`).trim(), result.status !== 0 || !helpText);
  }
  const line = result.stdout.trim().split("\n").pop() || "";
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return answer({ ok: false, error: { code: "failed", message: (result.stderr || line || `agents exited with ${result.status}`).trim() } }, true);
  }
  // An ask whose answer did not come in time is no failure: the answer comes in the prompt.
  if (name === "ask" && result.status === ASK_TIMEOUT_STATUS) return answer({ ...parsed, ok: true, answered: false }, false);
  return answer(parsed, parsed.ok === false);
}

export async function runMCPServer(command: CommandOf<"mcp">) {
  const serverAs = command.params.as;
  const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const handle = async (message: RPCRequest) => {
    if (message.id === undefined || message.id === null) return; // A notification.
    switch (message.method) {
    case "initialize":
      return send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion || MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "agents", version: cliVersion().slice(0, 12) || "dev" },
          instructions: "Agents Next: report your status, ask your coordinator, send messages to other agents and see your workers (the same commands as `agents ...`), and drive the app with app_ls, app_help and app_run (the same commands as `agents app ...`).",
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id: message.id, result: {} });
    case "tools/list":
      return send({ jsonrpc: "2.0", id: message.id, result: { tools: mcpTools() } });
    case "tools/call":
      try {
        return send({ jsonrpc: "2.0", id: message.id, result: await mcpToolCall(message.params, serverAs) });
      } catch (error) {
        return send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: false, error: { code: "failed", message: (error as Error).message } }) }], isError: true } });
      }
    default:
      return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
    }
  };
  let buffer = "";
  const pending = new Set();
  await new Promise(resolve => {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
          continue;
        }
        const work = handle(message).finally(() => pending.delete(work));
        pending.add(work);
      }
    });
    process.stdin.on("end", resolve);
  });
  await Promise.all(pending);
  process.exit(0);
}
