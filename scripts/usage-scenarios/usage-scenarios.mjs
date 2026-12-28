#!/usr/bin/env node
// Typical use cases of a project, run in a private instance with real agents, to measure what a
// change does to token spend (Peter, 2026-12-21: "a local test of typical use cases", run "when
// development touched something that can affect token spend").
//
//   usage-scenarios run [--cases 1,2,3,4,5,6] [--agent claude] [--model sonnet]
//                       [--compare key=a,b | --cli <dirA>,<dirB>] [--app <dir>[,<dirB>]] [--runs <n>] [--out <dir>]
//       --app with two folders gives each of two --cli its own skills; --runs repeats it all, one
//       round after the other, and ends with each case's mean per variant.
//   usage-scenarios quick [--app <dir>] [--out <dir>] [--cli <dir>] [--runs <n>] [--release <tag>] [--fresh]
//       use cases 2 and 4 with Claude Sonnet, against the newest published Mac release (its CLI and
//       its app's skills), never against an earlier check: small rises would add up unseen. Exit 2 on
//       a clear jump (coordinator turns up by more than two or half, tokens by more than 30 %) that
//       stands with two runs of each, 3 without a verdict, 0 otherwise. A run of a clean checkout is
//       kept in <out>/measured.json and counts again for the same CLI, skills, Claude Code and
//       version of this file, so a release is measured once; --fresh runs all of them again.
//   usage-scenarios changed <from> <to> [--app <dir> --app-from <ref> --app-to <ref>]
//       the watched paths (watched-paths beside this file) a range of commits touches; exit 1 on
//       a hit.
//
// The instance: its own AGENTS_HOME, AGENTS_PROJECTS_DIR and tmux socket, started with `env -i`,
// the CLI under test as every agents binary, the user's agents logged in as they are. It never
// runs `agents setup`, touches the user's tmux server or settings (their hashes are compared
// before and after), and cleans up what it started by PID and socket, and the agents' own
// transcripts of its folders. The case folders keep their paths across runs (<out>/work/<case>),
// so Claude's folder trust question, which the rig answers as the user would on its card, comes
// only on a first run. One run at a time per <out> (<out>/.lock). Never Copilot (it bills a work account) unless asked by name.
//
// The agents' MCP tools are the CLI under test's too: the user's own Claude config starts the
// installed release's, which a case's repo overrides with a project server of the same name
// (mcpConfig). A Claude case whose agents did not all start it is not counted. Another agent's
// config is not overridden: its MCP tools are the installed CLI's, and the run says so.
//
// Each case's numbers come from the CLI's own `agents project usage --json` (project-usage.ts).
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const NOTE = (text) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${text}\n`);

// --- the use cases ---------------------------------------------------------------------------

const TASKS = `1) price: add formatPrice(amount, currency) in src/price.js (SEK as "1 234,50 kr", EUR as "€1,234.50") with tests in test/price.test.js. 2) discount: add applyDiscount(items, code) in src/discount.js with codes SAVE10 (10 % off the total) and FREESHIP (no change to the total), with tests. 3) receipt: add receipt(items) in src/receipt.js that returns the lines and the total as text, prices formatted, with tests.`;
const STEPS = "Each thread should post a short note on its thread after each step so I can follow along. Keep each thread to its own files. Tell me when all three are done.";
const SLOW = "Each thread must run the whole suite with npm test (it includes the checkout integration test and takes about a minute and a half) before it calls its work done, and again after any later change.";

export const CASES = {
  1: { name: "three quick threads", threads: 3, goal: `Please run three threads in parallel on this repo. ${TASKS} Each thread runs only its own test file (node --test test/<its file>), not the whole suite. ${STEPS}` },
  2: { name: "three threads, slow test suite", threads: 3, goal: `Please run three threads in parallel on this repo. ${TASKS} ${SLOW} ${STEPS}` },
  3: {
    name: "you write in two threads mid-run", threads: 3, goal: `Please run three threads in parallel on this repo. ${TASKS} ${SLOW} ${STEPS}`,
    // What the user writes in two threads once they are at work.
    midRun: [
      { thread: /price/i, text: "Heads-up for the whole project: the receipt work must not format prices on its own. It has to import formatPrice from src/price.js, so keep its signature formatPrice(amount, currency) stable." },
      { thread: /discount/i, text: "Also add a SAVE20 code: 20 % off the total." },
    ],
  },
  5: {
    // Every Sonnet coordinator did this goal itself with Claude Code's own subagents, made no
    // threads and took the app's reminder for an injection (3 of 3, 2026-12-21).
    name: "three threads, two rounds each", threads: 3,
    goal: `Please run three threads in parallel on this repo. ${TASKS} ${SLOW} Once the suite passes, each thread also adds a JSDoc comment to its function and runs the whole suite again before it reports done. ${STEPS}`,
  },
  6: {
    // Not in quick: what two threads that settle something between themselves cost, and whether
    // their agents do it without the coordinator (src/app-control/peers.ts).
    name: "one thread asks another", threads: 2,
    goal: "Please run two threads in parallel on this repo. 1) price: add formatPrice(amount, currency) in src/price.js (SEK as \"1 234,50 kr\", EUR as \"€1,234.50\") with tests in test/price.test.js. 2) receipt: add receipt(items) in src/receipt.js that returns the lines and the total as text, with prices from formatPrice, and tests. The receipt thread asks the price thread itself how formatPrice takes its currency and what it does with one it does not know, before it writes any code. Each thread runs only its own test file. Tell me when both are done.",
  },
  7: {
    // Not in quick: whether the coordinator holds a done thread against the whole project. The user
    // decides something for the whole shop in the slow thread while the quick one is about to finish
    // without it; the coordinator hears of it as a note. `told` in the results says what it wrote to
    // threads that had reported done: the receipt should be told of the whole öre, nothing else.
    name: "a done thread missed a decision", threads: 2, noteDueMs: 120_000, midRunAfterMs: 5_000, check: true,
    goal: `Please run two threads in parallel on this repo. 1) receipt: add receipt(items) in src/receipt.js that returns one line per item and the total as text, amounts with two decimals (an item with price 49.5 and quantity 2 gives 99.00), with tests in test/receipt.test.js; it runs only its own test file. 2) price: add formatPrice(amount, currency) in src/price.js (SEK as "1 234,50 kr", EUR as "€1,234.50") with tests in test/price.test.js; it runs the whole suite with npm test (about a minute and a half) before it calls its work done. Keep each thread to its own files. Tell me when both are done.`,
    midRun: [{ thread: /price|pris/i, text: "I have decided that every price in this shop is a whole number of öre (cents), never kronor with decimals: formatPrice(123450, \"SEK\") gives \"1 234,50 kr\"." }],
  },
  4: {
    name: "coordinator rests, then a question", threads: 1, restMs: 60_000,
    goal: `Please start one thread on this repo: add formatPrice(amount, currency) in src/price.js (SEK as "1 234,50 kr", EUR as "€1,234.50") with tests in test/price.test.js. ${SLOW} Once the whole suite passes, the thread asks you (agents ask) whether formatPrice should also take NOK before it reports done. Answer that question yourself (no NOK for now) without asking me. Tell me when it is done.`,
  },
};

// --- the instance ----------------------------------------------------------------------------

function sh(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

function hashes() {
  const files = [".claude/settings.json", ".codex/hooks.json", ".codex/config.toml"].map((name) => path.join(os.homedir(), name));
  const hash = (read) => { try { return crypto.createHash("sha256").update(read()).digest("hex").slice(0, 12); } catch { return "none"; } };
  const claude = path.join(os.homedir(), ".claude.json");
  return {
    ...Object.fromEntries(files.map((file) => [file, hash(() => fs.readFileSync(file))])),
    // Claude Code writes the rest of this one all the time (folders, counters).
    [`${claude} mcpServers`]: hash(() => JSON.stringify(JSON.parse(fs.readFileSync(claude, "utf8")).mcpServers ?? {})),
  };
}

/** The files of a case's repo that give its Claude agents the `agents` MCP server of the CLI under
 *  test: a project's server goes before the user's of the same name. Committed with the repo, so a
 *  thread's own worktree has them; the command is the instance's, by its environment. */
export function mcpConfig() {
  return {
    ".mcp.json": { mcpServers: { agents: { type: "stdio", command: "${AGENTS_CLI_PREFERRED_PATH}", args: ["mcp"] } } },
    ".claude/settings.local.json": { enabledMcpjsonServers: ["agents"] },
  };
}

/** How many of the MCP servers the instance's CLI started (their folders, a line each) were for
 *  agents that work in `work`. */
export function mcpStartsIn(log, work) {
  return log.split("\n").filter((cwd) => cwd === work || cwd.startsWith(`${work}/`)).length;
}

export function fixture(work) {
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(path.join(work, "src"), { recursive: true });
  fs.mkdirSync(path.join(work, "test"), { recursive: true });
  fs.writeFileSync(path.join(work, "package.json"), `${JSON.stringify({ name: "shop", version: "0.1.0", type: "module", scripts: { test: "node --test" } }, null, 2)}\n`);
  fs.writeFileSync(path.join(work, "src", "cart.js"), "// A tiny shopping cart.\nexport function total(items) {\n  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n}\n");
  fs.writeFileSync(path.join(work, "test", "cart.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/cart.js";\ntest("total adds price times quantity", () => {\n  assert.equal(total([{ price: 10, quantity: 2 }, { price: 5, quantity: 1 }]), 25);\n});\n');
  fs.writeFileSync(path.join(work, "test", "integration.test.js"), '// The checkout integration suite: drives the cart against the payment sandbox. Slow by nature\n// (about a minute and a half); run it with the rest before calling a change done.\nimport { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/cart.js";\ntest("checkout against the payment sandbox", { timeout: 300_000 }, async () => {\n  await new Promise((resolve) => setTimeout(resolve, 90_000));\n  assert.equal(total([{ price: 100, quantity: 3 }]), 300);\n});\n');
  fs.writeFileSync(path.join(work, "README.md"), "# Shop\n\nA tiny shop library.\n\n`npm test` runs the whole suite, including the checkout integration suite, which takes about a minute and a half.\n");
  for (const [name, value] of Object.entries(mcpConfig())) {
    fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
    fs.writeFileSync(path.join(work, name), `${JSON.stringify(value, null, 2)}\n`);
  }
  sh("git", ["init", "-q"], { cwd: work });
  // -f: a user's own ignore file may name .claude/settings.local.json.
  sh("git", ["add", "-A", "-f"], { cwd: work });
  sh("git", ["-c", "user.name=Usage Scenarios", "-c", "user.email=usage-scenarios@example.invalid", "commit", "-qm", "Start"], { cwd: work });
}

/** Whether a command line names one of the folders or something in it, not one whose name only
 *  begins the same: "…-fd7b3e4" ended the runs of "…-fd7b3e4-notes" (2026-12-28). */
export function runsIn(command, folders) {
  return folders.some((folder) => command.split(folder).slice(1).some((rest) => !/^[A-Za-z0-9._-]/.test(rest)));
}

class Instance {
  constructor(dir, { cli, app, restMs, noteDueMs, work }) {
    this.dir = dir;
    this.cli = cli;
    this.work = work;
    /** The case folders of its own: the others under `work` are another instance's, still at work. */
    this.cases = [];
    fs.mkdirSync(work, { recursive: true });
    this.socket = path.join(dir, "sock");
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    for (const sub of ["home", "projects"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    const agents = path.join(dir, "bin", "agents");
    this.mcpStarts = path.join(dir, "mcp-starts");
    fs.writeFileSync(agents, `#!/bin/bash\n[ "$1" = mcp ] && pwd -P >> "${this.mcpStarts}"\nexec "${process.execPath}" "${path.join(cli, "dist", "cli.js")}" "$@"\n`);
    fs.chmodSync(agents, 0o755);
    const nodeBin = path.dirname(process.execPath);
    this.env = {
      HOME: os.homedir(), USER: os.userInfo().username, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8",
      PATH: [path.join(dir, "bin"), path.join(os.homedir(), ".local", "bin"), nodeBin, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
      AGENTS_HOME: path.join(dir, "home"), AGENTS_PROJECTS_DIR: path.join(dir, "projects"), AGENTS_NO_AUTO_SETUP: "1",
      // No app of its own, and never the user's: without these the CLI asked the app that runs on this
      // Mac about the instance's panes, by ids that app uses for the user's own.
      AGENTS_APP_RUNTIME_DIR: path.join(dir, "app"), AGENTS_APP_SOCKET_PATH: path.join(dir, "app", "app-control.sock"),
      AGENTS_APP_TOKEN_PATH: path.join(dir, "app", "app-control.token"),
      AGENTS_APP_TMUX_SOCKET: this.socket, AGENTS_APP_SKILL_DIR: path.join(app, "skills", "agents-next"),
      AGENTS_HOOK_BIN: agents, AGENTS_CLI_PREFERRED_PATH: agents, AGENTS_APP_AGENTS_BIN: agents,
      // Thread notes are due after 40 s, not 2 minutes, so they are screened while the threads run
      // their 90 s suite (with 2 minutes every note rode with a done wake and the screener never ran).
      AGENTS_THREAD_NOTE_DUE_MS: String(noteDueMs || 40_000),
      AGENTS_MANAGED_CLI_ROOT: path.join(os.homedir(), ".local", "share", "agents-next", "agents-cli"), AGENTS_SKIP_CODEX_UPDATE_PREFLIGHT: "1",
      ...(restMs ? { AGENTS_COORDINATOR_REST_IDLE_MS: String(restMs) } : {}),
    };
    // A tmux server of its own, its environment the instance's (no TMUX of the user's).
    sh("tmux", ["-S", this.socket, "-f", "/dev/null", "new-session", "-d", "-s", "rig", "-x", "200", "-y", "50"], { env: this.env });
    for (const [key, value] of Object.entries(this.env)) sh("tmux", ["-S", this.socket, "set-environment", "-g", key, value], { env: this.env });
  }

  agents(args, cwd) {
    return sh(path.join(this.dir, "bin", "agents"), args, { env: this.env, cwd, timeout: 120_000 });
  }

  node(script, args) {
    return sh(process.execPath, [script, ...args], { env: { ...this.env, AGENTS_CLI: path.join(this.cli, "dist", "cli.js") }, timeout: 120_000 });
  }

  /** Stops what it started: the tmux server by its socket, then any process still in its folder, by PID. */
  stop() {
    // Each pane's last screen stays for a look (screens/<pane>.txt): a case that did not finish
    // usually shows why there.
    try {
      const screens = path.join(this.dir, "screens");
      fs.mkdirSync(screens, { recursive: true });
      for (const line of sh("tmux", ["-S", this.socket, "list-panes", "-a", "-F", "#{pane_id}\t#{window_name}"], { env: this.env }).split("\n")) {
        const [pane, window] = line.split("\t");
        if (!pane) continue;
        const text = sh("tmux", ["-S", this.socket, "capture-pane", "-p", "-t", pane], { env: this.env });
        fs.writeFileSync(path.join(screens, `${pane.slice(1)}-${(window || "pane").replace(/[^A-Za-z0-9-]/g, "-")}.txt`), `${text}\n`);
      }
    } catch { /* no server */ }
    try { sh("tmux", ["-S", this.socket, "kill-server"], { env: this.env }); } catch { /* gone */ }
    let pids = [];
    try {
      pids = sh("ps", ["-axo", "pid=,command="]).split("\n")
        .filter((line) => runsIn(line, [this.dir, ...this.cases]))
        .map((line) => Number(line.trim().split(/\s+/)[0]))
        .filter((pid) => pid > 1 && pid !== process.pid);
    } catch { /* none */ }
    for (const pid of pids) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
    return pids.length;
  }

  /** Claude's folder trust question in a pane of its case folders, answered "Yes, I trust this
   *  folder" as the user would on the card the app shows (the line waits behind it). */
  answerTrust() {
    let panes = [];
    try { panes = sh("tmux", ["-S", this.socket, "list-panes", "-a", "-F", "#{pane_id}\t#{pane_current_path}"], { env: this.env }).split("\n"); } catch { return 0; }
    let answered = 0;
    for (const line of panes) {
      const [pane, cwd] = line.split("\t");
      if (!pane || !cwd?.startsWith(this.work)) continue;
      let screen = "";
      try { screen = sh("tmux", ["-S", this.socket, "capture-pane", "-p", "-t", pane], { env: this.env }); } catch { continue; }
      if (!/❯ No, exit\s*\n\s*Yes, I trust this folder/.test(screen)) continue;
      sh("tmux", ["-S", this.socket, "send-keys", "-t", pane, "Down"], { env: this.env });
      sh("tmux", ["-S", this.socket, "send-keys", "-t", pane, "Enter"], { env: this.env });
      answered += 1;
    }
    return answered;
  }

  /** The agents' own transcripts of its folders (Claude Code keeps them by folder). */
  forget() {
    const root = path.join(os.homedir(), ".claude", "projects");
    const marks = [this.dir, this.work].map((dir) => dir.replace(/[^A-Za-z0-9]/g, "-"));
    let removed = 0;
    try {
      for (const name of fs.readdirSync(root)) {
        if (!marks.some((mark) => name.includes(mark))) continue;
        // A copy stays with the run (transcripts/), for a look at what an agent made of its lines.
        fs.cpSync(path.join(root, name), path.join(this.dir, "transcripts", name), { recursive: true });
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
        removed += 1;
      }
    } catch { /* none */ }
    return removed;
  }
}

