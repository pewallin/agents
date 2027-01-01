// Usage text and the JSON result every command prints.

import fs from "node:fs";
import { recordFailure } from "./feedback.js";
import type { CommandError, CommandResponse } from "./types.js";

// `agents app help`: driving the app.
export function usage() {
  return [
    "Usage: agents app <command> ... --json   (every command prints one JSON line)",
    "",
    "What is open and what you can do:",
    "  agents app ls --json                         every session, workspace and pane; `you` is your own pane",
    "  agents app help [<topic>|<noun> <verb>]      ls, open, review, workspace, surface, web, panel, setting, window, asks, commands",
    "  agents app help commands                     every command the app has, with what it does",
    "  agents app <noun> <verb> [--pane <ref>] [--<argument> <value>]... --json   runs one (agents app pane close --pane %5)",
    "",
    "Common commands (act on your own pane unless --pane names another; new panes come back as result.newPane):",
    "  agents app open <file.md|file.html|url> [--direction right|down] --json",
    "  agents app review [--cwd <repo>] [--base <rev> | --commit <sha>] --json   the app's diff view of a repository's changes",
    "  agents app workspace new [--cwd <dir>] [--name <name>] --json",
    "  agents app workspace rename <name> [--pane <ref>] --json",
    "  agents app pane new-tab [--pane <ref>] --json",
    "  agents app pane split [--direction right|down] [--pane <ref>] --json",
    "  agents app surface send-text <text> --pane <ref> [--submit] --json",
    "  agents app surface send-key <key> --pane <ref> --json",
    "  agents app surface read --pane <ref> [--lines 80] --json",
    "  agents app web read --pane <ref> [--html] --json   a web pane's page: url, title, visible text (also web snapshot, web console)",
    "  agents app help settings                     every setting with its key, type, allowed values and current value",
    "  agents app setting <key> [--value <value>] --json",
    "  agents app panel show palette|switcher|open [--query <text>] [--activate] --json",
    "  agents app panel hide --json",
    "  agents app snapshot [--path window.png] [--window panel|settings] --json",
    "  agents app resize --width 1400 --height 900 --json",
    "  agents app identify --json / capabilities --json / context --json (context: the user's focused pane)",
    "",
    "Some commands ask the user first (closing or showing a pane you did not open, typing into another agent's",
    "pane, changing a setting): they wait up to --wait 50 seconds for the answer, then say result.pending.",
    "  agents app pending <id> [--wait <seconds>] --json   how an ask stands; the command ran once it is allowed",
    "  agents app activity [--limit <n>] --json            what agents ran through the app (--json: whole entries)",
    "",
    "An agent's own work and its threads (post, report, ask, send, spawn, ...) are `agents <verb>`: agents --help.",
  ].join("\n");
}

