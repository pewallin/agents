// The app as an agent drives it: what is open (`ls`), help per command, and controls that act on
// the agent's own pane unless told otherwise, say which pane they made and wait for a close.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readToken, requestAppControl } from "./app-socket.js";
import { catalogCommand, catalogDescriptors } from "./catalog.js";
import { awaitAnswer, pendingAsk, takeWaitSeconds } from "./consent.js";
import { fail } from "./output.js";
import { localPaneRef, paneIDFromRef, paneOfProcessTree, runTMux, runsUnderDetachedCodex } from "./panes.js";
import { sleep } from "./placement.js";
import { nearestAppCommand, unknownCommand } from "./verbs.js";
import type { CommandParams, ControlDescriptor } from "./types.js";

// The pane this command runs in, or undefined outside every pane (then the app's focused pane is
// the target, as it is for a person at a terminal of their own).
export function ownPane() {
  if (process.env.AGENTS_APP_TMUX_PANE_ID) return localPaneRef(process.env.AGENTS_APP_TMUX_PANE_ID);
  const tree = paneOfProcessTree();
  if (tree.paneID) return localPaneRef(tree.paneID);
  if (!tree.unknown && runsUnderDetachedCodex(tree.ancestors)) return undefined;
  return process.env.TMUX_PANE ? localPaneRef(process.env.TMUX_PANE) : undefined;
}

// Controls that open a pane, and say which one in `newPane`.
const CREATES_PANE = new Set([
  "pane.new-tab",
  "pane.split",
  "file.open",
  "web.open",
  "workspace.new",
  "session.new",
  "pane.reopen-closed",
]);

// Controls whose `pane` is what they act on: they take the caller's own pane when it is left out.
// Typing into a pane and reading one always name it (`surface ...`).
const NEEDS_NAMED_PANE = new Set(["surface.send-text", "surface.send-key", "surface.read", "web.read", "web.snapshot", "web.console", "web.eval", "web.picked"]);

// Commands that answer their result as JSON in result.output (WebPageControls in the app): the
// result is that JSON.
const ANSWERS_JSON = new Set(["web.read", "web.snapshot", "web.console", "web.eval", "web.picked"]);

// "right" and "down" as the app says them: a split's axis.
const DIRECTIONS: Record<string, string> = { right: "horizontal", down: "vertical" };

/** Where tmux has a pane: its session and its window. */
interface PanePlace { session: string; windowID: string }

function paneSet() {
  const output = runTMux(["list-panes", "-a", "-F", "#{pane_id}\t#{session_name}\t#{window_id}"]) || "";
  const panes = new Map<string, PanePlace>();
  for (const [paneID, session, windowID] of output.split(/\r?\n/).map(line => line.split("\t"))) {
    if (!paneID) continue;
    // A window the app shows is linked into its control session too: the user's session names it.
    if (!panes.has(paneID) || panes.get(paneID)!.session.startsWith("_agents_next_")) panes.set(paneID, { session, windowID });
  }
  return panes;
}

async function waitForNewPane(before: Map<string, PanePlace>, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const after = paneSet();
    const added = [...after.keys()].filter(paneID => !before.has(paneID));
    if (added.length > 0) {
      const [paneID] = added;
      const { session, windowID } = after.get(paneID)!;
      return { newPane: localPaneRef(paneID), workspace: windowID, session };
    }
    await sleep(100);
  }
  return undefined;
}

async function waitForPaneGone(pane: string, timeoutMs = 3000) {
  const paneID = paneIDFromRef(pane)!;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!paneSet().has(paneID)) return true;
    await sleep(100);
  }
  return false;
}

// The values the app expects: `%12` and `12` name local:%12; `right`/`down` a split.
export function normalizeControlParams(controlID: string, params: CommandParams) {
  const result = { ...params };
  for (const name of ["pane", "tab-of", "beside"]) {
    if (typeof result[name] === "string" && /^%?\d+$/.test(result[name])) {
      result[name] = localPaneRef(result[name].startsWith("%") ? result[name] : `%${result[name]}`);
    }
  }
  if (result.direction !== undefined) {
    const axis = DIRECTIONS[String(result.direction).toLowerCase()];
    if (!axis) {
      fail(64, "usage", `--direction is right or down (a new pane opens to the right of or below the pane); got '${result.direction}'.`);
    }
    delete result.direction;
    result.axis = axis;
    if (controlID !== "pane.split") result.placement = "split";
  }
  if ((controlID === "workspace.new" || controlID === "session.new") && typeof result.cwd === "string") {
    result.cwd = path.resolve(result.cwd.replace(/^~(?=$|\/)/, os.homedir()));
  }
  if (controlID === "file.open" && typeof result.path === "string") {
    // A path relative to where the command runs, as a shell would read it, not to the target pane.
    result.path = path.resolve(result.path.replace(/^~(?=$|\/)/, os.homedir()));
  }
  return result;
}