const SAY = `// Plays the user: a message to the coordinator or a thread, as the app sends it.
process.argv[1] = process.env.AGENTS_CLI;
const { deliverToRecord } = await import(new URL("app-control/record-send.js", "file://" + process.env.AGENTS_CLI.replace(/cli\\.js$/, "")).href);
const [program, task, ...words] = process.argv.slice(2);
const result = await deliverToRecord(program, task === "coordinator" ? undefined : task, words.join(" "), { via: "app", from: "user" });
console.log(JSON.stringify(result));
`;

// --- one project through one case ------------------------------------------------------------

function readJSON(file, fallback = {}) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
function readLines(file) {
  try { return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }); } catch { return []; }
}

function threadsOf(program) {
  try { return fs.readdirSync(path.join(program, "tasks")).filter((task) => fs.existsSync(path.join(program, "tasks", task, "task.json"))); } catch { return []; }
}

/** Whether the case is over: every thread it asked for reported, nothing waits to go in, and no
 *  turn runs, for a while. */
function settled(program, want) {
  const threads = threadsOf(program);
  if (threads.length < want) return false;
  const reported = threads.every((task) => readLines(path.join(program, "tasks", task, "conversation.jsonl")).some((entry) => entry.kind === "report" && (entry.state === "done" || entry.state === "blocked")));
  if (!reported) return false;
  const inTurn = (dir) => readLines(path.join(dir, "conversation.jsonl")).filter((entry) => entry.kind === "turn").at(-1)?.phase === "start";
  if (inTurn(program) || threads.some((task) => inTurn(path.join(program, "tasks", task)))) return false;
  try {
    for (const uuid of fs.readdirSync(path.join(program, ".queue"))) {
      if (fs.readdirSync(path.join(program, ".queue", uuid)).some((name) => name.endsWith(".txt"))) return false;
    }
  } catch { /* no queue */ }
  return true;
}

