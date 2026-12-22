#!/usr/bin/env node
// Typical use cases of a project, run in a private instance with real agents, to measure what a
// change does to token spend (Peter, 2026-12-21: "a local test of typical use cases", run "when
// development touched something that can affect token spend").
//
//   usage-scenarios run [--cases 1,2,3,4,5] [--agent claude] [--model sonnet] [--write-baseline]
//                       [--compare key=a,b | --cli <dirA>,<dirB>] [--app <dir>] [--out <dir>]
//   usage-scenarios quick [--app <dir>] [--out <dir>] [--cli <dir>]
//       use cases 2 and 4 with Claude Sonnet, against <out>/baseline.json: exit 2 on a clear jump a
//       second run confirms (coordinator turns up by more than two or half, tokens by more than 30 %), 3 when a
//       run did not finish, 0 otherwise (a first run only writes the baseline).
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
  return Object.fromEntries(files.map((file) => {
    try { return [file, crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 12)]; } catch { return [file, "none"]; }
  }));
}

function fixture(work) {
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(path.join(work, "src"), { recursive: true });
  fs.mkdirSync(path.join(work, "test"), { recursive: true });
  fs.writeFileSync(path.join(work, "package.json"), `${JSON.stringify({ name: "shop", version: "0.1.0", type: "module", scripts: { test: "node --test" } }, null, 2)}\n`);
  fs.writeFileSync(path.join(work, "src", "cart.js"), "// A tiny shopping cart.\nexport function total(items) {\n  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n}\n");
  fs.writeFileSync(path.join(work, "test", "cart.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/cart.js";\ntest("total adds price times quantity", () => {\n  assert.equal(total([{ price: 10, quantity: 2 }, { price: 5, quantity: 1 }]), 25);\n});\n');
  fs.writeFileSync(path.join(work, "test", "integration.test.js"), '// The checkout integration suite: drives the cart against the payment sandbox. Slow by nature\n// (about a minute and a half); run it with the rest before calling a change done.\nimport { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/cart.js";\ntest("checkout against the payment sandbox", { timeout: 300_000 }, async () => {\n  await new Promise((resolve) => setTimeout(resolve, 90_000));\n  assert.equal(total([{ price: 100, quantity: 3 }]), 300);\n});\n');
  fs.writeFileSync(path.join(work, "README.md"), "# Shop\n\nA tiny shop library.\n\n`npm test` runs the whole suite, including the checkout integration suite, which takes about a minute and a half.\n");
  sh("git", ["init", "-q"], { cwd: work });
  sh("git", ["add", "-A"], { cwd: work });
  sh("git", ["-c", "user.name=Usage Scenarios", "-c", "user.email=usage-scenarios@example.invalid", "commit", "-qm", "Start"], { cwd: work });
}

class Instance {
  constructor(dir, { cli, app, restMs, work }) {
    this.dir = dir;
    this.cli = cli;
    this.work = work;
    fs.mkdirSync(work, { recursive: true });
    this.socket = path.join(dir, "sock");
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    for (const sub of ["home", "projects"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    const agents = path.join(dir, "bin", "agents");
    fs.writeFileSync(agents, `#!/bin/bash\nexec "${process.execPath}" "${path.join(cli, "dist", "cli.js")}" "$@"\n`);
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
      AGENTS_THREAD_NOTE_DUE_MS: "40000",
      AGENTS_MANAGED_CLI_ROOT: path.join(os.homedir(), ".agents", "agents-cli"), AGENTS_SKIP_CODEX_UPDATE_PREFLIGHT: "1",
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
        .filter((line) => line.includes(this.dir) || line.includes(this.work))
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

/** Whether the coordinator has had a turn, is out of it, and its record has been quiet for `ms`. */
function coordinatorIdle(program, ms) {
  const entries = readLines(path.join(program, "conversation.jsonl"));
  const turns = entries.filter((entry) => entry.kind === "turn");
  if (!turns.length || turns.at(-1).phase !== "end") return false;
  return Date.now() - (Date.parse(entries.at(-1)?.at ?? "") || Date.now()) >= ms;
}

async function runCase(instance, number, variant, { agent, model, maxMs }) {
  const spec = CASES[number];
  const name = `case${number}-${variant.label}`.replace(/[^A-Za-z0-9-]/g, "-");
  const work = path.join(instance.work, name);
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
    if (spec.midRun && !wrote && threadsOf(program).length >= spec.threads && (allThreadsAt ||= Date.now()) && Date.now() - allThreadsAt > 60_000) {
      for (const message of spec.midRun) {
        const task = threadsOf(program).find((candidate) => message.thread.test(candidate));
        if (task) instance.node(say, [program, task, message.text]);
      }
      wrote = true;
      NOTE(`${name}: wrote in two threads`);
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
  const tokens = (sum) => (sum ? sum.tokens.input + sum.tokens.cachedRead + sum.tokens.cacheWrite + sum.tokens.output : 0);
  return {
    case: number, name: spec.name, variant: variant.label, finished, ...(noThreads ? { error: "the coordinator made no threads" } : {}),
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
    causes: Object.fromEntries(report.coordinatorByCause.map((row) => [row.cause, row.turns])),
  };
}

async function runAll({ cases, variants, agent, model, cli, app, out, maxMs }) {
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
      for (const [restMs, numbers] of groupBy(cases, (number) => CASES[number].restMs ?? 0)) groups.push({ cliDir, group, restMs, numbers });
    }
    const before = hashes();
    const instances = [];
    const ran = await Promise.all(groups.map(async ({ cliDir, group, restMs, numbers }) => {
      const dir = path.join(out, `${stamp}-${path.basename(cliDir)}${restMs ? "-rest" : ""}`);
      fs.mkdirSync(dir, { recursive: true });
      const instance = new Instance(dir, { cli: cliDir, app, restMs, work: path.join(out, "work") });
      instances.push(instance);
      fs.writeFileSync(path.join(dir, "say.mjs"), SAY);
      NOTE(`instance ${dir} (CLI ${commitOf(cliDir)})`);
      let runs = [];
      try {
        runs = await Promise.all(numbers.flatMap((number) => group.map((variant) => runCase(instance, number, variant, { agent, model, maxMs }).catch((error) => ({ case: number, variant: variant.label, finished: false, error: String(error?.message ?? error).slice(0, 300) })))));
        runs = runs.map((run) => ({ ...run, cli: commitOf(cliDir) }));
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
    pruneRuns(out, 6);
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
  for (const item of results.filter((entry) => !entry.case && entry.error)) console.log(`! ${item.error}`);
}

// --- quick, against the baseline -------------------------------------------------------------

export const QUICK_CASES = [2, 4];
export const TOKEN_JUMP = 0.3;

/** Coordinator turns a case may add to its baseline before it counts: at least two, or half.
 *  Unchanged code gave case 2 three to five turns and case 4 three to six (2026-12-21). */
export const TURN_SLACK = (base) => Math.max(2, Math.round(base * 0.5));

/** What jumped in a run against the baseline: coordinator turns up by more than TURN_SLACK, or
 *  tokens up by more than TOKEN_JUMP (a second run confirms either). */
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

function baselineOf(results, cli) {
  return {
    cli, at: new Date().toISOString(),
    cases: Object.fromEntries(results.filter((run) => run.case && run.finished).map((run) => [run.case, { coordinatorTurns: run.coordinatorTurns, tokens: run.tokens, usd: run.usd, screenings: run.screenings }])),
  };
}

async function quick(options) {
  const file = path.join(options.out, "baseline.json");
  const baseline = readJSON(file, undefined);
  const variant = { label: "as-is", settings: {} };
  let first = await runAll({ ...options, cases: QUICK_CASES, variants: [variant] });
  printTable(first);
  // A coordinator that made no threads says nothing about spend: those cases once more.
  const retry = first.filter((run) => run.case && run.error === "the coordinator made no threads").map((run) => run.case);
  if (retry.length) {
    console.log(`The coordinator made no threads in case ${retry.join(", ")}: running it once more.`);
    const again = await runAll({ ...options, cases: retry, variants: [variant] });
    printTable(again);
    first = [...first.filter((run) => !retry.includes(run.case)), ...again];
  }
  if (first.some((item) => !item.case && item.error)) return 3;
  if (first.some((run) => run.case && !run.finished)) { console.log("A use case did not finish: no verdict, baseline kept."); return 3; }
  if (!baseline) {
    fs.writeFileSync(file, `${JSON.stringify(baselineOf(first, commitOf(options.cli)), null, 2)}\n`);
    console.log(`No baseline yet: wrote ${file}.`);
    return 0;
  }
  let found = jumps(baseline, first);
  if (found.length) {
    console.log(`Against the baseline (CLI ${baseline.cli}): ${found.map((jump) => `case ${jump.case}: ${jump.what}`).join("; ")}. Running those again.`);
    const again = await runAll({ ...options, cases: [...new Set(found.map((jump) => jump.case))], variants: [variant] });
    printTable(again);
    found = jumps(baseline, again).filter((jump) => found.some((before) => before.case === jump.case));
    if (found.length) {
      console.log(`Clear jump, confirmed: ${found.map((jump) => `case ${jump.case}: ${jump.what}`).join("; ")}.`);
      return 2;
    }
    console.log("The second run did not jump: noise. Baseline kept.");
    return 0;
  }
  fs.writeFileSync(file, `${JSON.stringify(baselineOf(first, commitOf(options.cli)), null, 2)}\n`);
  console.log(`No clear jump against CLI ${baseline.cli}; baseline now this run.`);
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
  const app = path.resolve(option(words, "--app", appGuess ?? ""));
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
  if (command === "quick") return quick(options);
  const cases = option(words, "--cases", "1,2,3,4,5").split(",").map(Number).filter((number) => CASES[number]);
  let variants = [{ label: "as-is", settings: {} }];
  const compare = option(words, "--compare");
  if (compare) {
    const [key, values] = compare.split("=");
    variants = values.split(",").map((value) => ({ label: `${key}=${value}`, settings: { [key]: value } }));
  }
  const clis = option(words, "--cli", "").split(",").filter(Boolean);
  if (clis.length > 1) variants = clis.map((dir) => ({ label: commitOf(path.resolve(dir)), settings: {}, cli: path.resolve(dir) }));
  const results = await runAll({ ...options, cases, variants });
  printTable(results);
  // A run of the quick cases with the defaults can stand as the baseline quick compares with.
  if (words.includes("--write-baseline")) {
    const quickRuns = results.filter((run) => QUICK_CASES.includes(run.case) && run.finished);
    if (quickRuns.length === QUICK_CASES.length) {
      fs.writeFileSync(path.join(out, "baseline.json"), `${JSON.stringify(baselineOf(quickRuns, commitOf(cli)), null, 2)}\n`);
      console.log(`Baseline: ${path.join(out, "baseline.json")}`);
    } else console.log("Not every quick case finished: no baseline written.");
  }
  return results.some((run) => run.case && !run.finished) ? 3 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });
}