/** A file to show beside a pane of this computer's must be here: the app answered that it was
 *  accepted, and opened a pane that could only say it was not there. What is on another computer
 *  only that one knows. */
export function requireFile(params: CommandParams) {
  if (typeof params.path !== "string" || !String(params.pane ?? "").startsWith("local:")) return;
  const found = fs.statSync(params.path, { throwIfNoEntry: false });
  if (!found?.isFile()) fail(2, "fileNotFound", `${found ? "Not a file" : "No such file"}: ${params.path}. Nothing was opened. A relative path is read from the folder the command runs in.`);
}

export async function invokeControl(currentSocketPath: string, controlID: string, rawParams: CommandParams) {
  const token = readToken(currentSocketPath);
  const params = normalizeControlParams(controlID, rawParams);
  const waitSeconds = takeWaitSeconds(params);
  if (NEEDS_NAMED_PANE.has(controlID) && !params.pane) {
    const what = controlID.startsWith("web.") ? "the web pane to look at" : `the pane to ${controlID === "surface.read" ? "read" : "type into"}`;
    fail(64, "usage", `${controlID} needs --pane: ${what} (\`agents app ls\` lists them).`);
  }
  const self = ownPane();
  if (!params.pane && self && !NEEDS_NAMED_PANE.has(controlID)) {
    const known = catalogCommand(controlID);
    const takesPane = known
      ? (known.args || []).some(argument => argument.name === "pane")
      : ((await requestAppControl(currentSocketPath, token, "control.list", {}, "cli")).result as ControlDescriptor[] | undefined || [])
          .find(control => control.id === controlID)?.arguments?.some(argument => argument.name === "pane");
    if (takesPane) params.pane = self;
  }
  if (controlID === "file.open") requireFile(params);
  const before = CREATES_PANE.has(controlID) ? paneSet() : undefined;
  // A command that asks the user first waits for the answer (consent, M5), then goes on as one
  // that ran at once; still pending when the wait ran out, it says so and has not run.
  const sent = await requestAppControl(currentSocketPath, token, "control.invoke", { ...params, id: controlID }, "cli");
  const response = await awaitAnswer(currentSocketPath, token, sent, waitSeconds);
  // A command the app does not have (surface read-text): the nearest one it has, in a line.
  if (response.ok === false && response.error?.code === "unknownControl") {
    const words = controlID.replace(".", " ");
    const nearest = nearestAppCommand(words);
    return { ...response, error: { ...response.error, message: unknownCommand(["agents", "app", words], nearest, "`agents app help commands` lists the app's commands."), ...(nearest ? { try: nearest } : {}) } };
  }
  if (response.ok === false || pendingAsk(sent) && !response.asked) return response;
  let result = { ...response.result };
  if (ANSWERS_JSON.has(controlID) && typeof result.output === "string") result = answeredJSON(result);
  if (params.pane) result.pane = params.pane;
  // session new with a name that is taken shows that session: no pane is made.
  if (before && !/\bexisted=true\b/.test(result.output ?? "")) {
    const created = await waitForNewPane(before);
    if (created) {
      const settled = SHOWS_PAGE.has(controlID) ? (found: StatePane) => found.kind !== "terminal" : () => true;
      Object.assign(result, created, await placeOf(currentSocketPath, token, created.newPane!, settled));
    }
    else result.note = "No new pane: it opened in a pane that was there (a preview tab is reused), or is still opening. `agents app ls` shows the panes.";
  }
  if (controlID === "pane.close" && params.pane) {
    result.closed = await waitForPaneGone(params.pane);
    if (!result.closed) result.note = "The pane is still open: the app is asking the user whether to close it (an agent pane, the last pane of a session).";
  }
  if (controlID === "surface.read" && typeof result.output === "string") {
    result.output = result.output.replace(/\s+$/, "");
    // Whether a shell waits at its prompt there, so an agent knows it may type a command.
    const { paneAtPrompt } = await import("./surface-run.js");
    const atPrompt = paneAtPrompt(params.pane);
    if (atPrompt !== undefined) result.atPrompt = atPrompt;
  }
  return { ...response, ...whatHappened(controlID, params, result), result };
}