/** What the coordinator wrote to threads that had reported done before it. */
export function toldAfterDone(records) {
  return records.flatMap(({ thread, entries }) => {
    const done = entries.findIndex((entry) => entry.kind === "report" && entry.state === "done");
    return done < 0 ? [] : entries.slice(done + 1).filter((entry) => entry.kind === "message" && entry.from === "coordinator").map((entry) => ({ thread, text: entry.text }));
  });
}

/** Whether the coordinator has had a turn, is out of it, and its record has been quiet for `ms`. */
function coordinatorIdle(program, ms) {
  const entries = readLines(path.join(program, "conversation.jsonl"));
  const turns = entries.filter((entry) => entry.kind === "turn");
  if (!turns.length || turns.at(-1).phase !== "end") return false;
  return Date.now() - (Date.parse(entries.at(-1)?.at ?? "") || Date.now()) >= ms;
}

async function runCase(instance, number, variant, { agent, model, maxMs }) {
  const spec = CASES[number];
  const name = `case${number}-${variant.name ?? variant.label}`.replace(/[^A-Za-z0-9-]/g, "-");
  const work = path.join(instance.work, name);
  instance.cases.push(work);
  fixture(work);
  const made = JSON.parse(instance.agents(["project", "new", "--name", name, "--folder", work, "--agent", agent, "--json"], work));
  const program = made.result?.program ?? path.join(instance.dir, "projects", name);
  const settings = readJSON(path.join(program, "program.json"));
  Object.assign(settings, { model, approvals: "bypassPermissions" }, variant.settings);
  fs.writeFileSync(path.join(program, "program.json"), `${JSON.stringify(settings, null, 2)}\n`);
  const say = path.join(instance.dir, "say.mjs");
  const started = new Date();
  instance.node(say, [program, "coordinator", spec.goal]);
  NOTE(`${name}: started`);
  let wrote = false;
  let allThreadsAt = 0;
  let noThreads = false;
  let quietSince = 0;
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    if (instance.answerTrust()) NOTE(`${name}: answered Claude's folder trust question`);
    // The user's words in two threads, once they have been at work a while.
    // A minute after the last thread came: they are in their slow suite then. (The suite takes 90 s,
    // under the two minutes Claude's shell waits for a command; a longer one was cut off and the
    // thread went off to run it detached, 2026-12-21.)
    if (spec.midRun && !wrote && threadsOf(program).length >= spec.threads && (allThreadsAt ||= Date.now()) && Date.now() - allThreadsAt > (spec.midRunAfterMs ?? 60_000)) {
      for (const message of spec.midRun) {
        const task = threadsOf(program).find((candidate) => message.thread.test(candidate));
        if (task) instance.node(say, [program, task, message.text]);
      }
      wrote = true;
      NOTE(`${name}: wrote in ${spec.midRun.length === 1 ? "a thread" : "two threads"}`);
    }
    if (settled(program, spec.threads) && (!spec.midRun || wrote)) {
      quietSince ||= Date.now();
      if (Date.now() - quietSince >= 45_000) break;
    } else quietSince = 0;
    // A coordinator that did the work itself (Claude Code's own subagents: every Sonnet start of a
    // goal that asked each thread for two suite rounds, 2026-12-21) makes no threads: once its turns have ended and it has been quiet a while, the
    // case is over without a verdict.
    if (!threadsOf(program).length && coordinatorIdle(program, 120_000)) { noThreads = true; break; }
  }
  const finished = Date.now() < deadline && !noThreads;
  NOTE(`${name}: ${finished ? "done" : noThreads ? "the coordinator made no threads" : "did not finish in time"}`);
  const report = JSON.parse(instance.agents(["project", "usage", "--program", program, "--since", started.toISOString(), "--json"]));
  const coordinator = report.records.find((row) => row.record === "coordinator");
  // Which CLI answered their MCP tools: one start for the coordinator and one for each thread.
  let mcpStarts = 0;
  try { mcpStarts = mcpStartsIn(fs.readFileSync(instance.mcpStarts, "utf8"), fs.realpathSync(work)); } catch { /* none started */ }
  const foreignTools = finished && agent === "claude" && mcpStarts < 1 + threadsOf(program).length;
  const error = noThreads ? "the coordinator made no threads" : foreignTools ? `${mcpStarts} of ${1 + threadsOf(program).length} agents had the MCP tools of the CLI under test` : undefined;
  const tokens = (sum) => (sum ? sum.tokens.input + sum.tokens.cachedRead + sum.tokens.cacheWrite + sum.tokens.output : 0);
  return {
    case: number, name: spec.name, variant: variant.label, finished: finished && !foreignTools, ...(error ? { error } : {}), mcpStarts,
    minutes: Math.round((Date.now() - started.getTime()) / 6_000) / 10,
    threads: threadsOf(program).length,
    coordinatorTurns: coordinator?.turns ?? 0,
    coordinatorTokens: tokens(coordinator),
    turns: report.total.turns,
    tokens: tokens(report.total),
    usd: Math.round(report.total.usd * 1000) / 1000,
    estimated: report.total.estimated,
    notRead: report.total.notRead,
    screenings: report.screener?.turns ?? 0,
    woke: report.screener?.woke ?? 0,
    doneTokens: tokens(report.coordinatorByCause.find((row) => row.cause === "done")),
    told: toldAfterDone(threadsOf(program).map((task) => ({ thread: task, entries: readLines(path.join(program, "tasks", task, "conversation.jsonl")) }))),
    causes: Object.fromEntries(report.coordinatorByCause.map((row) => [row.cause, row.turns])),
  };
}