// What an agent runs for its own work and its threads: `agents <verb>`, for `agents --help` and
// `agents <verb> --help` (only that verb's lines).
const AGENT_USAGE = [
  "  agents post <text> [--status <short status>] [--notify waiting|done|failed] [--about <thread>|none] [--attach <file>]... | --file <file> --json   (what the user reads, on your page)",
  "  agents report <one-line status> [--done|--blocked] [--output <url|file>]... [--details-file <file>] --json   (to your coordinator; no flag: progress, wakes nobody)",
  "  agents ask <question> | --file <file> [--to parent] [--timeout 50] --json   (asks your coordinator and waits for its answer)",
  "  agents ask <question> --to <task>|--project <project> [--forward <user-message-id>|last]... [--timeout 50] --json   (asks another thread, or another project's coordinator, and waits for its answer)",
  "  agents ask --user <question> [--choice \"<label>: <what it means>\"]... [--recommend <n>] [--background <text> | --background-file <file>] [--final] [--attach <file>]... --json   (a question for the user, with 2-4 answers to press; --final: a yes cannot be undone; end your turn, the answer comes in your prompt)",
  "  agents ask --user --questions <file.json> [--background <text>] [--attach <file>]... --json   (up to 4 questions at once: [{ question, choices: [{ label, detail }], recommended }])",
  "  agents ask --withdraw <why> --json   (takes back your open question to the user)",
  "  agents send <text> --to <task>|--project <project> [--forward <user-message-id>|last]... --json   (from a thread to another, or to another project: goes with its agent's next turn; the user's own words, forwarded, start one)",
  "  agents send <answer> --reply-to <question-id> --json   (finds whoever asked, also in another project)",
  "  agents send <text> | --file <file> --to parent|<task>|<pane-ref>|<agent uuid> [--mode queue|steer] [--id <message-id>] [--reply-to <message-id>] [--supersedes <message-id>] [--forward <user-message-id>|last]... --json   (always wakes the agent; --forward carries the user's own messages from the project chat, word for word)",
  "  agents steps <step>... [--done <n>] | --clear --json   (your thread's list of steps, whole each time, when you have no todo list of your own)",
  "  agents edit <new text>|--file <f> [--match <words>|--turn <n>] --json   (edit one of your earlier posts, or your open question, to the user in place)",
  "  agents quiet --json   (this turn, which a wake or your coordinator began, ends without a word to the user; a thread is not asked to post after it)",
  "  agents notify <line> [--why waiting|done|failed] --json   (coordinator: this turn notifies the user with the line)",
  "  agents resolve <task>... [--done <what it delivered> | --dropped <why> | --replaced-by <task>] [--program <dir>] --json   (ends a thread: a done one as done, one whose goal is met but unreported with --done, an unfinished one only dropped or replaced)",
  "  agents status [--all] --json",
  "  agents wait [<task>...] [--until all|any] [--timeout 1800] --json",
  "  agents spawn <brief> | --brief <brief> | --file <file> [--task <name>] --title <the user's words> [--parent <pane-ref>|--no-parent] [--placement auto|split|tab] [--axis horizontal|vertical] [--pane <pane-ref>] [--into <pane-ref>] [--cwd <dir>] [--profile <id>] [--model <model>] [--language <name>] [--launch-command <cmd>] [--program <dir>] [--startup-wait <seconds>] [--approved] [--dry-run] --json",
  "  agents respawn <task> [--why <why>] [--title <title>] [--replace|--into <pane-ref>] [--profile <id>] [--model <model>] [--launch-command <cmd>] [--startup-wait <seconds>] --json",
  "  agents remind <text> --in 20m|--at 14:30 --json",
  "  agents serve <command> [--name <service>] [--port <n>] [--cwd <dir>] [--wait <seconds>] --json   (a server or watch command, in a tab the user can open behind your pane or page; one that already runs is reused)",
  "  agents serve --list | --log <name> [--lines 80] | --stop <name> [--force] --json   (--stop leaves one that is in use running, and says so)",
  "  agents watch --cmd <shell command> | --poll <shell command> [--every 60] [--until success|change] [--timeout 24h] [<label>] --json",
  "  agents watch --list | --cancel <id> --json",
  "  agents close <task>... | --done --json   (a done thread you close stays ready for review; an unfinished one stays open, stopped)",
  "  agents reopen <task> [<why>] [--title <title>] [--program <dir>] [--pane <pane-ref>] [--dry-run] --json   (a done thread says it was reopened and why)",
  "  agents title <task> <title> [--program <dir>] --json   (names a thread in the user's words: verb first, 3-6 words)",
  "  agents name <name> [--program <dir>] --json   (renames the project, when the user asks for it: its name is theirs)",
  "  agents language <name> --json   (coordinator: the language the user writes in, kept by the project)",
  "  agents memory add <title> --type decision|rule|routine|trap|reference --summary <when it matters> --text <what holds>|--file <f> [--why <why>] [--how <how to apply it>] [--source message:<id>|message:last|thread:<task>|file:<path>]... [--approved user] [--replaces <name>] --json   (a lasting fact of the project: memory/<name>.md and its line in MEMORY.md)",
  "  agents memory replace <name> [--text|--file|--summary|--title|--type ...] | drop <name> --why <why> | list [--all] | check  [--program <dir>] --json   (change what one says, take one out that no longer holds, see them, find dead links)",
  "  agents delivery <message-id> [--cancel | --deliver-now] --json   (--deliver-now types a held message in now, unless the user is writing there)",
  "  agents pane <%N> [--program <dir>] --json   (which thread a pane the user names is, or that it is none)",
  "  agents feedback <what happened> --command <command or tool> [--suggestion <text>] --json   (only while Agents Next's development setting collects feedback on its tools)",
  "  agents mcp [--as <task|coordinator-<id>>]   (the agents MCP server: post, report, ask, send and more as tools over stdio)",
];

export function agentUsage(verb = "") {
  const lines = verb ? AGENT_USAGE.filter(line => line.startsWith(`  agents ${verb} `)) : AGENT_USAGE;
  return [
    "Usage: agents <verb> ... --json   (an agent's own work and its threads; every command prints one JSON line)",
    ...(lines.length ? lines : AGENT_USAGE),
    "  (they find the agent that runs them by its process tree; --as <task|coordinator-<id>> names it where they cannot)",
  ].join("\n");
}

// The command line being run (after `app`), for the failure an agent may give feedback on.
let commandArgv: string[] = [];
export function setCommandArgv(argv: string[]) {
  commandArgv = argv;
}

// A failed call of an agent, while the development setting collects feedback: kept for its
// feedback, and its answer invites some. Nothing about it may keep the failure from its answer.
function withFeedbackInvitation(error: CommandError) {
  try {
    const invitation = recordFailure(error, commandArgv);
    return invitation ? { ...error, feedback: invitation } : error;
  } catch {
    return error;
  }
}

// Set once a spawn has a pane: every later failure names that pane and how to finish the spawn in it.
export let failureContext: Record<string, unknown> | undefined;
export function setFailureContext(value: Record<string, unknown> | undefined) {
  failureContext = value;
}

// Every result, success or failure, is one JSON line on stdout; the exit status tells them apart.
export function fail(status: number, code: string, message: string, details?: Record<string, unknown>): never {
  const payload = { ok: false, error: withFeedbackInvitation({ code, message, ...failureContext, ...details }) };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(status);
}

/** Writes the whole text before going on. process.stdout may keep what a pipe has no room for, and
 *  process.exit drops that: a long answer (every item of a source) was cut at 64 KB. */
function writeAll(text: string) {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length;) {
    try {
      at += fs.writeSync(1, bytes, at);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Its reader is gone.
      if (code === "EPIPE") return;
      if (code !== "EAGAIN") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

export function outputResponse(response: CommandResponse): never {
  if (response.ok === false && response.error) response = { ...response, error: withFeedbackInvitation(response.error) };
  writeAll(`${JSON.stringify(response)}\n`);
  process.exit(response.ok === false ? 1 : 0);
}
