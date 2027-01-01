// Parsing a command line into the command to run.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { helpTopics } from "./app-commands.js";
import { MESSAGE_ID_PATTERN } from "./delivery.js";
import { agentUsage, fail, usage } from "./output.js";
import { AGENT_VERBS, appCommandIDs, appNouns, CLI_COMMANDS, isMemoryAction, nearestAppCommand, nearestVerb, unknownCommand } from "./verbs.js";
import type { MemoryAction } from "./verbs.js";
import type { AgentCommand, CommandOf, CommandParams } from "./types.js";

// Flags that never take a value, wherever they stand: `--approved "<brief>"` keeps its brief, `--user
// "<question>"` its question.
export const VALUELESS_OPTIONS = new Set(["approved", "user", "final"]);

export function parseOptions(tokens: string[], booleanOptions = new Set(), repeatableOptions = new Set()) {
  const positional: string[] = [];
  const params: CommandParams = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--json") {
      continue;
    }
    if (token === "--help" || token === "-h") {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    }
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }

    const name = token.slice(2);
    if (!name) {
      fail(64, "usage", usage());
    }
    const next = tokens[index + 1];
    if (booleanOptions.has(name) && (next === undefined || next.startsWith("--") || VALUELESS_OPTIONS.has(name))) {
      params[name] = true;
      continue;
    }
    if (next === undefined || next.startsWith("--")) {
      fail(64, "usage", `Missing value for --${name}.`);
    }
    params[name] = repeatableOptions.has(name) ? [...(params[name] || []), next] : next;
    index += 1;
  }
  return { positional, params };
}

// The text of an agent's verb (a post, a question, a brief): its words, or the file that holds them
// (`--file <file>`, which no shell quotes away), once. `named` is the option a verb's docs call its
// text by: a coordinator's guide calls the spawn text the brief, and `agents spawn --brief "<…>"`
// was refused as having no prompt (Peter's work computer, 2026-12-14), as `agents ask --user --file
// <file>` was as having no question. Answers undefined when none is given.
export function verbText(verb: string, positional: string[], params: CommandParams, named?: string) {
  // A brief's file by its name (--brief-file), as agents write it: the same as --file (Copilot
  // tried it on Peter's work Mac and got "needs the brief" though it had given one, 2026-12-17/18).
  if (named && params[`${named}-file`] !== undefined) {
    if (params.file !== undefined) fail(64, "usage", `agents ${verb} takes its text once: --file or --${named}-file, not both.`);
    params.file = params[`${named}-file`];
    delete params[`${named}-file`];
  }
  const given = [
    positional.length > 0 ? "words" : undefined,
    params.file !== undefined ? "--file" : undefined,
    named && params[named] !== undefined ? `--${named}` : undefined,
  ].filter(Boolean);
  if (given.length > 1) fail(64, "usage", `agents ${verb} takes its text once: as words${named ? `, --${named} <text>` : ""} or --file <file>, not ${given.join(" and ")}.`);
  if (params.file !== undefined) {
    const file = String(params.file);
    delete params.file;
    try { return fs.readFileSync(path.resolve(file), "utf8"); } catch { fail(2, "fileUnavailable", `Could not read ${file}.`); }
  }
  if (named && params[named] !== undefined) {
    const text = params[named];
    delete params[named];
    return text === true ? undefined : String(text);
  }
  return positional.length > 0 ? positional.join(" ") : undefined;
}

export function rejectExtraArguments(commandName: string, tokens: string[]) {
  const { positional, params } = parseOptions(tokens);
  if (positional.length > 0 || Object.keys(params).length > 0) {
    fail(64, "usage", `${commandName} does not accept additional arguments.`);
  }
}

// `help [<topic>|<noun> <verb>]`, or --help after a command: help for that command alone.
function helpRequest(argv: string[]): CommandOf<"help"> | undefined {
  if (argv[0] === "help") return { kind: "help", topic: argv.slice(1).filter(token => !token.startsWith("-")).join(".") || undefined };
  if (!argv.includes("--help") && !argv.includes("-h")) return undefined;
  const words = argv.filter(token => !token.startsWith("-"));
  if (words[0] === "agent") return { kind: "help", topic: `agent:${words[1] ?? ""}` };
  // A command of its own topic (pane split, surface send-text) has its topic's help.
  return { kind: "help", topic: helpTopics().includes(words[0]) ? words[0] : words.slice(0, 2).join(".") };
}