// The JSON a web page command answered in output, as its result.
export function answeredJSON(result: Record<string, any>) {
  try {
    const answer = JSON.parse(result.output);
    if (answer && typeof answer === "object" && !Array.isArray(answer)) return answer;
  } catch {
    // Not JSON: left as it came.
  }
  return result;
}

// What a command did, as the agent-control spec's results say it (M4): the command, the panes it
// made (`made`) and the subjects whose state it changed (`changed`), beside the command's own result.
export function whatHappened(controlID: string, params: CommandParams, result: Record<string, any>) {
  const made = result.newPane
    ? [{ ref: result.newPane, ...(result.kind ? { kind: result.kind } : {}), ...(result.workspace ? { workspace: result.workspace } : {}) }]
    : [];
  const changed: Record<string, object> = {};
  if (controlID === "pane.close" && params.pane) changed[params.pane] = { closed: result.closed === true };
  if (controlID === "workspace.rename" && params.pane && params.name !== undefined) changed[params.pane] = { workspaceName: params.name };
  // The app says how a zoom left the pane (`pane=local:%3 zoomed=true`).
  const zoomed = controlID === "pane.zoom" && /\bzoomed=(true|false)\b/.exec(result.output ?? "");
  if (zoomed) changed[result.pane ?? params.pane] = { zoomed: zoomed[1] === "true" };
  return { command: controlID, made, changed };
}

/** What the app has open, as `app.state` answers it. */
interface AppState { sessions?: Array<{ name: string; workspaces?: StateWorkspace[] }> }
interface StateWorkspace { id: string; name?: string; isNamed?: boolean; panes?: StatePane[] }
interface StatePane { ref: string; kind?: string; tabOf?: string; isYou?: boolean }

// Where the app shows a pane: its workspace (a tab's is that of the pane it shares a place with).
async function placeOf(currentSocketPath: string, token: string, pane: string, settled: (found: StatePane, workspace: StateWorkspace) => unknown = () => true) {
  const deadline = Date.now() + 2000;
  let last: { workspaceName?: string; [field: string]: unknown } = {};
  while (Date.now() < deadline) {
    const response = await requestAppControl(currentSocketPath, token, "app.state", {}, "cli");
    for (const session of (response.result as AppState | undefined)?.sessions || []) {
      for (const workspace of session.workspaces || []) {
        const found = (workspace.panes || []).find(entry => entry.ref === pane);
        if (found) {
          last = { session: session.name, workspace: workspace.id, workspaceName: workspace.name, kind: found.kind, ...(found.tabOf ? { tabOf: found.tabOf } : {}) };
          if (settled(found, workspace)) return last;
        }
      }
    }
    if (response.ok === false) return last;
    await sleep(100);
  }
  return last;
}

// A pane opened to show a page or a file is a terminal for a moment, until the app has its view.
const SHOWS_PAGE = new Set(["file.open", "web.open"]);

// `ls`: every session, workspace and pane, the caller's own pane marked.
export async function listState(currentSocketPath: string) {
  const token = readToken(currentSocketPath);
  const response = await requestAppControl(currentSocketPath, token, "app.state", {}, "cli");
  if (response.ok === false) {
    if (response.error?.code === "unknownControl") {
      fail(2, "appOutdated", "The running Agents Next app cannot list what is open (app.state). Update Agents Next.");
    }
    return response;
  }
  const self = ownPane();
  const state: AppState = response.result;
  for (const session of state.sessions || []) {
    for (const workspace of session.workspaces || []) {
      for (const pane of workspace.panes || []) {
        if (self && pane.ref === self) pane.isYou = true;
      }
    }
  }
  return { ...response, result: { you: self || null, ...state } };
}