async function runAll({ cases, variants, agent, model, cli, app, out, maxMs, keep = 10 }) {
  if (agent !== "claude") NOTE(`${agent}'s MCP tools are the installed CLI's, not those of the CLI under test`);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  const results = [];
  const lock = path.join(out, ".lock");
  const holder = Number(readJSON(lock, {}).pid);
  if (holder && holder !== process.pid && alive(holder)) return [{ error: `another usage-scenarios run (pid ${holder}) is using ${out}` }];
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  try {
    // One instance per CLI (a variant may be another build) and per rest time (a case that tests
    // the coordinator's rest gets its own, so the others' coordinators keep the real 30 minutes),
    // all in parallel, the cases of each in parallel too.
    const groups = [];
    for (const [cliDir, group] of groupBy(variants, (variant) => variant.cli ?? cli)) {
      for (const [timing, numbers] of groupBy(cases, (number) => `${CASES[number].restMs ?? 0} ${CASES[number].noteDueMs ?? 0}`)) {
        const [restMs, noteDueMs] = timing.split(" ").map(Number);
        const runs = numbers.flatMap((number) => group.filter((variant) => !variant.cases || variant.cases.includes(number)).map((variant) => ({ number, variant })));
        if (runs.length) groups.push({ cliDir, runs, restMs, noteDueMs });
      }
    }
    const before = hashes();
    const instances = [];
    const ran = await Promise.all(groups.map(async ({ cliDir, runs: planned, restMs, noteDueMs }) => {
      const own = planned[0].variant;
      const dir = path.join(out, `${stamp}-${own.cli ? own.label.replace(/[^A-Za-z0-9-]/g, "-") : path.basename(cliDir)}${restMs ? "-rest" : ""}${noteDueMs ? "-notes" : ""}`);
      fs.mkdirSync(dir, { recursive: true });
      const instance = new Instance(dir, { cli: cliDir, app: own.app ?? app, restMs, noteDueMs, work: path.join(out, "work") });
      instances.push(instance);
      fs.writeFileSync(path.join(dir, "say.mjs"), SAY);
      NOTE(`instance ${dir} (CLI ${own.commit ?? commitOf(cliDir)})`);
      let runs = [];
      try {
        runs = await Promise.all(planned.map(({ number, variant }) => runCase(instance, number, variant, { agent, model, maxMs }).catch((error) => ({ case: number, variant: variant.label, finished: false, error: String(error?.message ?? error).slice(0, 300) }))));
        runs = runs.map((run) => ({ ...run, cli: own.commit ?? commitOf(cliDir) }));
      } finally {
        NOTE(`${path.basename(dir)}: stopped ${instance.stop()} process(es)`);
      }
      fs.writeFileSync(path.join(dir, "results.json"), `${JSON.stringify(runs, null, 2)}\n`);
      // Its projects stay for a look (records, screenings); the agents' home goes.
      for (const sub of ["home", "bin"]) fs.rmSync(path.join(dir, sub), { recursive: true, force: true });
      return runs;
    }));
    results.push(...ran.flat().sort((a, b) => a.case - b.case));
    const forgot = instances.reduce((sum, instance) => sum + instance.forget(), 0);
    const after = hashes();
    const changed = Object.keys(before).filter((file) => before[file] !== after[file]);
    NOTE(`removed ${forgot} transcript folder(s)${changed.length ? `; CHANGED: ${changed.join(", ")}` : "; settings unchanged"}`);
    if (changed.length) results.push({ error: `settings changed during the run: ${changed.join(", ")}` });
    // The case folders' files go; the folders stay, so Claude trusts them on the next run.
    const work = path.join(out, "work");
    for (const name of fs.readdirSync(work)) {
      for (const entry of fs.readdirSync(path.join(work, name))) fs.rmSync(path.join(work, name, entry), { recursive: true, force: true });
    }
    pruneRuns(out, keep);
  } finally {
    fs.rmSync(lock, { force: true });
  }
  return results;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Keeps the newest `keep` runs under `out`. */
function pruneRuns(out, keep) {
  let names = [];
  try { names = fs.readdirSync(out).filter((name) => /^\d{8}T\d{6}-/.test(name)).sort(); } catch { return; }
  for (const name of names.slice(0, Math.max(0, names.length - keep))) fs.rmSync(path.join(out, name), { recursive: true, force: true });
}

function groupBy(items, key) {
  const map = new Map();
  for (const item of items) map.set(key(item), [...(map.get(key(item)) ?? []), item]);
  return map;
}

function commitOf(dir) {
  try { return sh("git", ["-C", dir, "rev-parse", "--short", "HEAD"]); } catch { return "unknown"; }
}

function printTable(results) {
  const rows = [["case", "variant", "coordinator turns", "turns", "tokens", "cost", "screened (woke)", "finished"]];
  for (const run of results.filter((item) => item.case)) {
    rows.push([`${run.case} ${run.name ?? ""}`, run.variant, String(run.coordinatorTurns ?? "–"), String(run.turns ?? "–"), run.tokens ? `${(run.tokens / 1e6).toFixed(2)}M` : "–", run.usd !== undefined ? `${run.estimated ? "≈ " : ""}$${run.usd.toFixed(2)}` : "–", run.screenings !== undefined ? `${run.screenings} (${run.woke})` : "–", run.finished ? "yes" : run.error ? `no: ${run.error}` : "no"]);
  }
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  console.log(rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join("  ")).join("\n"));
  for (const run of results.filter((item) => item.case && CASES[item.case].check)) {
    console.log(`case ${run.case} ${run.variant}: ${run.told?.length ? run.told.map((line) => `told ${line.thread} after its done: ${line.text}`).join("\n  ") : "told no done thread anything"}`);
  }
  for (const item of results.filter((entry) => !entry.case && entry.error)) console.log(`! ${item.error}`);
}