// Quote a word for a shell command line an agent can paste back.
function shellWord(word: string) {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${String(word).replace(/'/g, "'\\''")}'`;
}
function commandLine(words: string[]) {
  return words.map(shellWord).join(" ");
}

// The command an agent's verb runs since the commands moved (`agents post`, was `agents app agent
// post`), for an `agents app ...` command line that names an old form; undefined for any other.
// The old forms are not kept: they answer `moved` with the new form to run (no compatibility).
export function movedAppCommand(argv: string[]): { try: string; message: string } | undefined {
  const [command, subcommand, ...rest] = argv;
  const words = argv.filter(token => token !== "--json");
  const moved = (form: string[], why: string) => ({ try: commandLine(form), message: `${why} Run: ${commandLine(form)}` });
  if (command === "agent" && subcommand) return moved(["agents", ...words.slice(1)], `\`agents app agent ${subcommand}\` is now \`agents ${subcommand}\`.`);
  if (command === "agent") return moved(["agents", "--help"], "The agent commands are now `agents <verb>`.");
  if (command === "feedback" || command === "mcp") return moved(["agents", ...words], `\`agents app ${command}\` is now \`agents ${command}\`.`);
  if (command === "controls" && subcommand === "invoke" && rest[0]?.includes(".")) {
    const [id, ...params] = words.slice(2);
    const dot = id.indexOf(".");
    return moved(["agents", "app", id.slice(0, dot), id.slice(dot + 1), ...params], "Controls are commands now: `agents app <noun> <verb>`.");
  }
  if (command === "controls") return moved(["agents", "app", "help", "commands"], "Controls are commands now: `agents app help commands` lists them.");
  if (command === "settings" && subcommand === "set") return moved(["agents", "app", "setting", rest[0] ?? "<key>", "--value", rest[1] ?? "<value>"], "Settings are `agents app setting <key> [--value <value>]` now.");
  if (command === "settings") return moved(rest[0] ? ["agents", "app", "setting", rest[0]] : ["agents", "app", "help", "settings"], "Settings are `agents app setting <key> [--value <value>]` now.");
  if (command === "project") return moved(["agents", ...words], `\`agents app project\` is now \`agents project\`.`);
  // `agents app app surface read`: one `app` too many (an agent that ran agents-app-control with it).
  // `agents app app welcome` is the app's own command `app.welcome`, which says `app` twice.
  if (command === "app" && subcommand && !appCommandIDs().has(`app.${subcommand}`)) {
    const inner = movedAppCommand(argv.slice(1));
    return inner ? { ...inner, message: `\`agents app\` is said once. ${inner.message}` } : moved(["agents", ...words], "`agents app` is said once.");
  }
  // A command of the CLI's own, not the app's (`agents app session-log`): it runs as `agents <command>`.
  if ((AGENT_VERBS.has(command) || CLI_COMMANDS.has(command)) && !appNouns().has(command)) {
    return moved(["agents", ...words], `\`${command}\` is not a command of the app: it is \`agents ${command}\`.`);
  }
  const renamed = RENAMED_COMMANDS[`${command} ${subcommand}`];
  if (renamed) return moved(["agents", "app", ...renamed.split(" "), ...words.slice(2)], `\`agents app ${command} ${subcommand}\` is \`agents app ${renamed}\` now.`);
  return undefined;
}

// The app's commands that took the catalog's names (contracts/commands.json), by their old form.
const RENAMED_COMMANDS: Record<string, string> = {
  "workspace tab": "pane new-tab",
  "workspace split": "pane split",
  "workspace create-local-tab": "pane new-tab",
  "workspace split-active-pane": "pane split",
  "workspace select-next-local-tab": "pane next-tab",
  "workspace select-previous-local-tab": "pane previous-tab",
  "workspace open-markdown-preview": "file open",
  "workspace open-file-preview": "file open",
  "workspace open-web-page": "web open",
  "workspace create": "workspace new",
  "pane set-terminal-background": "pane terminal-background",
  "pane toggle-zoom": "pane zoom",
  "app show-welcome": "app welcome",
  "surface read-text": "surface read",
};

export function parseCommand(argv: string[]): AgentCommand {
  const [command, subcommand, ...rest] = argv;
  if (!command) {
    process.stdout.write(`${usage()}\n`);
    process.exit(64);
  }
  const help = helpRequest(argv);
  if (help) return help;

  if (command === "agent" && subcommand === "feedback") {
    const { positional, params } = parseOptions(rest);
    return { kind: "feedback", happened: positional.join(" "), params };
  }

  // `pending <id> [--wait <seconds>]`: how an agent's ask of the user stands (consent, M5).
  if (command === "pending") {
    const { positional, params } = parseOptions([subcommand, ...rest].filter(token => token !== undefined));
    const extra = Object.keys(params).filter(name => name !== "wait");
    if (positional.length !== 1 || extra.length > 0) fail(64, "usage", "pending takes the id a pending answer gave, and optionally --wait <seconds>: agents app pending ask-1a2b3c4d.");
    return { kind: "pending", ask: positional[0], params };
  }

  // `activity [--json] [--limit <n>]`: what agents ran through the app (M6).
  if (command === "activity") {
    // `--json` (which every command takes) gives the entries whole; without it, one line each.
    const { positional, params } = parseOptions([subcommand, ...rest].filter(token => token !== undefined));
    const extra = Object.keys(params).filter(name => name !== "limit");
    const limit = params.limit === undefined ? undefined : Number(params.limit);
    if (positional.length > 0 || extra.length > 0 || (limit !== undefined && !(Number.isInteger(limit) && limit > 0))) {
      fail(64, "usage", "activity takes --json and --limit <n>: agents app activity --json.");
    }
    return { kind: "activity", params: { json: argv.includes("--json"), ...(limit ? { limit } : {}) } };
  }

  if (command === "ls") {
    rejectExtraArguments("ls", [subcommand, ...rest].filter(Boolean));
    return { kind: "ls" };
  }

  if (command === "open") {
    const { positional, params } = parseOptions([subcommand, ...rest].filter(token => token !== undefined));
    if (positional.length !== 1) fail(64, "usage", "open takes one file or URL: agents app open README.md --direction right.");
    const target = positional[0];
    const isURL = /^[a-z][a-z0-9+.-]*:/i.test(target) && !/^[a-z]:\\/i.test(target) || /^localhost(:\d+)?(\/|$)/.test(target);
    return isURL
      ? { kind: "invoke", controlID: "web.open", params: { ...params, url: target } }
      : { kind: "invoke", controlID: "file.open", params: { ...params, path: target } };
  }

  if (command === "review") {
    const { positional, params } = parseOptions([subcommand, ...rest].filter(token => token !== undefined), new Set(), new Set(["path"]));
    if (positional.length > 0) fail(64, "usage", "review takes options only: agents app review [--cwd <repo>] [--base <rev> | --commit <sha>].");
    return { kind: "review", params };
  }

  if (command === "workspace" && subcommand === "new") {
    const { positional, params } = parseOptions(rest);
    if (positional.length > 0) fail(64, "usage", "workspace new takes --cwd <dir> and --name <name>, not positional arguments.");
    return { kind: "workspace-new", params };
  }

  if (command === "workspace" && subcommand === "rename") {
    const { positional, params } = parseOptions(rest);
    if (positional.length !== 1) fail(64, "usage", "workspace rename takes the new name: agents app workspace rename \"Shop work\".");
    return { kind: "invoke", controlID: "workspace.rename", params: { ...params, name: positional[0] } };
  }

  if (command === "panel" && subcommand === "hide") {
    rejectExtraArguments("panel hide", rest);
    return { kind: "socket", method: "panel.hide", params: {} };
  }

  if (command === "identify") {
    rejectExtraArguments("identify", [subcommand, ...rest].filter(Boolean));
    return { kind: "socket", method: "app.identify", params: {} };
  }
  if (command === "capabilities") {
    rejectExtraArguments("capabilities", [subcommand, ...rest].filter(Boolean));
    return { kind: "socket", method: "app.capabilities", params: {} };
  }
  if (command === "context") {
    rejectExtraArguments("context", [subcommand, ...rest].filter(Boolean));
    return { kind: "socket", method: "app.context", params: {} };
  }

  if (command === "surface" && subcommand === "send-text") {
    const { positional, params } = parseOptions(rest, new Set(["submit"]));
    const text = positional[0];
    if (text === undefined) {
      fail(64, "usage", "surface send-text requires text.");
    }
    if (positional.length > 1) {
      fail(64, "usage", "surface send-text accepts exactly one text argument.");
    }
    if (params.submit === true) params.submit = "true";
    return { kind: "invoke", controlID: "surface.send-text", params: { ...params, text } };
  }

  if (command === "surface" && subcommand === "send-key") {
    const { positional, params } = parseOptions(rest);
    const key = positional[0];
    if (!key) {
      fail(64, "usage", "surface send-key requires a key.");
    }
    if (positional.length > 1) {
      fail(64, "usage", "surface send-key accepts exactly one key.");
    }
    return { kind: "invoke", controlID: "surface.send-key", params: { ...params, key } };
  }

  // `surface run <command> --pane <ref> [--timeout <seconds>]`: type a command at a shell's prompt,
  // wait for the prompt, answer what it wrote.
  if (command === "surface" && subcommand === "run") {
    const { positional, params } = parseOptions(rest);
    if (positional.length !== 1) fail(64, "usage", "surface run takes one command line, quoted: agents app surface run \"npm test\" --pane %12.");
    const extra = Object.keys(params).filter(name => !["pane", "timeout", "wait"].includes(name));
    if (extra.length > 0) fail(64, "usage", `surface run takes --pane, --timeout and --wait, not --${extra[0]}.`);
    return { kind: "surface-run", params: { ...params, text: positional[0] } };
  }

  // What an agent sees of a web pane's page (WebPageControls in the app).
  if (command === "web" && ["read", "snapshot", "console", "eval"].includes(subcommand)) {
    const { positional, params } = parseOptions(rest, new Set(["html"]));
    const allowed = { read: ["pane", "html", "max"], snapshot: ["pane", "path"], console: ["pane", "limit"], eval: ["pane", "file", "script", "wait"] }[subcommand]!;
    const extra = Object.keys(params).filter(name => !allowed.includes(name));
    if (extra.length > 0) fail(64, "usage", `web ${subcommand} takes ${allowed.map(name => `--${name}`).join(", ")}, not --${extra[0]}.`);
    if (subcommand === "eval") {
      const script = params.file !== undefined ? fs.readFileSync(params.file, "utf8") : params.script ?? positional.join(" ");
      delete params.file;
      if (!String(script || "").trim()) fail(64, "usage", "web eval needs the script: agents app web eval \"return document.title\" --pane %12, or --file <file.js>.");
      return { kind: "invoke", controlID: "web.eval", params: { ...params, script } };
    }
    if (positional.length > 0) fail(64, "usage", `web ${subcommand} takes options only: agents app help web.`);
    if (params.html === true) params.html = "true";
    if (subcommand === "snapshot") {
      // The app writes the file, so it needs a path that does not depend on this process's cwd.
      params.path = params.path ? path.resolve(params.path) : path.join(os.tmpdir(), `agents-next-page-${Date.now()}.png`);
    }
    return { kind: "invoke", controlID: `web.${subcommand}`, params };
  }

  if (command === "surface" && subcommand === "read") {
    const { positional, params } = parseOptions(rest);
    if (positional.length > 0) {
      fail(64, "usage", "surface read does not accept positional arguments.");
    }
    return { kind: "invoke", controlID: "surface.read", params };
  }

  if (command === "panel" && subcommand === "show") {
    const { positional, params } = parseOptions(rest, new Set(["activate"]));
    if (positional.length !== 1 || !["palette", "switcher", "open"].includes(positional[0])) {
      fail(64, "usage", "panel show takes palette, switcher or open (quick open), and optionally --query <text> and --activate.");
    }
    return {
      kind: "socket",
      method: "panel.show",
      params: { name: positional[0], query: params.query || "", activate: params.activate === true },
    };
  }

  // `setting [<key>] [--value <value>]`: every setting, one, or a new value for one. The app reads
  // the value in the setting's own type ("true", "14", "light").
  if (command === "setting") {
    const { positional, params } = parseOptions([subcommand, ...rest].filter(token => token !== undefined));
    const extra = Object.keys(params).filter(name => name !== "value" && name !== "wait");
    if (positional.length > 1 || extra.length > 0 || (params.value !== undefined && positional.length === 0)) {
      fail(64, "usage", "setting takes a setting key and, to change it, --value <value> (and --wait <seconds> for the user's yes): agents app setting terminal.theme --value light.");
    }
    if (params.value !== undefined) return { kind: "socket", method: "settings.set", params: { key: positional[0], value: params.value }, ...(params.wait !== undefined ? { wait: params.wait } : {}) };
    return { kind: "socket", method: "settings.get", params: positional.length ? { key: positional[0] } : {} };
  }

  // The window commands agents reach for most, also without their noun.
  if (command === "snapshot" || command === "resize") {
    return parseCommand(["window", ...argv]);
  }

  if (command === "window" && subcommand === "snapshot") {
    const { positional, params } = parseOptions(rest);
    if (positional.length > 0) {
      fail(64, "usage", "window snapshot does not accept positional arguments.");
    }
    // The app writes the file, so it needs a path that does not depend on this process's cwd.
    const snapshotPath = params.path
      ? path.resolve(params.path)
      : path.join(os.tmpdir(), `agents-next-window-${Date.now()}.png`);
    return { kind: "socket", method: "window.snapshot", params: { ...params, path: snapshotPath } };
  }

  if (command === "window" && subcommand === "resize") {
    const { positional, params } = parseOptions(rest);
    const width = Number(params.width);
    const height = Number(params.height);
    if (positional.length > 0 || !Number.isFinite(width) || !Number.isFinite(height)) {
      fail(64, "usage", "window resize requires --width and --height in points.");
    }
    return { kind: "socket", method: "window.resize", params: { width, height } };
  }

  if (command === "pane" && subcommand === "new-tab") {
    const { positional, params } = parseOptions(rest, new Set(["dry-run"]));
    if (positional.length > 0) {
      fail(64, "usage", "pane new-tab does not accept positional arguments.");
    }
    return { kind: "workspace-placement", placement: "tab", params };
  }

  if (command === "pane" && subcommand === "split") {
    const { positional, params } = parseOptions(rest, new Set(["dry-run"]));
    if (positional.length > 0) {
      fail(64, "usage", "pane split does not accept positional arguments.");
    }
    if (params.direction !== undefined) {
      const axis = ({ right: "horizontal", down: "vertical" } as Record<string, string>)[String(params.direction).toLowerCase()];
      if (!axis) fail(64, "usage", `--direction is right or down; got '${params.direction}'.`);
      delete params.direction;
      params.axis = axis;
    }
    return { kind: "workspace-placement", placement: "split", params };
  }

  if (command === "agent" && subcommand === "spawn") {
    const { positional, params } = parseOptions(rest, new Set(["dry-run", "no-parent", "approved"]));
    const prompt = verbText("spawn", positional, params, "brief");
    if (!prompt?.trim()) {
      fail(64, "usage", "agents spawn needs the brief: agents spawn \"<brief>\" --title \"<title>\", or --brief \"<brief>\", or --file <file>.");
    }
    return { kind: "agent-spawn", prompt, params };
  }

  if (command === "agent" && subcommand === "respawn") {
    const { positional, params } = parseOptions(rest, new Set(["dry-run", "replace"]));
    if (positional.length !== 1) {
      fail(64, "usage", "agents respawn requires exactly one task name.");
    }
    return { kind: "agent-respawn", task: positional[0], params };
  }

  if (command === "agent" && subcommand === "report") {
    const { positional, params } = parseOptions(rest, new Set(["done", "blocked"]), new Set(["output"]));
    if (params.attach !== undefined) fail(64, "usage", "agents report goes to your coordinator and attaches nothing the user sees: attach a file to a post (agents post \"<text>\" --attach <file>) or a question (agents ask --user \"<question>\" --attach <file>), or name it in the report with --output <file>.");
    return { kind: "agent-report", text: positional.join(" "), params };
  }

  if (command === "agent" && subcommand === "ask") {
    const { positional, params } = parseOptions(rest, new Set(["user", "final"]), new Set(["attach", "forward", "choice"]));
    if (params.withdraw !== undefined) {
      if (positional.length > 0 || ["to", "project", "forward", "timeout", "file", "attach", "choice", "recommend", "final", "questions", "background", "background-file"].some((flag) => params[flag] !== undefined)) fail(64, "usage", "agents ask --withdraw \"<why>\" takes back your open question to the user, and nothing else.");
      if (params.withdraw === true || !String(params.withdraw).trim()) fail(64, "usage", "agents ask --withdraw needs why, as the user reads it: agents ask --withdraw \"<why>\".");
      return { kind: "agent-ask", text: "", params };
    }
    const toChoose = ["choice", "recommend", "final", "questions", "background", "background-file"].filter((flag) => params[flag] !== undefined);
    if (toChoose.length && !params.user) fail(64, "usage", `agents ask --${toChoose[0]} goes with a question for the user (--user).`);
    if (params.questions !== undefined && (positional.length || params.file !== undefined || params.choice !== undefined || params.recommend !== undefined)) fail(64, "usage", "agents ask --questions holds every question with its choices: no question, --file, --choice or --recommend beside it.");
    // Several questions have their sentences in --questions: there is no text of its own.
    const text = params.questions !== undefined ? "questions" : verbText("ask", positional, params);
    // A file goes with a question for the user, shown under it on the page; never dropped unsaid
    // (Peter, 2026-12-19: "the document is attached" in a question that carried none).
    if (params.attach !== undefined && !params.user) {
      fail(64, "usage", "agents ask --attach goes with a question for the user (--user): your coordinator reads files by their paths, so name them in the question.");
    }
    if (!text?.trim()) fail(64, "usage", "agents ask needs the question: agents ask [--user] \"<question>\" [--choice \"<label>: <what it means>\"]... [--attach <file>]..., or --file <file>.");
    if (params.user && ["to", "project", "timeout", "forward"].some((flag) => params[flag] !== undefined)) {
      fail(64, "usage", "agents ask --user asks the user and does not wait: it takes no --to, --project, --forward or --timeout.");
    }
    if (params.forward !== undefined && params.project === undefined && [undefined, "parent"].includes(params.to)) {
      fail(64, "usage", "agents ask --forward passes the user's words to another thread (--to <task>) or project (--project <project>); your coordinator has them.");
    }
    return { kind: "agent-ask", text, params };
  }

  if (command === "agent" && subcommand === "status") {
    const { positional, params } = parseOptions(rest, new Set(["all", "overview"]));
    if (positional.length > 0) {
      fail(64, "usage", "agents status does not accept positional arguments.");
    }
    return { kind: "agent-status", params };
  }

  if (command === "agent" && subcommand === "wait") {
    const { positional, params } = parseOptions(rest);
    return { kind: "agent-wait", tasks: positional, params };
  }

  if (command === "agent" && subcommand === "close") {
    const { positional, params } = parseOptions(rest, new Set(["done"]));
    if (positional.length === 0 && !params.done) {
      fail(64, "usage", "agents close requires task names or --done.");
    }
    return { kind: "agent-close", tasks: positional, params };
  }

  if (command === "agent" && subcommand === "resolve") {
    const { positional, params } = parseOptions(rest);
    if (positional.length === 0) fail(64, "usage", "agents resolve requires task names.");
    const ways = ["done", "dropped", "replaced-by"].filter(name => params[name] !== undefined);
    if (ways.length > 1) fail(64, "usage", "agents resolve takes one of --done, --dropped or --replaced-by.");
    if (params.done !== undefined && (typeof params.done !== "string" || !params.done.trim())) fail(64, "usage", "agents resolve --done takes a line on what the thread delivered.");
    // An option it does not know is refused, never passed over: `--propose "<why>"` (gone since the
    // coordinator resolves a thread itself) would otherwise resolve the thread as done.
    const unknown = Object.keys(params).filter(name => !["done", "dropped", "replaced-by", "program", "as", "pane"].includes(name));
    if (unknown.length) fail(64, "usage", `agents resolve takes no --${unknown[0]}: a done thread resolves as done (agents resolve <task>), one whose goal is met without its report with --done "<what it delivered>", an unfinished one with --dropped "<why>" or --replaced-by <task>.`);
    return { kind: "agent-resolve", tasks: positional, params };
  }

  if (command === "agent" && subcommand === "serve") {
    const { positional, params } = parseOptions(rest, new Set(["list", "force"]));
    const unknown = Object.keys(params).filter(name => !["name", "port", "cwd", "wait", "list", "log", "lines", "stop", "force", "as", "pane"].includes(name));
    if (unknown.length) fail(64, "usage", `agents serve takes no --${unknown[0]}.\n${agentUsage("serve")}`);
    const ways = [positional.length > 0, params.list, params.log, params.stop].filter(way => way !== undefined && way !== false);
    if (ways.length !== 1) fail(64, "usage", agentUsage("serve"));
    if (positional.length > 1) fail(64, "usage", "agents serve takes one command line, quoted: agents serve \"npm run dev\" --name web.");
    const text = positional[0] ?? "";
    if (text.includes("\n")) fail(64, "usage", "agents serve takes one command line; join several with && or put them in a script.");
    if (params.port !== undefined && !(Number(params.port) > 0 && Number(params.port) < 65536)) fail(64, "usage", `--port is a port number; got '${params.port}'.`);
    return { kind: "agent-serve", text, params };
  }

  if (command === "agent" && subcommand === "notify") {
    const { positional, params } = parseOptions(rest);
    if (positional.length === 0) fail(64, "usage", "agents notify needs the line the user reads: agents notify \"<line>\" [--why waiting|done|failed].");
    return { kind: "agent-notify", text: positional.join(" "), params };
  }

  if (command === "agent" && subcommand === "post") {
    const { positional, params } = parseOptions(rest, new Set(), new Set(["attach"]));
    const text = verbText("post", positional, params) || "";
    if (!text.trim()) fail(64, "usage", "agents post needs what the user reads: agents post \"<text>\" [--status \"<short status>\"] [--notify waiting|done|failed] [--about <thread>] [--attach <file>]..., or --file <file>.");
    return { kind: "agent-post", text, params };
  }

  if (command === "agent" && subcommand === "quiet") {
    const { positional, params } = parseOptions(rest);
    if (positional.length > 0) fail(64, "usage", "agents quiet takes no text: a quiet turn says nothing to the user.");
    return { kind: "agent-quiet", params };
  }

  if (command === "agent" && subcommand === "language") {
    const { positional, params } = parseOptions(rest);
    if (positional.length === 0) fail(64, "usage", "agents language needs the user's language, e.g. agents language Swedish.");
    return { kind: "agent-language", language: positional.join(" "), params };
  }

  if (command === "agent" && subcommand === "memory") {
    const { positional: [action, ...words], params } = parseOptions(rest, new Set(["all"]), new Set(["source"]));
    if (!isMemoryAction(action)) fail(64, "usage", agentUsage("memory"));
    const known = ({ add: ["type", "summary", "text", "file", "why", "how", "source", "approved", "replaces"], replace: ["title", "type", "summary", "text", "file", "why", "how", "source", "approved"], drop: ["why"], list: ["all"], check: [] } satisfies Record<MemoryAction, string[]> as Record<MemoryAction, string[]>)[action];
    const unknown = Object.keys(params).find((name) => ![...known, "program", "as", "pane"].includes(name));
    if (unknown) fail(64, "usage", `agents memory ${action} takes no --${unknown}.\n${agentUsage("memory")}`);
    const name = words.join(" ").trim();
    if (["add", "replace", "drop"].includes(action) !== Boolean(name)) fail(64, "usage", name ? `agents memory ${action} takes no name.` : `agents memory ${action} needs ${action === "add" ? "a title" : "the memory's name (agents memory list)"}.`);
    if (params.file !== undefined || params.text !== undefined) params.text = verbText(`memory ${action}`, [], params, "text") ?? params.text;
    return { kind: "agent-memory", action, name, params };
  }

  if (command === "agent" && subcommand === "steps") {
    const { positional, params } = parseOptions(rest, new Set(["clear"]));
    if (!params.clear && positional.length === 0 && params.done === undefined) fail(64, "usage", "agents steps needs the whole list, one argument per step: agents steps \"<step>\" \"<step>\" ... --done <how many are done>; --done <how many> alone for the list you set; or --clear.");
    return { kind: "agent-steps", steps: positional, params };
  }

  if (command === "agent" && subcommand === "edit") {
    const { positional, params } = parseOptions(rest);
    if (positional.length === 0 && params.file === undefined) fail(64, "usage", "agents edit needs the new text: agents edit \"<new text>\" [--match \"<words from the post or open question>\" | --turn <n>], or --file <file>.");
    if (params.match !== undefined && params.turn !== undefined) fail(64, "usage", "agents edit takes --match or --turn, not both.");
    return { kind: "agent-edit", text: positional.join(" "), params };
  }

  if (command === "agent" && subcommand === "remove") {
    const { positional, params } = parseOptions(rest, new Set(["stop"]));
    return { kind: "agent-remove", tasks: positional, params };
  }

  if (command === "agent" && subcommand === "archive") {
    return { kind: "agent-archive", params: parseOptions(rest, new Set(["undo"])).params };
  }

  if (command === "agent" && subcommand === "name") {
    const { positional, params } = parseOptions(rest);
    if (positional.length === 0) fail(64, "usage", "agents name requires the program's name, e.g. agents name \"Security triage\".");
    return { kind: "agent-name", name: positional.join(" "), params };
  }

  if (command === "agent" && subcommand === "title") {
    const { positional, params } = parseOptions(rest);
    if (positional.length < 2) fail(64, "usage", "agents title requires a task name and its title, e.g. agents title safari-export \"Fix Safari export button\".");
    return { kind: "agent-title", task: positional[0], title: positional.slice(1).join(" "), params };
  }

  if (command === "agent" && subcommand === "pane") {
    const { positional, params } = parseOptions(rest);
    if (positional.length !== 1) fail(64, "usage", "agents pane requires one pane id, e.g. agents pane %27.");
    return { kind: "agent-pane", pane: positional[0], params };
  }

  if (command === "agent" && subcommand === "reopen") {
    const { positional, params } = parseOptions(rest, new Set(["dry-run", "coordinator"]), new Set(["launch-command"]));
    if (positional.length === 0 && !params.coordinator) fail(64, "usage", "agents reopen requires a task name, then why if you like: agents reopen <task> \"<why>\"; or --coordinator --program <dir>.");
    return { kind: "agent-reopen", task: positional[0], why: positional.slice(1).join(" "), params };
  }

  if (command === "agent" && subcommand === "send") {
    const { positional, params } = parseOptions(rest, new Set(["no-wake"]), new Set(["forward"]));
    if (params.mode !== undefined && !["queue", "steer"].includes(params.mode)) {
      fail(64, "usage", "agents send --mode is queue (the default: for when the agent waits at its prompt) or steer (into its current turn).");
    }
    if (params.id !== undefined && !MESSAGE_ID_PATTERN.test(params.id)) {
      fail(64, "usage", "agents send --id takes 1-64 letters, digits, '.', '_' or '-'.");
    }
    for (const flag of ["reply-to", "supersedes"]) {
      if (params[flag] !== undefined && !MESSAGE_ID_PATTERN.test(params[flag])) {
        fail(64, "usage", `agents send --${flag} takes a message id.`);
      }
    }
    // --no-wake, from before every send woke: a line that rides along with the next one (send.ts).
    if (params["no-wake"] && params.mode === "steer") {
      fail(64, "usage", "agents send --no-wake waits for the next line to the agent; it cannot steer. Information that need not wake anyone is a progress report.");
    }
    if (params["no-wake"] && params["reply-to"]) {
      fail(64, "usage", "An answer always wakes the agent: drop --no-wake to send it with --reply-to.");
    }
    return { kind: "agent-send", text: positional.join(" "), params };
  }

  if (command === "agent" && subcommand === "delivery") {
    const { positional, params } = parseOptions(rest, new Set(["cancel", "deliver-now"]));
    if (params.cancel && params["deliver-now"]) fail(64, "usage", "agents delivery takes --cancel or --deliver-now, not both.");
    if (positional.length !== 1 || !MESSAGE_ID_PATTERN.test(positional[0])) {
      fail(64, "usage", "agents delivery requires one message id.");
    }
    return { kind: "agent-delivery", id: positional[0], params };
  }



  if (command === "agent" && subcommand === "protocol") {
    const { positional, params } = parseOptions(rest);
    if (positional.length > 0) fail(64, "usage", "agents protocol does not accept positional arguments.");
    return { kind: "agent-protocol", params };
  }



  if (command === "agent" && subcommand === "remind") {
    const { positional, params } = parseOptions(rest);
    if (positional.length === 0 || (!params.in && !params.at)) {
      fail(64, "usage", "agents remind requires the text and --in <duration> or --at <time>.");
    }
    return { kind: "agent-remind", text: positional.join(" "), params };
  }

  if (command === "agent" && subcommand === "watch") {
    const { positional, params } = parseOptions(rest, new Set(["list"]));
    const modes = ["cmd", "poll", "list", "cancel"].filter(name => params[name]);
    if (modes.length !== 1) {
      fail(64, "usage", "agents watch takes one of --cmd <command>, --poll <command>, --list or --cancel <id>.");
    }
    return { kind: "agent-watch", label: positional.join(" "), params };
  }

  if (command === "agent" && subcommand === "mcp") {
    const { positional, params } = parseOptions(rest);
    if (positional.length > 0) fail(64, "usage", "agents mcp takes only --as <name>.");
    return { kind: "mcp", params };
  }

  if (command === "agent" && subcommand === "supervise") {
    const { params } = parseOptions(rest);
    return { kind: "agent-supervise", params };
  }

  if (command === "agent") fail(64, "usage", unknownCommand(["agents", subcommand ?? ""], nearestVerb(subcommand), "`agents app help agent` lists every verb."));

  // The app's own commands without their noun: `agents app toggle-right-panel` is app.toggle-right-panel
  // (its full form says `app` twice, `agents app app toggle-right-panel`).
  if (/^[a-z][a-z-]*$/.test(command) && !appNouns().has(command) && appCommandIDs().has(`app.${command}`)) {
    return parseCommand(["app", ...argv]);
  }

  // Every other command of the app: `<noun> <verb>` runs the app's command `<noun>.<verb>`
  // (`agents app pane close --pane %5`); `agents app help commands` lists them.
  if (/^[a-z][a-z-]*$/.test(command) && /^[a-z][a-z-]*$/.test(subcommand ?? "")) {
    const { positional, params } = parseOptions(rest, new Set(["submit"]));
    if (positional.length > 0) fail(64, "usage", `${command} ${subcommand} takes options only (--<argument> <value>); see agents app help ${command} ${subcommand}.`);
    // Command arguments are strings.
    if (params.submit === true) params.submit = "true";
    return { kind: "invoke", controlID: `${command}.${subcommand}`, params };
  }

  // The words before its first option name the command it meant.
  const first = argv.findIndex(token => token.startsWith("-"));
  const named = (first < 0 ? argv : argv.slice(0, first)).slice(0, 2);
  fail(64, "usage", unknownCommand(["agents", "app", ...named], nearestAppCommand(named.join(" ")) ?? nearestVerb(named[0]), "`agents app help commands` lists the app's commands, `agents app help agent` an agent's own verbs."));
}