// `workspace new`: a workspace with a terminal, in a folder and with a name if given.
export async function createWorkspace(currentSocketPath: string, params: CommandParams) {
  const { name, ...rest } = params;
  const created = await invokeControl(currentSocketPath, "workspace.new", rest);
  if (created.ok === false || name === undefined) return created;
  if (!created.result.newPane) {
    fail(1, "paneNotFound", "The app made the workspace, but its pane did not show up in time to name it; name it with `agents app workspace rename <name> --pane <pane>`.");
  }
  // A rename the app takes before it has the new window's workspace is lost: name it until it shows.
  const token = readToken(currentSocketPath);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const renamed = await invokeControl(currentSocketPath, "workspace.rename", { pane: created.result.newPane, name });
    if (renamed.ok === false) return renamed;
    const place = await placeOf(currentSocketPath, token, created.result.newPane, (_, workspace) => workspace.isNamed && workspace.name === name);
    if (place.workspaceName === name) return { ...created, result: { ...created.result, ...place } };
  }
  fail(1, "renameFailed", `The workspace of ${created.result.newPane} was made, but did not take the name '${name}'; name it with \`agents app workspace rename <name> --pane ${created.result.newPane}\`.`, { newPane: created.result.newPane });
}

// `review`: the app's review of a repository's changes (the diff view), beside your pane.
export async function openReview(currentSocketPath: string, params: CommandParams) {
  const { reviewFiles, reviewPage } = await import("../review-server.js");
  const cwd = path.resolve(params.cwd || process.cwd());
  let url: string;
  try {
    url = await reviewPage({ cwd, base: params.base, commit: params.commit, paths: [].concat(params.path || []) });
  } catch (error) {
    fail(1, "reviewFailed", `No review of ${cwd}: ${error instanceof Error ? error.message : error}.`);
  }
  const placement = params.placement || (params.direction ? undefined : "split");
  const open: CommandParams = { url, ...(placement ? { placement } : {}), ...(params.direction ? { direction: params.direction } : { axis: params.axis || "horizontal" }) };
  if (params.pane) open.pane = params.pane;
  const response = await invokeControl(currentSocketPath, "web.open", open);
  if (response.ok === false) return response;
  const files = reviewFiles({ cwd, base: params.base, commit: params.commit, paths: [].concat(params.path || []) });
  const compared = params.commit ? `commit ${params.commit}` : params.base ? `against ${params.base}` : "uncommitted (against HEAD)";
  return { ...response, result: { ...response.result, cwd, shows: compared, files } };
}