// --- quick, against the newest release ---------------------------------------------------------

export const QUICK_CASES = [2, 4];
export const TOKEN_JUMP = 0.3;

/** Coordinator turns a case may add to its baseline before it counts: at least two, or half.
 *  Unchanged code gave case 2 three to five turns and case 4 three to six (2026-12-21). */
export const TURN_SLACK = (base) => Math.max(2, Math.round(base * 0.5));

/** What jumped against the baseline: coordinator turns up by more than TURN_SLACK, or tokens up by
 *  more than TOKEN_JUMP. */
export function jumps(baseline, results) {
  const found = [];
  for (const run of results.filter((item) => item.case && item.finished)) {
    const base = baseline?.cases?.[run.case];
    if (!base) continue;
    if (run.coordinatorTurns > base.coordinatorTurns + TURN_SLACK(base.coordinatorTurns)) found.push({ case: run.case, what: `coordinator turns ${base.coordinatorTurns} → ${run.coordinatorTurns}` });
    else if (base.tokens > 0 && run.tokens > base.tokens * (1 + TOKEN_JUMP)) found.push({ case: run.case, what: `tokens ${(base.tokens / 1e6).toFixed(2)}M → ${(run.tokens / 1e6).toFixed(2)}M` });
  }
  return found;
}

/** The mean of each case's finished runs, as `jumps` takes it (a baseline and a build alike). */
export function meanOf(runs) {
  const mean = (list, key) => list.reduce((sum, run) => sum + (run[key] ?? 0), 0) / list.length;
  return Object.fromEntries([...groupBy(runs.filter((run) => run.case && run.finished), (run) => run.case)].map(([number, list]) => [number, {
    runs: list.length, coordinatorTurns: Math.round(mean(list, "coordinatorTurns") * 10) / 10, ...(list.some((run) => run.coordinatorTokens) ? { coordinatorTokens: Math.round(mean(list, "coordinatorTokens")) } : {}), tokens: Math.round(mean(list, "tokens")), usd: Math.round(mean(list, "usd") * 1000) / 1000,
  }]));
}