const HELP: Record<string, string[]> = {
  ls: [
    "agents app ls --json",
    "Every session, its workspaces (tmux windows) and their panes: ref (what --pane takes), kind",
    "(terminal, agent, agent-view, web, markdown, file), title, folder, url or path, agent and status,",
    "the tab it belongs to (tabOf). `you` and isYou are your own pane, isFocused the user's focus.",
  ],
  context: [
    "agents app context --json",
    "The pane the user has focused (activePaneRef) and its project. Not your own pane: that is `you` in `agents app ls`.",
  ],
  commands: [
    "agents app help commands                           every command the app has, with what it does",
    "agents app <noun> <verb> [--<argument> <value>]... --json   runs one (pane close, pane zoom, ...)",
    "agents app help <noun> <verb>                      one command in full, with its arguments",
    "Commands that take --pane act on your own pane when you leave it out. Commands that open a pane",
    "answer with its ref in result.newPane; pane close answers result.closed once it is gone.",
    "--direction right|down places a new pane to the right of or below the pane (a split).",
  ],
  workspace: [
    "agents app workspace new [--cwd <dir>] [--name <name>] [--pane <ref>] --json   a new workspace with a terminal; answers newPane",
    "agents app workspace rename <name> [--pane <ref>] --json                         names the workspace of --pane (your own)",
    "agents app pane new-tab [--pane <ref>] --json                                    a terminal as a tab in your pane's place",
    "agents app pane split [--direction right|down] [--pane <ref>] --json             a terminal beside your pane",
  ],
  session: [
    "agents app session list --json                      the tmux sessions on each computer, their workspaces, the one on screen",
    "agents app session new --name <name> [--host <computer>] [--cwd <dir>] --json   a session with a terminal; answers newPane (asks)",
    "agents app session show --session <name> [--host <computer>] --json             shows it where the user left it (asks)",
    "agents app session rename --name <new> [--session <name>] --json                 your own pane's session unless named (asks)",
    "agents app session close [--session <name>] --json                               ends its workspaces and what runs in them (asks)",
    "agents app workspace move --session <name> [--pane <ref>] --json                moves your pane's workspace to another session (asks)",
    "Start, rename or close a session only when the user asked for it.",
  ],
  review: [
    "agents app review [--cwd <repo>] [--base <rev> | --commit <sha>] [--path <file>]... [--direction right|down | --placement local-tab] --json",
    "Shows a repository's changes in the app's diff view, beside your pane: uncommitted changes, changes",
    "against --base (HEAD~3, main) or one --commit. --cwd is the repository you are in by default.",
  ],
  open: [
    "agents app open <file|url> [--direction right|down | --placement local-tab|beside] [--pane <ref>] --json",
    "A Markdown or HTML file as a rendered preview, or a web page (https://..., localhost:3000) in a browser",
    "pane. A tab in your pane's place unless --direction puts it beside your pane. Answers newPane.",
  ],
  surface: [
    "agents app surface send-text <text> --pane <ref> [--submit] --json   types into a terminal pane (Return with --submit)",
    "agents app surface send-key <key> --pane <ref> --json               enter, escape, tab, backspace, up, down, left, right, ctrl-c",
    "agents app surface read --pane <ref> [--lines 80] --json        the last lines the pane shows; atPrompt: a shell waits for a command",
    "agents app surface run <command> --pane <ref> [--timeout 60] --json   types a command at the shell's prompt, waits for the prompt and",
    "                                                                 answers only what it wrote (result.output; finished false if still running)",
    "Name the pane: `agents app ls` lists them. Run commands in a terminal pane with surface run; send-text types into any program.",
  ],
  panel: [
    "agents app panel show palette|switcher|open [--query <text>] [--activate] --json",
    "agents app panel hide --json",
  ],
  setting: [
    "agents app help settings                       every setting with its key, type, allowed values and current value",
    "agents app setting <key> --json                one setting",
    "agents app setting <key> --value <value> --json   changes it; the app shows it at once",
    "Change a setting only when the user asked for it.",
  ],
  asks: [
    "Your commands run at once on what is yours: your own pane, the panes you opened, their workspace.",
    "On anything else some ask the user first, with a card in your pane: closing a pane or workspace,",
    "typing into another agent's pane or one the user is typing in, changing a setting, archiving or",
    "deleting. Showing the user a pane you did not open (focus, zoom, another tab or workspace) is an",
    "offer: Show or Not Now. Some are the user's only (youOnly): ask them to do it.",
    "Run from outside the app's panes, you own nothing and cannot be asked for: only what is free runs.",
    "A command that asks waits up to --wait 50 seconds (--wait 0: not at all) and then answers",
    "result.pending with an id; it has not run. Do not send it again: read the answer later with",
    "agents app pending <id> [--wait <seconds>] --json   (allowed: the command's result; denied, expired: an error)",
    "agents app activity [--limit <n>] --json            what agents ran through the app, newest last",
  ],
  host: [
    "agents app host list --json                         the remote hosts in Settings, with their last test",
    "agents app host add --target user@hostname[:port] [--name <name>] [--via <address>] [--cliPath <path>] [--enabled false] --json",
    "                                                    adds one and tests the connection (asks the user)",
    "agents app host edit --host <name> [--name|--target|--via|--cliPath|--enabled <value>] --json   (asks)",
    "agents app host test --host <name> --json           does this Mac's ssh reach it without a password, with tmux",
    "agents app host remove|install-cli|set-up-access --host <name> --json   (ask the user)",
    "Add, change or remove a host only when the user asked for it.",
  ],
  web: [
    "agents app web read --pane <ref> [--html] [--max 100000] --json   a web pane's page as it shows now: url, title, visible text (html with --html)",
    "agents app web snapshot --pane <ref> [--path page.png] --json      a PNG of the page alone (the whole window: agents app snapshot)",
    "agents app web console --pane <ref> [--limit 100] --json          its recent console messages, uncaught errors, unhandled rejections, failed loads",
    "                                                                 and failed requests; console messages are caught from the first time you ask",
    "agents app web eval <script> --pane <ref> --json                  runs JavaScript in the page, apart from its own scripts: the body of an async",
    "                                                                 function, `return` what you want back (only when the user turned it on in Settings › Agents)",
    "agents app web picked --pane <ref> --json                         the element the user last picked in the page (Pick Element, ⌥⌘C): url, selector,",
    "                                                                 text, html, picture, and component/source when its framework says them",
    "agents app web back|forward|reload --pane <ref> --json",
    "Any web pane: a site, a dev server on localhost, a Markdown preview, an agent's Chat view. `agents app ls` lists them (kind web).",
    "It is the page in the app, as the user sees it (logged in, after their clicks): use it when they ask what a pane shows.",
  ],
  window: [
    "agents app snapshot [--path window.png] [--window panel|settings] --json   a picture of the app window (also window snapshot)",
    "agents app resize --width 1400 --height 900 --json                         (also window resize)",
  ],
};