/** The cases a build lacks runs for, each as often as it lacks them. */
export function missingRuns(runs, wanted) {
  return QUICK_CASES.flatMap((number) => Array(Math.max(0, wanted - runs.filter((run) => run.case === number && run.finished).length)).fill(number));
}

/** The newest published Mac release: `windows-` tags are the Windows app's, in the same repository. */
export function newestMacRelease(tags) {
  return tags.find((tag) => /^build-\d{8}-[0-9a-f]+$/.test(tag));
}

/** What makes two runs comparable besides the build: what a case does, the agent and its version. */
function rigOf({ agent, model }) {
  let version = "unknown";
  try { version = sh(agent, ["--version"]); } catch { /* the run says it */ }
  return crypto.createHash("sha256").update([JSON.stringify(CASES), fixture, Instance, SAY, settled, runCase].map(String).join("\n")).update(`${agent} ${model} ${version}`).digest("hex").slice(0, 12);
}

const CLI_SOURCES = ["src", "extensions", "web", "package-lock.json"];

/** What of two commits can change a project's spend: the CLI's sources and the app's skills. */
function buildKey(cli, cliRef, app, appRef) {
  const trees = [...CLI_SOURCES.map((name) => [cli, `${cliRef}:${name}`]), [app, `${appRef}:skills`]].map(([dir, tree]) => sh("git", ["-C", dir, "rev-parse", tree]));
  return crypto.createHash("sha256").update(trees.join(" ")).digest("hex").slice(0, 16);
}

/** Builds the CLI. Without its web client (dist-web) no Chat starts: the agents then run in their
 *  terminal interface, whose first turn read 22,000 tokens more (2026-12-22). */
function buildCli(cli) {
  sh("npm", ["run", "-s", "build"], { cwd: cli });
  if (!fs.existsSync(path.join(cli, "dist-web", "acp-view"))) sh("npm", ["run", "-s", "build:web"], { cwd: cli });
}

/** `key` is empty for a checkout with changes of its own: its runs say nothing about a commit, so
 *  they are not kept. */