export function helpTopics() {
  return Object.keys(HELP);
}

export function topicHelp(topic: string) {
  return HELP[topic] ? HELP[topic].join("\n") : undefined;
}

// The app's commands as it lists them, or, while it is not running, from the catalog bundled with
// agents (then nothing says what is disabled now).
async function listedCommands(currentSocketPath: string): Promise<{ offline?: boolean; error?: string; descriptors?: ControlDescriptor[] }> {
  if (!process.env.AGENTS_APP_TOKEN && !fs.existsSync(currentSocketPath)) {
    const descriptors = catalogDescriptors();
    if (descriptors.length) return { offline: true, descriptors };
  }
  const token = readToken(currentSocketPath);
  const response = await requestAppControl(currentSocketPath, token, "control.list", {}, "cli");
  if (response.ok === false) return { error: response.error?.message ?? "no answer" };
  return { descriptors: response.result || [] };
}

const OFFLINE_NOTE = "The app is not running: these are the commands of the catalog bundled with agents. Start Agents Next to run them.";

// `help commands`: every command the app has, as an agent runs it.
export async function commandsHelp(currentSocketPath: string) {
  const listed = await listedCommands(currentSocketPath);
  if (listed.error) return `The app did not list its commands: ${listed.error}.`;
  const rows = listed.descriptors!.map(control => {
    const dot = control.id.indexOf(".");
    const form = `agents app ${control.id.slice(0, dot)} ${control.id.slice(dot + 1)}`;
    return `${form.padEnd(48)} ${control.title}${control.summary ? `: ${control.summary}` : ""}${control.isEnabled === false && control.disabledReason ? ` (now: ${control.disabledReason})` : ""}`;
  });
  return [...(listed.offline ? [OFFLINE_NOTE, ""] : []), ...rows, "", "agents app help <noun> <verb> explains one, with its arguments."].join("\n");
}

// `help <noun> <verb>`: the command as the app describes it.
export async function controlHelp(currentSocketPath: string, controlID: string) {
  const listed = await listedCommands(currentSocketPath);
  const descriptors = listed.descriptors || [];
  const descriptor = descriptors.find(control => control.id === controlID);
  if (!descriptor) {
    const ids = descriptors.map(control => control.id).join(", ");
    return `No command '${controlID.replace(".", " ")}'. The app's commands (agents app help commands): ${ids}.`;
  }
  const lines = [...(listed.offline ? [OFFLINE_NOTE, ""] : []), `${descriptor.id}: ${descriptor.title}`];
  if (descriptor.summary) lines.push(descriptor.summary);
  if (!descriptor.isEnabled && descriptor.disabledReason) lines.push(`Disabled now for the focused pane: ${descriptor.disabledReason}`);
  lines.push("", "Arguments:");
  for (const argument of descriptor.arguments || []) {
    const values = argument.allowedValues?.length ? ` (${argument.allowedValues.join(", ")})` : "";
    lines.push(`  --${argument.name}${argument.isRequired ? " (required)" : ""}${values}${argument.summary ? `: ${argument.summary}` : ""}`);
  }
  if (!(descriptor.arguments || []).length) lines.push("  none");
  lines.push("", `agents app ${descriptor.id.replace(".", " ")}${(descriptor.arguments || []).filter(a => a.isRequired).map(a => ` --${a.name} <${a.name}>`).join("")} --json`);
  return lines.join("\n");
}