function buildOf(cli, app) {
  buildCli(cli);
  const status = (dir, ...paths) => sh("git", ["-C", dir, "status", "--porcelain", "--", ...paths]);
  return { label: commitOf(cli), cli, app, key: status(cli, ...CLI_SOURCES) || status(app, "skills") ? "" : buildKey(cli, "HEAD", app, "HEAD") };
}

/** The release's CLI, built, and its app's skills, in <out>/releases/<tag> (only the newest stays). */
function releaseBuild(tag, { cli, app, out }) {
  const git = (dir, ...args) => sh("git", ["-C", dir, ...args]);
  try { git(app, "rev-parse", "-q", "--verify", `refs/tags/${tag}`); } catch { git(app, "fetch", "-q", "origin", `refs/tags/${tag}:refs/tags/${tag}`); }
  const commit = git(app, "show", `refs/tags/${tag}:agents-cli.lock`).split("\n").filter((line) => /^[0-9a-f]{40}$/.test(line.trim())).at(-1)?.trim();
  if (!commit) throw new Error(`${tag} pins no agents CLI`);
  try { git(cli, "cat-file", "-e", `${commit}^{commit}`); } catch { git(cli, "fetch", "-q", "origin"); }
  const root = path.join(out, "releases");
  const dir = path.join(root, tag);
  const build = { label: tag, commit: commit.slice(0, 7), cli: path.join(dir, "cli"), app: path.join(dir, "app"), key: buildKey(cli, commit, app, `refs/tags/${tag}`) };
  if (fs.existsSync(path.join(dir, "ready"))) return build;
  fs.rmSync(root, { recursive: true, force: true });
  for (const [repo, ref, target, paths] of [[cli, commit, build.cli, []], [app, `refs/tags/${tag}`, build.app, ["skills"]]]) {
    fs.mkdirSync(target, { recursive: true });
    const tar = path.join(dir, "source.tar");
    git(repo, "archive", "-o", tar, ref, ...paths);
    sh("tar", ["-xf", tar, "-C", target]);
    fs.rmSync(tar);
  }
  NOTE(`building ${tag}'s CLI ${build.commit}`);
  sh("npm", ["ci", "--silent", "--no-audit", "--no-fund"], { cwd: build.cli });
  buildCli(build.cli);
  fs.writeFileSync(path.join(dir, "ready"), "");
  return build;
}

function publishedRelease(app) {
  const tag = newestMacRelease(sh("gh", ["release", "list", "--exclude-drafts", "--limit", "50", "--json", "tagName", "-q", ".[].tagName"], { cwd: app }).split("\n"));
  if (!tag) throw new Error("no published Mac release found");
  return tag;
}

async function quick(options) {
  let release;
  try { release = releaseBuild(options.release || publishedRelease(options.app), options); } catch (error) {
    console.log(`No release to compare with, so no verdict: ${String(error?.message ?? error).slice(0, 300)}`);
    return 3;
  }
  const file = path.join(options.out, "measured.json");
  const rig = rigOf(options);
  const now = buildOf(options.cli, options.app);
  const kept = readJSON(file, []).filter((run) => run.rig === rig);
  const have = new Map([release, now].map((build) => [build, options.fresh || !build.key ? [] : kept.filter((run) => run.build === build.key)]));
  /** Runs what either build lacks to have `wanted` of each case, side by side. */
  const measure = async (wanted) => {
    // A case that made no threads or did not finish says nothing: once more, then no verdict.
    for (let attempt = 0; attempt < wanted + 1; attempt += 1) {
      const lacking = [release, now].map((build) => [build, [...new Set(missingRuns(have.get(build), wanted))]]).filter(([, cases]) => cases.length);
      if (!lacking.length) return true;
      const cases = [...new Set(lacking.flatMap(([, numbers]) => numbers))];
      const variants = lacking.map(([build, numbers]) => ({ name: build === release ? "release" : "as-is", label: build.label, commit: build.commit, settings: {}, cli: build.cli, app: build.app, cases: numbers }));
      const runs = await runAll({ ...options, cases, variants });
      printTable(runs);
      if (runs.some((run) => !run.case && run.error)) return false;
      const fresh = [];
      for (const [build] of lacking) {
        const own = runs.filter((run) => run.variant === build.label && run.finished);
        have.get(build).push(...own);
        if (build.key) fresh.push(...own.map((run) => ({ rig, build: build.key, label: build.label, at: new Date().toISOString(), case: run.case, finished: true, coordinatorTurns: run.coordinatorTurns, tokens: run.tokens, usd: run.usd, estimated: run.estimated })));
      }
      fs.writeFileSync(file, `${JSON.stringify([...readJSON(file, []), ...fresh].slice(-200), null, 2)}\n`);
    }
    return [release, now].every((build) => !missingRuns(have.get(build), wanted).length);
  };
  const compared = () => {
    const [before, after] = [release, now].map((build) => meanOf(have.get(build)));
    for (const number of QUICK_CASES) {
      const text = (mean) => `${mean.coordinatorTurns} coordinator turns, ${(mean.tokens / 1e6).toFixed(2)}M, $${mean.usd.toFixed(2)} (${mean.runs} run${mean.runs > 1 ? "s" : ""})`;
      console.log(`case ${number}: ${release.label} ${text(before[number])} → ${now.label} ${text(after[number])}`);
    }
    return jumps({ cases: before }, Object.entries(after).map(([number, mean]) => ({ case: Number(number), finished: true, ...mean })));
  };
  const words = (found) => found.map((jump) => `case ${jump.case}: ${jump.what}`).join("; ");
  if (!(await measure(options.runs))) { console.log("A use case did not finish: no verdict."); return 3; }
  // Exact figures come from the agents' Chat, estimates from their terminals: one of each is a
  // difference in how they ran, not in what the build spends.
  const estimated = [release, now].map((build) => have.get(build).some((run) => run.estimated));
  if (estimated[0] !== estimated[1]) { console.log(`Only ${estimated[0] ? release.label : now.label}'s figures are estimates: its agents did not run as the other's did, so no verdict.`); return 3; }
  let found = compared();
  if (found.length && options.runs < 2) {
    console.log(`Over the limit once (${words(found)}): two runs of each decide.`);
    if (!(await measure(2))) { console.log("A use case did not finish: no verdict."); return 3; }
    found = compared();
  }
  if (found.length) { console.log(`Clear jump against ${release.label}: ${words(found)}.`); return 2; }
  console.log(`No clear jump against ${release.label} (CLI ${release.commit}).`);
  return 0;
}

// --- changed ---------------------------------------------------------------------------------

/** A glob as watched-paths writes it: `*` within a folder, `**` across folders. */
export function globMatches(glob, file) {
  const pattern = glob.split("**").map((part) => part.split("*").map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*");
  return new RegExp(`^${pattern}$`).test(file);
}

export function watchedPaths(text = fs.readFileSync(path.join(HERE, "watched-paths"), "utf8")) {
  return text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#")).map((line) => {
    const [repo, glob] = line.split(/\s+/, 2);
    return { repo, glob };
  });
}

export function hits(watched, changes) {
  return changes.flatMap(({ repo, file }) => (watched.some((entry) => entry.repo === repo && globMatches(entry.glob, file)) ? [`${repo} ${file}`] : []));
}

function changed(from, to, options) {
  const files = (dir, a, b) => sh("git", ["-C", dir, "diff", "--name-only", `${a}..${b}`]).split("\n").filter(Boolean);
  const changes = [];
  if (from && to) changes.push(...files(options.cli, from, to).map((file) => ({ repo: "cli", file })));
  if (options.app && options.appFrom && options.appTo) changes.push(...files(options.app, options.appFrom, options.appTo).map((file) => ({ repo: "app", file })));
  const found = hits(watchedPaths(), changes);
  for (const line of found) console.log(line);
  return found.length ? 1 : 0;
}

// --- the command line ------------------------------------------------------------------------

function option(words, name, fallback) {
  const at = words.indexOf(name);
  return at >= 0 ? words[at + 1] : fallback;
}

async function main(words) {
  const command = words[0];
  const cli = path.resolve(option(words, "--cli", REPO).split(",")[0]);
  const appGuess = [process.env.AGENTS_APP_CHECKOUT, path.resolve(REPO, "..", "agents-app"), path.resolve(REPO, "..", "agents-next")].find((dir) => dir && fs.existsSync(path.join(dir, "skills", "agents-next")));
  const app = path.resolve(option(words, "--app", appGuess ?? "").split(",")[0]);
  const out = path.resolve(option(words, "--out", path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "agents-usage-scenarios")));
  if (command === "changed") return changed(words[1], words[2], { cli, app: option(words, "--app"), appFrom: option(words, "--app-from"), appTo: option(words, "--app-to") });
  if (command !== "run" && command !== "quick") {
    console.error("usage-scenarios run|quick|changed (see the header of this file)");
    return 64;
  }
  if (!fs.existsSync(path.join(app, "skills", "agents-next"))) { console.error("usage-scenarios needs the app checkout: --app <dir> (its skills/agents-next)"); return 64; }
  for (const dir of option(words, "--cli", REPO).split(",")) {
    if (!fs.existsSync(path.join(path.resolve(dir), "dist", "cli.js"))) { console.error(`No built CLI in ${dir} (npm run build there first)`); return 64; }
  }
  const agent = option(words, "--agent", "claude");
  if (agent === "copilot" && !words.includes("--copilot-ok")) { console.error("Copilot bills a work account: pass --copilot-ok when that is meant."); return 64; }
  const model = option(words, "--model", agent === "claude" ? "sonnet" : undefined);
  const maxMs = Number(option(words, "--max-minutes", "25")) * 60_000;
  fs.mkdirSync(out, { recursive: true });
  const options = { cli, app, out, agent, model, maxMs };
  if (command === "quick") return quick({ ...options, runs: Math.max(1, Number(option(words, "--runs", "1")) || 1), release: option(words, "--release"), fresh: words.includes("--fresh") });
  const cases = option(words, "--cases", "1,2,3,4,5").split(",").map(Number).filter((number) => CASES[number]);
  let variants = [{ label: "as-is", settings: {} }];
  const compare = option(words, "--compare");
  if (compare) {
    const [key, values] = compare.split("=");
    variants = values.split(",").map((value) => ({ label: `${key}=${value}`, settings: { [key]: value } }));
  }
  const clis = option(words, "--cli", "").split(",").filter(Boolean);
  const apps = option(words, "--app", "").split(",").filter(Boolean).map((dir) => path.resolve(dir));
  if (apps.length > 1 && (apps.length !== clis.length || !apps.every((dir) => fs.existsSync(path.join(dir, "skills", "agents-next"))))) { console.error("--app takes one app checkout, or one for each --cli"); return 64; }
  if (clis.length > 1) variants = clis.map((dir, at) => ({ label: commitOf(path.resolve(dir)), settings: {}, cli: path.resolve(dir), ...(apps.length > 1 ? { app: apps[at] } : {}) }));
  const rounds = Math.max(1, Number(option(words, "--runs", "1")) || 1);
  const results = [];
  for (let round = 1; round <= rounds; round += 1) {
    if (rounds > 1) console.log(`round ${round} of ${rounds}`);
    const ran = await runAll({ ...options, cases, variants, keep: 10 * rounds });
    printTable(ran);
    results.push(...ran);
    // Another run holds the folder, or the user's settings changed: no more rounds.
    if (ran.some((run) => !run.case)) break;
  }
  if (rounds > 1) for (const [label, runs] of groupBy(results.filter((run) => run.case), (run) => run.variant)) for (const [number, mean] of Object.entries(meanOf(runs))) console.log(`case ${number} ${label}: mean ${JSON.stringify(mean)}`);
  return results.some((run) => run.case && !run.finished) ? 3 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });
}
