import { TMuxUnanswered } from "../tmux-server.js";
import { hasServerToWatch } from "./supervisor.js";
import { takeLock } from "./file-lock.js";
// The agents' home on a private tmux server (never the user's): TMUX unset, its own socket.
import { backgroundWaitMs, writeBackground } from "../background-work.js";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { runTMux } from "./panes.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BEGIN_MS, homeHasRuns, COORDINATOR_ADDRESS, closeEndedWindows, unbegunMessage, endGoneRuns, ensureHome, followSettings, recordAddress, GONE_GRACE_MS, HANDOVER_SILENT_MS, SWITCH_SILENT_MS, turnShowsLife, unansweredMessage, STALE_WORKING_MS, turnOverOnScreen, handsOver, recordOfAddress, isCoordinatorAddress, tellFailures, HELD_MS, liveRuns, RESOLVED_TURN_MS, menuAsks, noteNotices, noteTerminalTurns, noteTerminalWaits, SILENT_MS, homeSessionName, homeTick, REST_IDLE_MS, COMPACT_WAIT_MS, REST_COMPACT_TOKENS, REST_COMPACT_WARM_MS, restCompactTokens, restSubagent, restAfterTurn, runningSubagent, startSubagent } from "./home.js";
import { runAgentResolve } from "./thread-commands.js";
import { coordinationPaneRecords } from "./program.js";
import { statusRows } from "./report.js";
import { writeOwnReport } from "./supervisor-control.js";
import { markUnresolved } from "./threads.js";
import { appendEntry, appendRun, updateRun } from "./record.js";
import { startMessageText } from "./start-message.js";
import { writeQuestion } from "./questions.js";
import { openCard, openNotice, readRecord, readRuns, recordDir, rowLine } from "./record.js";
import { resumeLaunch } from "./record-resume.js";
import { coordinatorFor, subagentFor, deliverToRecord, freshPrompt, oneAtATime, openAgent, startAfresh, recordAgent, runProjectNew, setRunningSetting, stopRecord, workCutOff } from "./record-send.js";
import { writeRestCompaction, writeSettings } from "./agent-settings.js";
import { forwardedMessage, forwardText } from "./forward.js";
import { screenErrorLine } from "./delivery.js";
import { enqueueMessage, enqueueRider, queueNames, readQueued, settleScreened } from "./messages.js";
import { typeQueuedLines } from "./ask.js";
import { parseEnvelopeLine } from "../agent-envelope.js";

/** A time past the grace a just-started run gets before its window counts as gone. */
const later = () => new Date(Date.now() + GONE_GRACE_MS + 1);

/** The project's agent: a stand-in that only waits, never the machine's own, which would start for
 *  real (or be missing, and end at once). */
const STAND_IN = "kiro-cli";

/** Agents that were resumed, each in its own way, and what a project they make runs. */
const RESUMED_CALLERS = [
  ["claude --model opus --effort high --permission-mode auto --resume SESSION", "claude --model opus --effort high --permission-mode auto"],
  ["claude --session-id SESSION --model opus", "claude --model opus"],
  ["codex -m gpt-test resume -c model_reasoning_effort=high -a never SESSION", "codex -m gpt-test -c model_reasoning_effort=high -a never"],
  ["kiro-cli chat --trust-all-tools --resume-id SESSION", "kiro-cli chat --trust-all-tools"],
  ["opencode --auto --session SESSION", "opencode --auto"],
  ["copilot --allow-all-tools --resume=SESSION", "copilot --allow-all-tools"],
  ["pi --thinking high --session SESSION", "pi --thinking high"],
];

let root: string;
let program: string;
let socket: string;
const saved = { socket: process.env.AGENTS_APP_TMUX_SOCKET, tmux: process.env.TMUX, state: process.env.AGENTS_STATE_DIR, path: process.env.PATH };
const tmux = (...args: string[]) => execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" }).trim();
const runUUID = (pane: string) => tmux("show-options", "-p", "-v", "-t", pane, "@agents_uuid");

beforeEach(() => {
  root = fs.mkdtempSync(path.join("/tmp", "home-"));
  socket = path.join(root, "s");
  program = path.join(root, "programs", "shop");
  fs.mkdirSync(program, { recursive: true });
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder: root, agent: STAND_IN }));
  delete process.env.TMUX;
  process.env.AGENTS_APP_TMUX_SOCKET = socket;
  // The panes' hook states are the test's own: none of the machine's panes of the same number.
  process.env.AGENTS_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.AGENTS_STATE_DIR, { recursive: true });
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, STAND_IN), "#!/bin/sh\nexec cat\n", { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${saved.path}`;
  execFileSync("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "work", "sh"]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  spawnSync("tmux", ["-S", socket, "kill-server"]);
  if (saved.socket === undefined) delete process.env.AGENTS_APP_TMUX_SOCKET; else process.env.AGENTS_APP_TMUX_SOCKET = saved.socket;
  if (saved.tmux !== undefined) process.env.TMUX = saved.tmux;
  process.env.PATH = saved.path;
  if (saved.state === undefined) delete process.env.AGENTS_STATE_DIR; else process.env.AGENTS_STATE_DIR = saved.state;
  fs.rmSync(root, { recursive: true, force: true });
});

/** A server that lives and has its queue of connections full: it refuses as one that is not there.
 *  Answers what lets it go on. macOS only: Linux lets a client wait for room in the queue instead. */
function overwhelm(server: number) {
  process.kill(server, "SIGSTOP");
  const waiting = spawn(process.execPath, ["-e", `
    const net = require("node:net"); let open = 0;
    const next = () => { const s = net.connect(${JSON.stringify(socket)}, () => { if (++open < 1000) next(); }); s.on("error", () => undefined); };
    next(); setInterval(() => {}, 1000);`], { stdio: "ignore" });
  const refused = () => /no server running/.test(spawnSync("tmux", ["-S", socket, "list-sessions"], { encoding: "utf8", timeout: 1000, killSignal: "SIGKILL" }).stderr);
  for (const end = Date.now() + 10_000; !refused() && Date.now() < end;) { /* filling */ }
  expect(refused()).toBe(true);
  return () => { waiting.kill(); process.kill(server, "SIGCONT"); };
}

/** Stand-ins for every agent, and for the CLI that would run one under its view: none starts for real. */
function standInAgents() {
  const put = (name: string, script: string) => fs.writeFileSync(path.join(root, "bin", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  for (const name of ["claude", "codex", "opencode", "copilot", "pi"]) put(name, "exec cat");
  put("agents", '[ "$1" = acp-agents ] && exit 1\nexec cat');
  vi.stubEnv("AGENTS_APP_AGENTS_BIN", path.join(root, "bin", "agents"));
}

describe("the agents' home", () => {
  it("is one hidden session per project, made once", () => {
    expect(ensureHome(program)).toBe("_agents_Shop · agents");
    expect(ensureHome(program)).toBe("_agents_Shop · agents");
    expect(tmux("list-sessions", "-F", "#{session_name}").split("\n").sort()).toEqual(["_agents_Shop · agents", "work"]);
    expect(tmux("show-options", "-v", "-t", "_agents_Shop · agents", "@agents_hidden")).toBe("1");
    expect(homeSessionName(program)).toBe("_agents_Shop · agents");
  });

  it("is made again when it closes with its last pane just as a subagent starts in it", () => {
    ensureHome(program);
    const real = execFileSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim();
    // Its last pane closes between the look for it and the first window asked for.
    fs.writeFileSync(path.join(root, "bin", "tmux"), `#!/bin/sh
case "$*" in *new-window*) [ -e '${root}/closed' ] || { touch '${root}/closed'; '${real}' -S '${socket}' kill-session -t '=${homeSessionName(program)}'; } ;; esac
exec '${real}' "$@"
`, { mode: 0o755 });
    const started = startSubagent(program, undefined, { command: "cat", agent: "kiro-cli" });
    expect(fs.existsSync(path.join(root, "closed"))).toBe(true);
    expect(runningSubagent(program, undefined)?.run).toBe(started.run);
  });

  it("keeps two projects of the same name apart in their shared home: the other's coordinator is not this one's", () => {
    const twin = path.join(root, "projects", "shop");
    fs.mkdirSync(twin, { recursive: true });
    fs.writeFileSync(path.join(twin, "program.json"), JSON.stringify({ name: "Shop", folder: root }));
    expect(homeSessionName(twin)).toBe(homeSessionName(program));
    const theirs = startSubagent(twin, undefined, { command: "cat", agent: "kiro-cli" });
    expect(runningSubagent(twin, undefined)).toMatchObject({ run: theirs.run });
    expect(runningSubagent(program, undefined)).toBeUndefined();
    // Its tick sees none of the other's windows and writes nothing in this one's record.
    expect(homeTick(program, () => undefined)).toBe(0);
    expect(readRecord(recordDir(program))).toEqual([]);
    const mine = startSubagent(program, undefined, { command: "cat", agent: "claude" });
    expect(runningSubagent(program, undefined)).toMatchObject({ run: mine.run });
    expect(runningSubagent(twin, undefined)).toMatchObject({ run: theirs.run });
  });

  it("never takes a window whose run its record does not have for its subagent, and closes it", () => {
    const started = startSubagent(program, undefined, { command: "cat", agent: "copilot" });
    // Its record loses the run (a start that went wrong before it was written, in an older CLI).
    fs.rmSync(path.join(recordDir(program), "runs.jsonl"));
    expect(runningSubagent(program, undefined)).toBeUndefined();
    expect(homeTick(program, () => undefined)).toBe(0);
    expect(tmux("list-windows", "-a", "-F", "#{window_id}").split("\n")).not.toContain(started.window);
  });

  it("starts a thread's subagent in a window of its own, finds it, and rests it", () => {
    const started = startSubagent(program, "ph-03", { command: "cat", agent: "test", why: "the user wrote" });
    expect(runningSubagent(program, "ph-03")).toMatchObject({ window: started.window, run: started.run });
    expect(runningSubagent(program, undefined)).toBeUndefined();
    expect(tmux("show-options", "-p", "-v", "-t", started.pane, "@agents_role")).toBe("worker");
    expect(readRuns(recordDir(program, "ph-03"))).toEqual([expect.objectContaining({ id: started.run, agent: "test", start: "fresh", window: started.window })]);
    expect(restSubagent(program, "ph-03")).toBe(true);
    expect(runningSubagent(program, "ph-03")).toBeUndefined();
    expect(readRuns(recordDir(program, "ph-03"))[0].endedAt).toEqual(expect.any(String));
  });

  it("closes what a subagent asked when it ends, so its thread no longer waits on the user", () => {
    const started = startSubagent(program, "ph-03", { command: "cat", agent: "test" });
    const dir = recordDir(program, "ph-03");
    appendEntry(dir, { kind: "card", card: "perm-1", ask: "permission", run: started.run, options: ["Allow"], text: "May it: ls?" } as never);
    expect(openCard(readRecord(dir))?.card).toBe("perm-1");
    // What it asked the user with its own question tool is theirs to answer all the same.
    appendEntry(dir, { kind: "card", card: "q-1", ask: "question", run: started.run, native: true, text: "Which font?" });
    restSubagent(program, "ph-03");
    expect(openCard(readRecord(dir))?.card).toBe("q-1");
  });

  it("has a thread's subagent's message to its coordinator that rests wait at its address, for one to start on", async () => {
    const lead = startSubagent(program, undefined, { command: "cat", agent: "test" });
    const leadUUID = tmux("show-options", "-p", "-v", "-t", lead.pane, "@agents_uuid");
    const worker = startSubagent(program, "ph-04", { command: "cat", agent: "test" });
    restSubagent(program, undefined);
    const { runAgentSend } = await import("./send.js");
    const sent = await runAgentSend({ params: { to: "parent", pane: worker.pane }, text: "We need a quicker way to load files in test." });
    expect(sent.result).toMatchObject({ to: "parent", delivered: false, queued: true });
    const queued = fs.readdirSync(path.join(program, ".queue", leadUUID));
    expect(queued).toHaveLength(1);
    // A line that starts a coordinator (not one it only takes note of).
    expect(JSON.parse(fs.readFileSync(path.join(program, ".queue", leadUUID, queued[0]), "utf8")).event).toMatchObject({ kind: "message", thread: "ph-04" });
  });

  it("has a thread's subagent tell the coordinator that runs, else the project's coordinator address", () => {
    const alone = startSubagent(program, "ph-03", { command: "cat", agent: "test" });
    expect(tmux("show-options", "-p", "-v", "-t", alone.pane, "@agents_parent")).toBe(COORDINATOR_ADDRESS);
    const lead = startSubagent(program, undefined, { command: "cat", agent: "test" });
    const leadUUID = tmux("show-options", "-p", "-v", "-t", lead.pane, "@agents_uuid");
    expect(readRuns(recordDir(program))[0].uuid).toBe(leadUUID);
    const next = startSubagent(program, "ph-04", { command: "cat", agent: "test" });
    expect(tmux("show-options", "-p", "-v", "-t", next.pane, "@agents_parent")).toBe(leadUUID);
    // A coordinator's subagent that rested is still the coordinator: what is sent to it finds the next.
    restSubagent(program, undefined);
    expect(isCoordinatorAddress(program, leadUUID)).toBe(true);
    expect(isCoordinatorAddress(program, COORDINATOR_ADDRESS)).toBe(true);
    expect(isCoordinatorAddress(program, tmux("show-options", "-p", "-v", "-t", next.pane, "@agents_uuid"))).toBe(false);
    fs.writeFileSync(path.join(recordDir(program, "ph-04"), "task.json"), JSON.stringify({ parentUUID: "e7273378-6fa2-4dcb-8479-576931b7b60d" }));
    expect(isCoordinatorAddress(program, "e7273378-6fa2-4dcb-8479-576931b7b60d")).toBe(true);
    expect(coordinatorFor(program)).toBeUndefined();
    const started = coordinatorFor(program, { start: true });
    expect(started).toBe(tmux("show-options", "-p", "-v", "-t", runningSubagent(program, undefined)!.pane, "@agents_uuid"));
    expect(fs.readdirSync(path.join(program, ".queue", started!)).some((name) => name.endsWith(".txt"))).toBe(true);
    expect(coordinatorFor(program, { start: true })).toBe(started);
  });

  it("wakes a thread's coordinator once when its turn ended interrupted or failed", () => {
    const started = startSubagent(program, "ph-03", { command: "cat", agent: "test" });
    const dir = recordDir(program, "ph-03");
    appendEntry(dir, { kind: "turn", run: started.run, phase: "start" } as never);
    const woken: string[][] = [];
    const wake = (uuid: string, text: string) => { woken.push([uuid, text]); };
    expect(tellFailures(program, "ph-03", started.pane, readRecord(dir), wake)).toBe(false);
    appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "interrupted", why: "Kiro exited in its turn (SIGKILL)" } as never);
    expect(tellFailures(program, "ph-03", started.pane, readRecord(dir), wake)).toBe(true);
    expect(tellFailures(program, "ph-03", started.pane, readRecord(dir), wake)).toBe(false);
    expect(woken).toEqual([[COORDINATOR_ADDRESS, expect.stringContaining("stopped unexpectedly in its turn: Kiro exited")]]);
  });

  it("steers the user's ⌥⏎ into a running subagent's turn through its host, and queues it when the host takes nothing", async () => {
    fs.mkdirSync(recordDir(program, "ph-03"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "ph-03"), "task.json"), JSON.stringify({ agent: "cat" }));
    await deliverToRecord(program, "ph-03", "Bygg det", { supervise: () => {} });
    const uuid = tmux("show-options", "-p", "-v", "-t", runningSubagent(program, "ph-03")!.pane, "@agents_uuid");
    const queued = () => fs.readdirSync(path.join(program, ".queue", uuid)).filter((name) => name.endsWith(".txt")).length;
    // Its first message has gone in: the agent works on it.
    for (const name of fs.readdirSync(path.join(program, ".queue", uuid))) fs.rmSync(path.join(program, ".queue", uuid, name));
    appendEntry(recordDir(program, "ph-03"), { kind: "turn", run: runningSubagent(program, "ph-03")!.run, phase: "start" });
    const before = queued();
    const steered: string[] = [];
    const into = (_program: string, _pane: string, text: string) => { steered.push(text); return "steered"; };
    expect(await deliverToRecord(program, "ph-03", "Inga nya beroenden", { supervise: () => {}, steer: true, steerTurn: into })).toMatchObject({ delivered: true, steered: "steered" });
    expect(steered).toEqual([expect.stringContaining("Inga nya beroenden")]);
    expect(queued()).toBe(before);
    expect(readRecord(recordDir(program, "ph-03")).at(-1)).toMatchObject({ kind: "message", from: "user", text: "Inga nya beroenden" });
    expect(await deliverToRecord(program, "ph-03", "Och testerna", { supervise: () => {}, steer: true, steerTurn: () => undefined })).not.toHaveProperty("steered");
    expect(queued()).toBe(before + 1);
    // An agent in its terminal (Codex, a thread switched to its TUI) is offered it through its
    // steer inbox: in the turn under way, with what to queue if that turn ends first.
    let requeue: unknown;
    const offer = async (_program: string, _pane: string, _text: string, _summary: string, _task: string, words: unknown) => { requeue = words; return "offered"; };
    expect(await deliverToRecord(program, "ph-03", "Kör linten också", { supervise: () => {}, steer: true, steerTurn: offer })).toMatchObject({ delivered: true, steered: "offered" });
    expect(queued()).toBe(before + 1);
    expect(readRecord(recordDir(program, "ph-03")).at(-1)).toMatchObject({ kind: "message", text: "Kör linten också", steer: true });
    expect(requeue).toMatchObject({ text: expect.stringContaining("Kör linten också"), event: { kind: "message", from: "user", thread: "ph-03" } });
  });

  it("gives an answer to a question into the turn its agent works on, but not past a permission it waits on, nor at rest", async () => {
    const dir = recordDir(program, "ph-03");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ agent: "cat" }));
    await deliverToRecord(program, "ph-03", "Build it", { supervise: () => {} });
    const { pane, run } = runningSubagent(program, "ph-03")!;
    const uuid = runUUID(pane);
    for (const name of queueNames(program, uuid, ".txt")) fs.rmSync(path.join(program, ".queue", uuid, name));
    const steered: string[] = [];
    const steerTurn = (_program: string, _pane: string, said: string) => { steered.push(said); return "steered"; };
    const ask = (card: string) => appendEntry(dir, { kind: "card", card, ask: "question", text: "Which font?" });
    // At rest it is a prompt as before.
    ask("q-1");
    expect(await deliverToRecord(program, "ph-03", "Rest", { supervise: () => {}, steerTurn })).not.toHaveProperty("steered");
    for (const name of queueNames(program, uuid, ".txt")) fs.rmSync(path.join(program, ".queue", uuid, name));
    appendEntry(dir, { kind: "turn", run, phase: "start" });
    ask("q-2");
    expect(await deliverToRecord(program, "ph-03", "Mono", { supervise: () => {}, steerTurn })).toMatchObject({ message: "q-2", steered: "steered" });
    expect(steered).toEqual([expect.stringMatching(/answering your question "Which font\?"[\s\S]*Mono/)]);
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "answer", card: "q-2", text: "Mono", steer: true });
    // One its own question tool waits for goes to that tool, from the record: no line is typed.
    appendEntry(dir, { kind: "card", card: "q-native", ask: "question", run, native: true, text: "Which size?" });
    expect(await deliverToRecord(program, "ph-03", "Large", { supervise: () => {}, steerTurn })).toEqual({ message: "q-native", delivered: true, run, started: false });
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "answer", card: "q-native", text: "Large" });
    expect([steered.length, queueNames(program, uuid, ".txt")]).toEqual([1, []]);
    // A turn begun since is another than the one that waited: it is told as any answer.
    appendEntry(dir, { kind: "card", card: "q-gone", ask: "question", run, native: true, text: "Which weight?" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    appendEntry(dir, { kind: "turn", run, phase: "start" });
    expect(await deliverToRecord(program, "ph-03", "Bold", { supervise: () => {}, steerTurn })).toMatchObject({ steered: "steered" });
    expect(steered.pop()).toMatch(/Which weight\?[\s\S]*Bold/);
    // A message that answers nothing waits for the turn's end, as it did.
    expect(await deliverToRecord(program, "ph-03", "Later", { supervise: () => {}, steerTurn })).not.toHaveProperty("steered");
    appendEntry(dir, { kind: "card", card: "perm-1", ask: "permission", text: "Run it?", options: ["Yes", "No"] });
    ask("q-3");
    expect(await deliverToRecord(program, "ph-03", "Serif", { supervise: () => {}, steerTurn })).not.toHaveProperty("steered");
    expect(steered).toHaveLength(1);
  });

  it("gives what the user writes right after their first message after it, never steered past it", async () => {
    fs.mkdirSync(recordDir(program, "ph-03"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "ph-03"), "task.json"), JSON.stringify({ agent: "cat" }));
    const steered: string[] = [];
    const send = (text: string) => deliverToRecord(program, "ph-03", text, { supervise: () => {}, steer: true, steerTurn: (_program: string, _pane: string, said: string) => { steered.push(said); return "steered"; } });
    await send("One");
    expect(await send("Two")).not.toHaveProperty("steered");
    await send("Three");
    expect(steered).toEqual([]);
    const uuid = runUUID(runningSubagent(program, "ph-03")!.pane);
    const queue = () => queueNames(program, uuid, ".txt").map((name) => readQueued(path.join(program, ".queue", uuid, name))!);
    expect(queue().map((entry) => entry.event?.kind === "start" ? "start" : entry.text.split("\n").at(-1))).toEqual(["start", "One", "Two", "Three"]);
    // Given: from now on words go into the turn. One the user lets wait for its end holds none up.
    for (const name of queueNames(program, uuid, ".txt")) fs.rmSync(path.join(program, ".queue", uuid, name));
    appendEntry(recordDir(program, "ph-03"), { kind: "turn", run: runningSubagent(program, "ph-03")!.run, phase: "start" });
    await deliverToRecord(program, "ph-03", "When you are done", { supervise: () => {} });
    expect(await send("Now")).toMatchObject({ steered: "steered" });
  });

  it("has a message in the queue before it starts an agent for it, so a send that is killed meanwhile loses nothing", async () => {
    fs.mkdirSync(recordDir(program, "ph-03"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "ph-03"), "task.json"), JSON.stringify({ agent: "cat" }));
    let left: string[] = [];
    let supervised = 0;
    const start = ((...args: Parameters<typeof startSubagent>) => {
      expect(supervised).toBe(1);
      left = queueNames(program, recordAddress("ph-03"), ".txt");
      return startSubagent(...args);
    }) as typeof startSubagent;
    const sent = await deliverToRecord(program, "ph-03", "Build it", { supervise: () => { supervised += 1; }, start });
    expect(left).toEqual([expect.stringContaining(sent.message)]);
    expect(recordOfAddress(program, recordAddress("ph-03"))).toEqual({ task: "ph-03" });
    // The agent that started has it, once.
    expect(queueNames(program, recordAddress("ph-03"), ".txt")).toEqual([]);
    expect(queueNames(program, runUUID(runningSubagent(program, "ph-03")!.pane), ".txt").filter((name) => name.includes(sent.message))).toHaveLength(1);
  });

  it("keeps a message whose agent went while it was sent for the next one, and never says it failed", async () => {
    fs.mkdirSync(recordDir(program, "ph-03"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "ph-03"), "task.json"), JSON.stringify({ agent: "cat" }));
    await deliverToRecord(program, "ph-03", "Build it", { supervise: () => {} });
    const pane = runningSubagent(program, "ph-03")!.pane;
    for (const name of queueNames(program, runUUID(pane), ".txt")) fs.rmSync(path.join(program, ".queue", runUUID(pane), name));
    let supervised = 0;
    const steerTurn = async () => { tmux("kill-pane", "-t", pane); return undefined; };
    const sent = await deliverToRecord(program, "ph-03", "And the tests", { supervise: () => { supervised += 1; }, steer: true, steerTurn });
    expect(sent).toMatchObject({ delivered: true, started: false });
    expect(sent).not.toHaveProperty("failed");
    expect(queueNames(program, recordAddress("ph-03"), ".txt")).toEqual([expect.stringContaining(sent.message)]);
    expect(supervised).toBe(1);
  });

  it("keeps nothing in the queue of a message whose agent could not start: its page says so", async () => {
    fs.mkdirSync(recordDir(program, "ph-03"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "ph-03"), "task.json"), JSON.stringify({ agent: "cat" }));
    expect(await deliverToRecord(program, "ph-03", "Build it", { supervise: () => {}, start: () => { throw new Error("no tmux"); } })).toMatchObject({ failed: true });
    expect(queueNames(program, recordAddress("ph-03"), ".txt")).toEqual([]);
  });

  it("records a message asked for twice under one id once: a page that never heard the answer asks again", async () => {
    fs.mkdirSync(recordDir(program, "ph-03"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "ph-03"), "task.json"), JSON.stringify({ agent: "cat" }));
    const first = await deliverToRecord(program, "ph-03", "Use A4", { supervise: () => {}, cid: "c-1" });
    expect(await deliverToRecord(program, "ph-03", "Use A4", { supervise: () => {}, cid: "c-1" })).toMatchObject({ message: first.message, delivered: true, already: true });
    expect(readRecord(recordDir(program, "ph-03")).filter((entry) => entry.kind === "message")).toHaveLength(1);
  });

  it("waits with a message asked for again while the first send of it still steers, and gives it once", async () => {
    fs.mkdirSync(recordDir(program, "ph-03"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "ph-03"), "task.json"), JSON.stringify({ agent: "cat" }));
    startSubagent(program, "ph-03", { command: "cat" });
    let steered = 0;
    const steerTurn = async () => { steered += 1; await new Promise((resolve) => setTimeout(resolve, 300)); return "steered"; };
    const send = () => oneAtATime(program, "c-7", () => deliverToRecord(program, "ph-03", "Use A4", { supervise: () => {}, cid: "c-7", steer: true, steerTurn }));
    const [first, again] = await Promise.all([send(), send()]);
    expect(first).toMatchObject({ steered: "steered" });
    expect(again).toMatchObject({ already: true });
    expect(steered).toBe(1);
    expect(fs.readdirSync(path.join(program, ".run", "sends"))).toEqual([]);
  });

  it("records an answer to a thread's question with its id and files, so one asked for again is not a second message", async () => {
    const dir = recordDir(program, "ph-03");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ agent: "cat" }));
    writeQuestion(program, { id: "q1", task: "ph-03", from: "u-1", to: "user", text: "Which port?", askedAt: "2026-12-22T10:00:00.000Z", blocking: false, state: "open" });
    appendEntry(dir, { kind: "card", card: "q1", ask: "question", text: "Which port?" });
    const picture = path.join(program, "ports.png");
    fs.writeFileSync(picture, "png");
    const send = () => deliverToRecord(program, "ph-03", "8080", { supervise: () => {}, cid: "c-9", files: [picture] });
    expect(await send()).toMatchObject({ message: "q1", delivered: true });
    expect(await send()).toMatchObject({ delivered: true, already: true });
    const said = readRecord(dir).filter((entry) => entry.kind === "message" || entry.kind === "answer");
    expect(said).toEqual([expect.objectContaining({ kind: "answer", card: "q1", text: "8080", cid: "c-9", files: [expect.stringContaining("ports")] })]);
  });

  it("copies a screenshot the user sent into the record and hands the agent its path", async () => {
    // Peter, 2026-12-05: pasting a screenshot on a project's page did nothing.
    fs.mkdirSync(recordDir(program, "ph-03"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "ph-03"), "task.json"), JSON.stringify({ agent: "cat" }));
    const shot = path.join(program, "Pasted-image.png");
    fs.writeFileSync(shot, "png");
    await deliverToRecord(program, "ph-03", "", { supervise: () => {}, files: [shot] });
    const message = readRecord(recordDir(program, "ph-03")).at(-1) as { kind: string; text: string; files: string[] };
    expect(message).toMatchObject({ kind: "message", from: "user", text: "" });
    expect(message.files).toHaveLength(1);
    expect(message.files[0]).toMatch(new RegExp(`^${recordDir(program, "ph-03")}/files/[^/]+/Pasted-image\\.png$`));
    expect(fs.readFileSync(message.files[0], "utf8")).toBe("png");
    const uuid = tmux("show-options", "-p", "-v", "-t", runningSubagent(program, "ph-03")!.pane, "@agents_uuid");
    const queued = fs.readdirSync(path.join(program, ".queue", uuid)).map((name) => fs.readFileSync(path.join(program, ".queue", uuid, name), "utf8")).join("\n");
    expect(queued).toContain(`@${message.files[0]}`);
  });

  it("tells the coordinator what the user writes in a thread", async () => {
    fs.mkdirSync(recordDir(program, "ph-03"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "ph-03"), "task.json"), JSON.stringify({ agent: "cat" }));
    await deliverToRecord(program, "ph-03", "Inga nya beroenden", { supervise: () => {} });
    const queued = fs.readdirSync(path.join(program, ".queue", COORDINATOR_ADDRESS)).map((name) => fs.readFileSync(path.join(program, ".queue", COORDINATOR_ADDRESS, name), "utf8")).join("\n");
    expect(queued).toMatch(/Worker ph-03 got a message from the user: \\"Inga nya beroenden/);
  });

  it("delivers the user's message to a thread: starts its subagent in the home, then queues to it", async () => {
    fs.mkdirSync(recordDir(program, "ph-03"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "ph-03"), "task.json"), JSON.stringify({ agent: "cat" }));
    fs.writeFileSync(path.join(recordDir(program, "ph-03"), "brief.md"), "# Task\n\n## Brief\n\nBuild it.\n");
    const supervised: string[] = [];
    const first = await deliverToRecord(program, "ph-03", "Bygg det", { supervise: (dir: string) => supervised.push(dir) });
    expect(first).toMatchObject({ delivered: true, started: true });
    expect(readRecord(recordDir(program, "ph-03"))[0]).toMatchObject({ kind: "message", from: "user", text: "Bygg det" });
    const uuid = tmux("show-options", "-p", "-v", "-t", runningSubagent(program, "ph-03")!.pane, "@agents_uuid");
    const queued = fs.readdirSync(path.join(program, ".queue", uuid)).filter((name) => name.endsWith(".txt"));
    expect(queued).toHaveLength(2);
    const second = await deliverToRecord(program, "ph-03", "Och testerna", { supervise: (dir: string) => supervised.push(dir) });
    expect(second).toMatchObject({ delivered: true, started: false, run: first.run });
    expect(new Set(supervised)).toEqual(new Set([program]));
    expect(freshPrompt(program, "ph-03")).toMatch(/brief\.md[\s\S]*the user \([^)]*\): Bygg det/);
  });

  it("keeps the session of a subagent in its terminal on its run, as its hooks name it, so its next start goes on there", () => {
    const dir = recordDir(program);
    const lead = startSubagent(program, undefined, { command: "cat", agent: "codex" });
    expect(readRuns(dir)[0].session).toBeUndefined();
    const state = (agent: string, session: string) => fs.writeFileSync(path.join(process.env.AGENTS_STATE_DIR!, `${agent}-${lead.pane}.json`), JSON.stringify({ state: "idle", ts: Math.floor(Date.now() / 1000), agent, externalSessionId: session }));
    // Another agent's state in the pane names no session of this run.
    state("claude", "c-1");
    homeTick(program, () => {});
    expect(readRuns(dir)[0].session).toBeUndefined();
    state("codex", "019b-thread-1");
    homeTick(program, () => {});
    expect(readRuns(dir)[0]).toMatchObject({ id: lead.run, session: "019b-thread-1" });
    // A /new there: the newest is the one to go on in.
    state("codex", "019b-thread-2");
    homeTick(program, () => {});
    expect(readRuns(dir)[0].session).toBe("019b-thread-2");
  });

  it("gives the user's answer to the agent chosen now, with what waited for the one before, after its start", async () => {
    const dir = recordDir(program, "sw");
    fs.mkdirSync(dir, { recursive: true });
    writeSettings(program, { kind: "thread", task: "sw" }, { agent: "cat" });
    const old = startSubagent(program, "sw", { command: "cat", agent: "cat" });
    appendEntry(dir, { kind: "card", card: "q1", ask: "question", text: "Ett test också?" });
    // Its agent was given something it never took; then another agent is chosen while it waits.
    enqueueMessage(program, runUUID(old.pane), "From the user:\nglöm inte README", "glöm inte README", undefined, { event: { kind: "message", from: "user", thread: "sw" } });
    writeSettings(program, { kind: "thread", task: "sw" }, { agent: "tee" });
    const answered = await deliverToRecord(program, "sw", "ja", { supervise: () => {} });
    expect(answered).toMatchObject({ delivered: true, started: true });
    expect(readRuns(dir).find((run) => run.id === old.run)).toMatchObject({ endedAt: expect.any(String), why: "switched to another agent" });
    const now = runningSubagent(program, "sw")!;
    expect(readRuns(dir).find((run) => run.id === now.run)).toMatchObject({ agent: "tee", start: "fresh" });
    const queue = path.join(program, ".queue", runUUID(now.pane));
    const lines = fs.readdirSync(queue).filter((name) => name.endsWith(".txt")).sort().map((name) => JSON.parse(fs.readFileSync(path.join(queue, name), "utf8")));
    // Its start first, so the new agent knows the thread before the words that waited.
    expect(lines.map((line) => line.event.kind)).toEqual(["start", "message", "message"]);
    expect(lines[0].text).toMatch(/you asked the user[^\n]*Ett test också\?/);
    expect(lines[2].text).toBe('From the user, answering your question "Ett test också?":\nja');
  });

  it("tells a carried-over coordinator where its earlier conversation and the project's context are", () => {
    fs.writeFileSync(path.join(program, "thread.jsonl"), `${JSON.stringify({ kind: "message", from: "user", text: "hur går det?" })}\n`);
    fs.writeFileSync(path.join(program, "CONTEXT.md"), "# Context\n");
    const prompt = freshPrompt(program, undefined);
    expect(prompt).toContain(`${path.join(program, "CONTEXT.md")}`);
    expect(prompt).toMatch(/before the threads rework[\s\S]*thread\.jsonl/);
    expect(freshPrompt(program, "ph-03")).not.toMatch(/threads rework/);
  });

  it("does not take a project whose host wrote thread.jsonl after its record began for a carried-over one", () => {
    appendEntry(recordDir(program), { kind: "message", from: "user", text: "Bygg butiken" });
    fs.writeFileSync(path.join(program, "thread.jsonl"), `${JSON.stringify({ kind: "turn", at: new Date(Date.now() + 1000).toISOString() })}\n`);
    expect(freshPrompt(program, undefined)).not.toMatch(/threads rework/);
  });

  it("gives a fresh coordinator the user's words, not its agent's permission asks, and always the goal", () => {
    const dir = recordDir(program);
    appendEntry(dir, { kind: "message", from: "user", text: "Rabatter dras alltid före moms" });
    for (let index = 0; index < 30; index++) {
      appendEntry(dir, { kind: "card", card: `perm-${index}`, ask: "permission", options: ["Allow", "Always allow"], text: `May it: ls ${index}?` });
      appendEntry(dir, { kind: "answer", card: `perm-${index}`, choice: "Always allow" });
      appendEntry(dir, { kind: "post", text: `Svar ${index}` });
    }
    const prompt = freshPrompt(program, undefined);
    expect(prompt).toMatch(/the user \([^)]*\): Rabatter dras alltid före moms/);
    expect(prompt).toContain("Svar 29");
    expect(prompt).not.toMatch(/May it|Always allow/);
  });

  it("lets an agent make a project whose coordinator starts on its goal, marked as the agent's words", async () => {
    const made = await runProjectNew(["--name", "Butik", "--folder", root, "--goal", "Bygg en butik", "--agent", "cat"]);
    const madeProgram = made.result.program;
    expect(JSON.parse(fs.readFileSync(path.join(madeProgram, "program.json"), "utf8"))).toMatchObject({ name: "Butik", folder: root, agent: "cat" });
    // Under the project's start message, which asks for no goal: it has one.
    expect(readRecord(recordDir(madeProgram)).slice(0, 2)).toMatchObject([
      { kind: "post", text: startMessageText("goal") }, { kind: "message", from: "agent", who: "cat", text: "Bygg en butik" },
    ]);
    const uuid = tmux("show-options", "-p", "-v", "-t", runningSubagent(madeProgram, undefined)!.pane, "@agents_uuid");
    const queued = fs.readdirSync(path.join(madeProgram, ".queue", uuid)).filter((name) => name.endsWith(".txt"))
      .map((name) => fs.readFileSync(path.join(madeProgram, ".queue", uuid, name), "utf8")).join("\n");
    expect(queued).toMatch(/not the user's own words/);
    expect(freshPrompt(madeProgram, undefined)).toMatch(/cat, not the user/);
    fs.rmSync(madeProgram, { recursive: true, force: true });
  });

  it("starts a project made by a resumed agent on a session of its own, with that agent's settings", async () => {
    standInAgents();
    const caller = tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "sleep 600");
    vi.stubEnv("TMUX_PANE", caller);
    for (const [resumed, own] of RESUMED_CALLERS) {
      tmux("set-option", "-p", "-t", caller, "@agents_command_launch", resumed);
      const made = await runProjectNew(["--name", "Butik", "--folder", root, "--goal", "Bygg en butik"]);
      const madeProgram = made.result.program;
      expect(JSON.parse(fs.readFileSync(path.join(madeProgram, "program.json"), "utf8")).agent).toBe(own);
      const pane = runningSubagent(madeProgram, undefined)!.pane;
      expect(tmux("show-options", "-p", "-v", "-t", pane, "@agents_command_launch")).toBe(own);
      expect(tmux("display-message", "-p", "-t", pane, "#{pane_start_command}")).not.toContain("SESSION");
      expect(readRuns(recordDir(madeProgram))[0].start).toBe("fresh");
      restSubagent(madeProgram, undefined);
      fs.rmSync(madeProgram, { recursive: true, force: true });
    }
  });

  it("starts a fresh or replaced run on its own session, whatever its project's command names, and goes on in one only when continued", () => {
    standInAgents();
    const launched = (start: "fresh" | "replaced" | "continued") => {
      const { pane } = startSubagent(program, undefined, { command: "claude --resume SESSION --model opus", agent: "claude", start });
      const said = [tmux("show-options", "-p", "-v", "-t", pane, "@agents_command_launch"), tmux("display-message", "-p", "-t", pane, "#{pane_start_command}")];
      restSubagent(program, undefined);
      return said;
    };
    for (const start of ["fresh", "replaced"] as const) {
      const [option, shell] = launched(start);
      expect(option).toBe("claude --model opus");
      expect(shell).not.toContain("SESSION");
    }
    expect(launched("continued")[0]).toBe("claude --resume SESSION --model opus");
  });

  it("starts nothing in a project no agent was chosen for, until one is", () => {
    fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder: root }));
    expect(() => recordAgent(program, undefined)).toThrow(/No agent is chosen for this project/);
    expect(coordinatorFor(program, { start: true })).toBeUndefined();
    expect(readRuns(recordDir(program))).toEqual([]);
    expect(readRecord(recordDir(program))).toEqual([]);
    writeSettings(program, { kind: "coordinator" }, { agent: STAND_IN });
    expect(coordinatorFor(program, { start: true })).toBeDefined();
    expect(readRuns(recordDir(program))).toHaveLength(1);
  });

  it("starts a thread with the agent, model and effort the project's settings name", () => {
    fs.mkdirSync(recordDir(program, "fix"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "fix"), "task.json"), JSON.stringify({ title: "Fix" }));
    writeSettings(program, { kind: "coordinator" }, { agent: "claude", model: "opus" });
    expect(recordAgent(program, undefined)).toBe("claude --model opus");
    expect(recordAgent(program, "fix")).toBe("claude --model opus");
    writeSettings(program, { kind: "workers" }, { agent: "codex", effort: "high" });
    expect(recordAgent(program, "fix")).toBe("codex -c model_reasoning_effort=high");
    expect(recordAgent(program, undefined)).toBe("claude --model opus");
  });

  it("starts a thread again on the agent the user chose, not on one its coordinator names", async () => {
    const { runAgentRespawn } = await import("./promote.js");
    const coordinator = startSubagent(program, undefined, { command: "cat", agent: "codex" });
    fs.mkdirSync(recordDir(program, "fix"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "fix"), "task.json"), JSON.stringify({ title: "Fix", launchCommand: "kiro-cli chat" }));
    fs.writeFileSync(path.join(recordDir(program, "fix"), "brief.md"), "# Goal\nFix it.\n");
    writeSettings(program, { kind: "workers" }, { agent: "cat" });
    // Peter's Codex coordinator named Kiro, as its Kiro predecessor had (2026-12-21).
    const answer = await runAgentRespawn({ task: "fix", params: { pane: coordinator.pane, program, "launch-command": "kiro chat --trust-all-tools", model: "haiku" } });
    expect(answer.result).toMatchObject({ agent: "cat", note: expect.stringContaining("the agent and model you named were not used") });
    expect(readRuns(recordDir(program, "fix")).at(-1)).toMatchObject({ agent: "cat" });
    expect(JSON.parse(fs.readFileSync(path.join(recordDir(program, "fix"), "task.json"), "utf8")).agent).toBeUndefined();
    // Without a name of its own it says nothing.
    const again = await runAgentRespawn({ task: "fix", params: { pane: coordinator.pane, program, replace: true } });
    expect(again.result.note).toBeUndefined();
  });

  it("forwards the user's own messages from the project chat word for word, and records them apart from what the agent got", async () => {
    appendEntry(recordDir(program), { kind: "message", from: "user", text: "Stoppknappen är för liten" });
    appendEntry(recordDir(program), { kind: "message", from: "user", text: "och All done ser amatörmässigt ut" });
    const last = forwardedMessage(program, "last", "Peter");
    expect(last).toMatchObject({ text: "och All done ser amatörmässigt ut", name: "Peter" });
    const first = forwardedMessage(program, readRecord(recordDir(program)).find((entry) => entry.kind === "message" && entry.from === "user")!.id, "Peter");
    const whole = forwardText([first, last], "Gäller fältet.");
    expect(whole).toBe("Forwarded from the project chat: Peter (the user) wrote this, word for word:\nStoppknappen är för liten\n\nForwarded from the project chat: Peter (the user) wrote this, word for word:\noch All done ser amatörmässigt ut\n\nYour coordinator adds:\nGäller fältet.");
    expect(() => forwardedMessage(program, "m-none")).toThrow();
    const dir = recordDir(program, "ct");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ agent: "cat" }));
    await deliverToRecord(program, "ct", whole, { from: "coordinator", who: "coordinator", forwarded: [first, last], supervise: () => {} });
    expect(readRecord(dir).find((entry) => entry.kind === "message")).toMatchObject({ from: "coordinator", text: whole, forwarded: [first, last] });
  });

  it("tells the agent where the user wrote: queued, steered, passed on, and to the coordinator", async () => {
    const dir = recordDir(program, "ph-03");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ agent: "cat" }));
    const mac = { device: "mac", name: "Mac mini", here: true, page: "thread", pane: "%12" } as const;
    const phone = { device: "iphone", name: "iPhone", app: "42", page: "thread" } as const;
    await deliverToRecord(program, "ph-03", "Det är fel här", { supervise: () => {}, sentFrom: mac });
    const uuid = tmux("show-options", "-p", "-v", "-t", runningSubagent(program, "ph-03")!.pane, "@agents_uuid");
    const box = path.join(program, ".queue", uuid);
    const events = (folder: string) => fs.readdirSync(folder).map((name) => JSON.parse(fs.readFileSync(path.join(folder, name), "utf8")).event);
    expect(events(box).filter((event) => event.sentFrom)).toEqual([expect.objectContaining({ from: "user", sentFrom: "this Mac (Mac mini), thread page, pane %12" })]);
    expect(events(path.join(program, ".queue", COORDINATOR_ADDRESS))).toContainEqual(expect.objectContaining({ kind: "thread", sentFrom: "this Mac (Mac mini), thread page, pane %12" }));
    for (const name of fs.readdirSync(box)) fs.rmSync(path.join(box, name));
    appendEntry(dir, { kind: "turn", run: runningSubagent(program, "ph-03")!.run, phase: "start" });
    let given: unknown[] = [];
    const steerTurn = async (...args: unknown[]) => { given = args; return "steered"; };
    await deliverToRecord(program, "ph-03", "Och här", { supervise: () => {}, steer: true, steerTurn, sentFrom: phone });
    expect(given[5]).toMatchObject({ event: { sentFrom: "iPhone, thread page, app 42" } });
    expect(given[6]).toBe("iPhone, thread page, app 42");
    expect(readRecord(dir).filter((entry) => entry.kind === "message").map((entry) => "sentFrom" in entry && entry.sentFrom)).toEqual([mac, phone]);
    const passed = forwardedMessage(program, "last", "Peter", "ph-03");
    expect(forwardText(passed, undefined)).toBe('Forwarded from the project chat (sent-from="iPhone, thread page, app 42"): Peter (the user) wrote this, word for word:\nOch här');
  });

  it("gives the next run the lines a run before it never took", () => {
    const dir = recordDir(program, "hq");
    fs.mkdirSync(dir, { recursive: true });
    const first = startSubagent(program, "hq", { command: "cat", agent: "claude" });
    const oldUUID = tmux("show-options", "-p", "-v", "-t", first.pane, "@agents_uuid");
    fs.mkdirSync(path.join(program, ".queue", oldUUID), { recursive: true });
    fs.writeFileSync(path.join(program, ".queue", oldUUID, "1-m-held.txt"), "{}\n");
    restSubagent(program, "hq");
    const next = startSubagent(program, "hq", { command: "cat", agent: "claude" });
    const newUUID = tmux("show-options", "-p", "-v", "-t", next.pane, "@agents_uuid");
    expect(fs.readdirSync(path.join(program, ".queue", newUUID))).toContain("1-m-held.txt");
    expect(fs.readdirSync(path.join(program, ".queue", oldUUID))).toEqual([]);
  });

  it("lets a resolved thread's agent finish its turn before it rests, and says a turn it cut short stopped", () => {
    const dir = recordDir(program, "rz");
    fs.mkdirSync(dir, { recursive: true });
    const busy = startSubagent(program, "rz", { command: "cat", agent: "claude" });
    appendEntry(dir, { kind: "turn", run: busy.run, phase: "start" });
    appendEntry(dir, { kind: "post", text: "Klart och pushat." });
    appendEntry(dir, { kind: "resolved", who: "coordinator" });
    const remind = () => {};
    expect(homeTick(program, remind)).toBe(1);
    expect(runningSubagent(program, "rz")).toBeDefined();
    appendEntry(dir, { kind: "turn", run: busy.run, phase: "end", outcome: "ok" });
    expect(homeTick(program, remind)).toBe(0);
    expect(readRuns(dir).find((run) => run.id === busy.run)).toMatchObject({ why: "its thread was resolved" });
    expect(readRecord(dir).some((entry) => entry.kind === "turn" && entry.outcome === "interrupted")).toBe(false);
    // One that never ends its turn rests after a while, its turn stopped (not failed).
    const stuck = startSubagent(program, "rz", { command: "cat", agent: "claude" });
    appendEntry(dir, { kind: "turn", run: stuck.run, phase: "start" });
    appendEntry(dir, { kind: "resolved", who: "coordinator" });
    expect(homeTick(program, remind, Date.now() + RESOLVED_TURN_MS + 1000)).toBe(0);
    expect(readRecord(dir).filter((entry) => entry.kind === "turn").at(-1)).toMatchObject({ phase: "end", outcome: "stopped", why: "its thread was resolved" });
  });

  it("hands a running subagent over when another agent is chosen: at once when idle, after the turn it is in", () => {
    const dir = recordDir(program, "s");
    fs.mkdirSync(dir, { recursive: true });
    const idle = startSubagent(program, "s", { command: "cat", agent: "kiro-cli" });
    expect(recordOfAddress(program, runUUID(idle.pane))).toEqual({ task: "s" });
    // The agent the settings name runs: it stays.
    writeSettings(program, { kind: "thread", task: "s" }, { agent: "kiro-cli chat" });
    expect(followSettings(program, "s")).toBeUndefined();
    writeSettings(program, { kind: "thread", task: "s" }, { agent: "codex" });
    expect(followSettings(program, "s")).toBe("now");
    expect(runningSubagent(program, "s")).toBeUndefined();
    expect(readRuns(dir).find((run) => run.id === idle.run)).toMatchObject({ endedAt: expect.any(String), why: "switched to another agent" });
    const busy = startSubagent(program, "s", { command: "cat", agent: "kiro-cli" });
    appendEntry(dir, { kind: "turn", run: busy.run, phase: "start" });
    expect(followSettings(program, "s")).toBe("afterTurn");
    expect(handsOver(program, runUUID(busy.pane))).toBe(true);
    const remind = () => {};
    expect(homeTick(program, remind)).toBe(1);
    appendEntry(dir, { kind: "turn", run: busy.run, phase: "end", outcome: "ok" });
    appendEntry(dir, { kind: "post", text: "Klart." });
    expect(homeTick(program, remind)).toBe(0);
    expect(runningSubagent(program, "s")).toBeUndefined();
    expect(readRuns(dir).find((run) => run.id === busy.run)).toMatchObject({ endedAt: expect.any(String), why: "switched to another agent" });
    // Chosen again before its turn ended, it stays.
    const again = startSubagent(program, "s", { command: "cat", agent: "kiro-cli" });
    appendEntry(dir, { kind: "turn", run: again.run, phase: "start" });
    expect(followSettings(program, "s")).toBe("afterTurn");
    writeSettings(program, { kind: "thread", task: "s" }, { agent: "kiro-cli chat" });
    expect(followSettings(program, "s")).toBeUndefined();
    expect(handsOver(program, runUUID(again.pane))).toBe(false);
  });

  it("lets the chosen agent take over from a turn whose screen says working but whose session has been still", () => {
    const now = Date.parse("2026-12-22T01:30:00Z");
    const last = { kind: "turn", phase: "start", terminal: true, at: new Date(now - 5 * 60_000).toISOString() };
    const screen = "• Working (4m 12s • esc to interrupt)\n\n› Ask Codex to do anything";
    // Its screen says working and its window printed a second ago (its turn timer).
    expect(turnShowsLife(last, { activityAt: now - 1000, screen }, now)).toBe(true);
    // Its session file was written lately: still working.
    expect(turnShowsLife(last, { activityAt: now - 1000, screen, sessionAt: now - 10_000 }, now)).toBe(true);
    // Nothing written for longer than SWITCH_SILENT_MS: it waits on what does not come.
    expect(turnShowsLife(last, { activityAt: now - 1000, screen, sessionAt: now - SWITCH_SILENT_MS - 1000 }, now)).toBe(false);
  });

  it("gives the agent chosen the words the turn it cut off never answered", () => {
    const dir = recordDir(program, "to");
    fs.mkdirSync(dir, { recursive: true });
    writeSettings(program, { kind: "thread", task: "to" }, { agent: "kiro-cli chat" });
    const hung = startSubagent(program, "to", { command: "cat", agent: "codex" });
    appendEntry(dir, { kind: "message", from: "user", text: "Hur går det?" } as never);
    appendEntry(dir, { kind: "turn", run: hung.run, phase: "start", terminal: true } as never);
    expect(unansweredMessage(readRecord(dir), readRecord(dir).at(-1))).toMatchObject({ text: "Hur går det?" });
    expect(followSettings(program, "to")).toBe("afterTurn");
    const taken: Array<[string | undefined, string]> = [];
    homeTick(program, () => {}, Date.now() + HANDOVER_SILENT_MS + 5000, undefined, undefined, undefined, (task: string | undefined, line: string) => taken.push([task, line]));
    expect(readRuns(dir).find((run) => run.id === hung.run)).toMatchObject({ why: "switched to another agent" });
    expect(taken).toEqual([["to", expect.stringMatching(/^Codex was stopped in its turn when you were chosen, before it answered this\. Take it over:\nHur går det\?$/)]]);
    // A turn answered before: nothing to take over.
    appendEntry(dir, { kind: "turn", run: hung.run, phase: "end", outcome: "ok" } as never);
    expect(unansweredMessage(readRecord(dir), { at: new Date(Date.now() + 1000).toISOString() })).toBeUndefined();
  });

  it("says a cut-off turn showed no life since its session was last written, not since its window last printed", () => {
    const saved = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = path.join(root, "copilot-cut");
    try {
      const dir = recordDir(program, "cutsince");
      fs.mkdirSync(dir, { recursive: true });
      writeSettings(program, { kind: "thread", task: "cutsince" }, { agent: "kiro-cli chat" });
      const hung = startSubagent(program, "cutsince", { command: "cat", agent: "copilot" });
      updateRun(dir, hung.run, { session: "s9" });
      appendEntry(dir, { kind: "turn", run: hung.run, phase: "start", terminal: true } as never);
      const file = path.join(root, "copilot-cut", "session-state", "s9", "events.jsonl");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "{}\n");
      const wrote = new Date(2026, 11, 22, 0, 7).getTime() / 1000;
      fs.utimesSync(file, wrote, wrote);
      expect(followSettings(program, "cutsince", undefined, Date.now() + HANDOVER_SILENT_MS + 5000)).toBe("now");
      expect(readRecord(dir).filter((entry) => entry.kind === "turn").at(-1)).toMatchObject({ outcome: "stopped", why: expect.stringMatching(/no sign of life since 00:07 /) });
    } finally {
      if (saved === undefined) delete process.env.COPILOT_HOME; else process.env.COPILOT_HOME = saved;
    }
  });

  it("does not wait for a turn in a terminal that shows no life before another agent takes over", () => {
    const dir = recordDir(program, "sl");
    fs.mkdirSync(dir, { recursive: true });
    writeSettings(program, { kind: "thread", task: "sl" }, { agent: "kiro-cli chat" });
    // A turn its hooks opened and never closed (Codex after Esc or an internal error): gone at once.
    const stale = startSubagent(program, "sl", { command: "cat", agent: "codex" });
    appendEntry(dir, { kind: "turn", run: stale.run, phase: "start", terminal: true });
    expect(followSettings(program, "sl", undefined, Date.now() + HANDOVER_SILENT_MS + 5000)).toBe("now");
    expect(runningSubagent(program, "sl")).toBeUndefined();
    expect(readRecord(dir).filter((entry) => entry.kind === "turn").at(-1)).toMatchObject({ phase: "end", outcome: "stopped", why: expect.stringMatching(/no sign of life/) });
    // One that just began is waited on, and goes once its window has printed nothing for a while.
    const busy = startSubagent(program, "sl", { command: "cat", agent: "codex" });
    appendEntry(dir, { kind: "turn", run: busy.run, phase: "start", terminal: true });
    expect(followSettings(program, "sl")).toBe("afterTurn");
    expect(homeTick(program, () => {})).toBe(1);
    expect(homeTick(program, () => {}, Date.now() + HANDOVER_SILENT_MS + 5000)).toBe(0);
    expect(readRuns(dir).find((run) => run.id === busy.run)).toMatchObject({ endedAt: expect.any(String), why: "switched to another agent" });
    // One whose screen is back at its prompt is over, however recently its window printed.
    const prompt = startSubagent(program, "sl", { command: "cat", agent: "codex" });
    showPrompt(prompt.pane);
    appendEntry(dir, { kind: "turn", run: prompt.run, phase: "start", terminal: true });
    expect(followSettings(program, "sl")).toBe("afterTurn");
    expect(followSettings(program, "sl", undefined, Date.now() + 11_000)).toBe("now");
    // A turn its host holds ends through the host: waited on however quiet its window is.
    const hosted = startSubagent(program, "sl", { command: "cat", agent: "codex" });
    appendEntry(dir, { kind: "turn", run: hosted.run, phase: "start" });
    expect(followSettings(program, "sl", undefined, Date.now() + HANDOVER_SILENT_MS + 5000)).toBe("afterTurn");
  });

  /** A TUI's input prompt on a `cat` window's screen (its terminal echoes what is typed). */
  function showPrompt(pane) {
    for (let tries = 0; tries < 50 && !(runTMux(["capture-pane", "-p", "-t", pane]) || "").includes("›"); tries++) {
      runTMux(["send-keys", "-t", pane, "-l", "› "]);
      spawnSync("sleep", ["0.1"]);
    }
  }

  it("ends a turn seen in a terminal whose hooks went quiet while its screen is back at its prompt", () => {
    const at = Date.now();
    const last = { kind: "turn", phase: "start", terminal: true, at: new Date(at).toISOString() };
    const later = at + STALE_WORKING_MS + 1000;
    expect(turnOverOnScreen(last, { screen: "• Working (70s • esc to interrupt)\n› Ask Codex to do anything" }, later)).toBe(false);
    expect(turnOverOnScreen(last, { screen: "› Ask Codex to do anything" }, at + 5000)).toBe(false);
    expect(turnOverOnScreen(last, { screen: "› Ask Codex to do anything", stateAt: later - 1000 }, later)).toBe(false);
    expect(turnOverOnScreen(last, { screen: "› Ask Codex to do anything", activityAt: later - 1000 }, later)).toBe(false);
    expect(turnOverOnScreen(last, { screen: "› Ask Codex to do anything", activityAt: at }, later)).toBe(true);
    expect(turnOverOnScreen({ ...last, terminal: undefined }, { screen: "› Ask Codex to do anything" }, later)).toBe(false);
    const dir = recordDir(program, "so");
    fs.mkdirSync(dir, { recursive: true });
    const started = startSubagent(program, "so", { command: "cat", agent: "codex" });
    showPrompt(started.pane);
    appendEntry(dir, { kind: "turn", run: started.run, phase: "start", terminal: true });
    homeTick(program, () => {});
    expect(readRecord(dir).filter((entry) => entry.kind === "turn").at(-1)).toMatchObject({ phase: "start" });
    homeTick(program, () => {}, Date.now() + STALE_WORKING_MS + 5000);
    expect(readRecord(dir).filter((entry) => entry.kind === "turn").at(-1)).toMatchObject({ phase: "end", outcome: "stopped", why: expect.stringMatching(/back at its prompt/) });
  });

  it("ends a turn seen in a terminal on the error its agent drew last as failed, with that error", () => {
    // Peter's Codex threads ran out of usage (2026-12-21): Codex drew the error and went back to its
    // prompt without its Stop hook, and their pages said only that the turn stopped.
    const codex = "• Ran git status\n\n■ You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try\nagain at 5:42 PM.\n\n› Ask Codex to do anything\n\n  100% context left · ? for shortcuts";
    expect(screenErrorLine(codex)).toBe("You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 5:42 PM.");
    // An error further up, with the agent's work after it, is over.
    expect(screenErrorLine("■ stream disconnected\n• Reconnected and finished\n› ")).toBeUndefined();
    expect(screenErrorLine("› Ask Codex to do anything")).toBeUndefined();
    const dir = recordDir(program, "out");
    fs.mkdirSync(dir, { recursive: true });
    const started = startSubagent(program, "out", { command: "cat", agent: "codex" });
    runTMux(["send-keys", "-t", started.pane, "-l", "■ You've hit your usage limit. Try again at 5:42 PM."]);
    runTMux(["send-keys", "-t", started.pane, "Enter"]);
    runTMux(["send-keys", "-t", started.pane, "Enter"]);
    showPrompt(started.pane);
    appendEntry(dir, { kind: "turn", run: started.run, phase: "start", terminal: true });
    homeTick(program, () => {}, Date.now() + STALE_WORKING_MS + 5000);
    expect(readRecord(dir).filter((entry) => entry.kind === "turn").at(-1)).toMatchObject({ phase: "end", outcome: "failed", why: "Codex: You've hit your usage limit. Try again at 5:42 PM." });
  });

  it("closes a turn seen in a terminal from its page's Stop, and a stale working report opens no new one", () => {
    const dir = recordDir(program, "st");
    fs.mkdirSync(dir, { recursive: true });
    const started = startSubagent(program, "st", { command: "cat", agent: "codex" });
    appendEntry(dir, { kind: "turn", run: started.run, phase: "start", terminal: true });
    const pressed = [];
    expect(stopRecord(program, "st", { keys: (pane) => pressed.push(pane) })).toEqual({ stopped: true, run: started.run });
    expect(pressed).toEqual([started.pane]);
    const last = readRecord(dir).filter((entry) => entry.kind === "turn").at(-1);
    expect(last).toMatchObject({ phase: "end", outcome: "stopped", terminal: true });
    // Its hooks still say working, from before: no turn opens again.
    expect(noteTerminalTurns(dir, started.run, "working", { stateAt: Date.parse(last.at) - 60_000 })).toBeUndefined();
    // A new report of work does open one.
    expect(noteTerminalTurns(dir, started.run, "working", { stateAt: Date.parse(last.at) + 2000 })).toBe("started");
  });

  it("stops a running turn and sets a model through the subagent's host, and says why when it cannot", async () => {
    // The host in a process of its own: the CLI asks it with curl, which waits for the answer.
    const log = path.join(root, "asked.log");
    const server = spawn(process.execPath, ["-e", `
      const fs = require("node:fs"); let cancels = 0;
      const server = require("node:http").createServer((request, response) => {
        let body = ""; request.on("data", (chunk) => { body += chunk; });
        request.on("end", () => {
          fs.appendFileSync(${JSON.stringify(log)}, request.method + " " + request.url + " " + request.headers.authorization + " " + body + "\\n");
          if (request.url === "/api/cancel") response.writeHead(++cancels === 1 ? 200 : 409).end("{}");
          else response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ applied: true }));
        });
      });
      server.listen(0, "127.0.0.1", () => console.log(server.address().port));
    `], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const port = await new Promise<string>((resolve) => server.stdout!.once("data", (data) => resolve(String(data).trim())));
      const host = { url: `http://127.0.0.1:${port}`, token: "t0k" };
      expect(stopRecord(program, "q", { host })).toEqual({ stopped: false, why: "Nothing runs here to stop." });
      const started = startSubagent(program, "q", { command: "cat", agent: "claude" });
      expect(stopRecord(program, "q", { host })).toEqual({ stopped: true, run: started.run });
      expect(stopRecord(program, "q", { host }).why).toMatch(/not in a turn/);
      expect(setRunningSetting(started.pane, { model: "opus" }, { host })).toEqual({ applied: true });
      const asked = fs.readFileSync(log, "utf8").trim().split("\n");
      expect(asked[0]).toBe("POST /api/cancel Bearer t0k ");
      expect(asked[2]).toBe('POST /api/settings Bearer t0k {"model":"opus"}');
    } finally {
      server.kill();
    }
  });

  it("ends a run whose subagent is gone without a word (its window closed, its tmux server quit)", () => {
    const kept = startSubagent(program, "a", { command: "cat", agent: "test" });
    const gone = startSubagent(program, "b", { command: "cat", agent: "test" });
    appendEntry(recordDir(program, "b"), { kind: "turn", run: gone.run, phase: "start" });
    tmux("kill-window", "-t", gone.window);
    expect(liveRuns()?.has(kept.run)).toBe(true);
    expect(endGoneRuns(program, liveRuns(), later())).toEqual([gone.run]);
    expect(readRuns(recordDir(program, "b"))[0]).toMatchObject({ endedAt: expect.any(String), why: "its window is gone" });
    // The turn it was in ends with it: its page no longer says it works.
    expect(readRecord(recordDir(program, "b")).at(-1)).toMatchObject({ kind: "turn", phase: "end", outcome: "interrupted", why: "Test's window closed" });
    expect(readRuns(recordDir(program, "a"))[0].endedAt).toBeUndefined();
    spawnSync("tmux", ["-S", socket, "kill-server"]);
    // kill-server answers before the server is gone; until then tmux says neither.
    while (!/no server running|No such file/.test(spawnSync("tmux", ["-S", socket, "list-sessions"], { encoding: "utf8" }).stderr)) { /* going */ }
    expect(liveRuns()).toEqual(new Set());
    expect(endGoneRuns(program, liveRuns(), later())).toEqual([kept.run]);
    // tmux that cannot be asked ends nothing.
    expect(endGoneRuns(program, undefined)).toEqual([]);
  });

  it.runIf(process.platform === "darwin")("takes no agent for gone, and starts no second tmux, while a busy tmux refuses connections", () => {
    const run = startSubagent(program, "a", { command: "cat", agent: "test" });
    const server = Number(tmux("display-message", "-p", "#{pid}"));
    expect(readRuns(recordDir(program, "a"))[0].server).toBe(server);
    const free = overwhelm(server);
    try {
      expect(liveRuns([server])).toBeUndefined();
      expect(endGoneRuns(program, undefined, later())).toEqual([]);
      // A supervisor started now stays for what waits, rather than end as where no server runs.
      expect(hasServerToWatch()).toBe(true);
      expect(() => startSubagent(program, "b", { command: "cat", agent: "test" })).toThrow(/too busy/);
    } finally {
      free();
    }
    expect(tmux("display-message", "-p", "#{pid}")).toBe(String(server));
    expect(runningSubagent(program, "a")).toMatchObject({ run: run.run });
  }, 30_000);

  /** The agents' windows of a thread that run now. */
  const windowsOf = (task: string) => tmux("list-windows", "-a", "-F", "#{@agents_task} #{pane_dead}").split("\n").filter((line) => line === `${task} 0`);

  it.runIf(process.platform === "darwin")("keeps a message for a thread whose tmux does not answer, and never starts a second agent for it", async () => {
    for (const task of ["a", "b"]) fs.mkdirSync(path.join(program, "tasks", task), { recursive: true });
    writeSettings(program, "coordinator", { agent: STAND_IN });
    const run = startSubagent(program, "a", { command: "cat", agent: STAND_IN });
    const server = Number(tmux("display-message", "-p", "#{pid}"));
    const start = vi.fn(startSubagent);
    const free = overwhelm(server);
    try {
      expect(() => runningSubagent(program, "a")).toThrow(TMuxUnanswered);
      for (const task of ["a", "b"]) {
        const sent = await deliverToRecord(program, task, "Hello", { start, supervise: () => undefined });
        expect(sent).toMatchObject({ delivered: true, started: false, waits: expect.stringContaining("too busy") });
        expect(queueNames(program, recordAddress(task), ".txt")).toHaveLength(1);
        expect(readRecord(recordDir(program, task)).filter((entry) => entry.kind === "turn")).toEqual([]);
        expect(() => subagentFor(program, task, { start: true, starter: start })).toThrow(TMuxUnanswered);
      }
      expect(start).not.toHaveBeenCalled();
    } finally {
      free();
    }
    expect(subagentFor(program, "a", { start: true, starter: start })).toBe(run.uuid);
    expect(start).not.toHaveBeenCalled();
    const began = subagentFor(program, "b", { start: true, starter: start });
    expect(subagentFor(program, "b", { start: true, starter: start })).toBe(began);
    expect(start).toHaveBeenCalledTimes(1);
    expect([windowsOf("a").length, windowsOf("b").length]).toEqual([1, 1]);
    expect(tmux("display-message", "-p", "#{pid}")).toBe(String(server));
  }, 60_000);

  it("takes a tmux that ran out of time for no answer, at any step of a start", async () => {
    fs.mkdirSync(path.join(program, "tasks", "a"), { recursive: true });
    writeSettings(program, "coordinator", { agent: STAND_IN });
    ensureHome(program);
    const real = execFileSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim();
    for (const step of ["list-windows", "has-session", "new-window", "@agents_run", "respawn-pane"]) {
      // Killed as at its time limit; what it asked for may be done all the same.
      fs.writeFileSync(path.join(root, "bin", "tmux"), `#!/bin/sh\ncase "$*" in *'${step}'*) '${real}' "$@" >/dev/null 2>&1; kill -TERM $$;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
      expect(await deliverToRecord(program, "a", step, { supervise: () => undefined }), step).toMatchObject({ delivered: true, started: false });
    }
    fs.rmSync(path.join(root, "bin", "tmux"));
    const uuid = subagentFor(program, "a", { start: true });
    expect(uuid).toBe(runningSubagent(program, "a")?.uuid);
    expect(windowsOf("a")).toHaveLength(1);
    // Every message is there for the one that runs.
    const waiting = readRuns(recordDir(program, "a")).map((entry) => entry.uuid!).concat(recordAddress("a")).flatMap((address) => queueNames(program, address, ".txt"));
    expect(waiting.length).toBeGreaterThanOrEqual(5);
  }, 60_000);

  it("keeps a start's lock for as long as its process lives", () => {
    const dir = recordDir(program, "a");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "start.lock"), `${process.pid} other`);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(dir, "start.lock"), old, old);
    expect(takeLock(path.join(dir, "start.lock"), 15 * 60_000)).toBeUndefined();
  });

  it("lets a thread its coordinator resolves finish its turn, its last words on its page, and never calls that a failure", async () => {
    const files = path.join(program, "tasks", "k");
    fs.mkdirSync(files, { recursive: true });
    fs.writeFileSync(path.join(files, "task.json"), JSON.stringify({ task: "k", createdAt: new Date().toISOString() }));
    fs.writeFileSync(path.join(files, "report.json"), JSON.stringify({ task: "k", state: "done", line: "Done.", outputs: [], history: [{ at: new Date().toISOString(), state: "done", line: "Done." }] }));
    const k = startSubagent(program, "k", { command: "cat", agent: "kiro-cli" });
    const dir = recordDir(program, "k");
    // It reported done in its turn and writes on: its coordinator resolves it meanwhile.
    appendEntry(dir, { kind: "turn", run: k.run, phase: "start" });
    await runAgentResolve({ tasks: ["k"], params: { program } });
    expect(runningSubagent(program, "k")).toMatchObject({ run: k.run });
    expect(homeTick(program, () => undefined)).toBe(1);
    expect(endGoneRuns(program, liveRuns(), later())).toEqual([]);
    // Its last post and the end of its turn reach its page; then it rests.
    appendEntry(dir, { kind: "post", run: k.run, text: "All done." });
    appendEntry(dir, { kind: "turn", run: k.run, phase: "end", outcome: "ok" });
    homeTick(program, () => undefined);
    expect(runningSubagent(program, "k")).toBeUndefined();
    expect(readRuns(dir)[0]).toMatchObject({ endedAt: expect.any(String), why: "its thread was resolved" });
    const turns = readRecord(dir).filter((entry) => entry.kind === "turn");
    expect(turns.map((entry) => entry.outcome).filter(Boolean)).toEqual(["ok"]);
  });

  it("keeps an agent the user opened on a resolved thread until it has been idle as long as any other", async () => {
    const dir = recordDir(program, "seen");
    appendEntry(dir, { kind: "post", text: "All done." });
    appendEntry(dir, { kind: "resolved", who: "user" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const opened = startSubagent(program, "seen", { command: "cat", agent: "kiro-cli", why: "you opened it" });
    homeTick(program, () => undefined);
    expect(runningSubagent(program, "seen")).toMatchObject({ run: opened.run });
    homeTick(program, () => undefined, Date.now() + 31 * 60_000);
    expect(runningSubagent(program, "seen")).toBeUndefined();
    expect(readRuns(dir).find((run) => run.id === opened.run)).toMatchObject({ why: "rested after 30 minutes idle" });
  });

  it("ends the turn of a resolved thread whose agent went as stopped, not as its window closing", () => {
    const k = startSubagent(program, "r", { command: "cat", agent: "kiro-cli" });
    const dir = recordDir(program, "r");
    appendEntry(dir, { kind: "turn", run: k.run, phase: "start" });
    appendEntry(dir, { kind: "resolved", who: "coordinator" });
    tmux("kill-window", "-t", k.window);
    expect(endGoneRuns(program, liveRuns(), later())).toEqual([k.run]);
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "turn", phase: "end", outcome: "stopped", why: "its thread was resolved" });
  });

  it("rests a subagent its coordinator closes once its turn ends, at once when it is in none", () => {
    const busy = startSubagent(program, "c1", { command: "cat", agent: "kiro-cli" });
    const idle = startSubagent(program, "c2", { command: "cat", agent: "kiro-cli" });
    appendEntry(recordDir(program, "c1"), { kind: "turn", run: busy.run, phase: "start" });
    expect(restAfterTurn(program, "c1", "its coordinator closed it")).toBe(true);
    expect(restAfterTurn(program, "c2", "its coordinator closed it")).toBe(true);
    expect(runningSubagent(program, "c2")).toBeUndefined();
    expect(readRuns(recordDir(program, "c2"))[0]).toMatchObject({ why: "its coordinator closed it" });
    homeTick(program, () => undefined);
    expect(runningSubagent(program, "c1")).toMatchObject({ run: busy.run });
    appendEntry(recordDir(program, "c1"), { kind: "turn", run: busy.run, phase: "end", outcome: "ok" });
    homeTick(program, () => undefined);
    expect(runningSubagent(program, "c1")).toBeUndefined();
    expect(readRuns(recordDir(program, "c1"))[0]).toMatchObject({ endedAt: expect.any(String), why: "its coordinator closed it" });
    expect(restAfterTurn(program, "c1", "again")).toBe(false);
  });

  it("opens a thread's agent itself: where it runs, else on in its session, else the one that runs now", () => {
    const dir = recordDir(program, "oa");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ agent: "cat" }));
    const first = startSubagent(program, "oa", { command: "cat", agent: "cat" });
    expect(openAgent(program, "oa", first.run)).toMatchObject({ run: first.run, pane: first.pane });
    // Ended, with its session: it goes on in it, as a new run that says why.
    restSubagent(program, "oa");
    const runs = fs.readFileSync(path.join(dir, "runs.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    fs.appendFileSync(path.join(dir, "runs.jsonl"), `${JSON.stringify({ ...runs.at(-1), session: "s-1" })}\n`);
    const asked: unknown[] = [];
    const opened = openAgent(program, "oa", first.run, { resume: (_p, _t, command, options) => { asked.push(options); return { command, session: "s-1" }; } });
    expect(asked).toEqual([{ session: "s-1" }]);
    expect(opened).toMatchObject({ resumed: "s-1" });
    expect(readRuns(dir)[0]).toMatchObject({ id: opened.run, start: "continued", why: "you opened it" });
    // Another agent runs the thread now: that one.
    expect(openAgent(program, "oa", first.run)).toMatchObject({ run: opened.run, instead: true });
  });

  it("answers a permission card with the option the user picks; words into the turn refuse it, words for later leave it open", async () => {
    const dir = recordDir(program, "p");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ agent: "cat" }));
    const started = startSubagent(program, "p", { command: "cat", agent: "test" });
    appendEntry(dir, { kind: "card", card: "perm-1", ask: "permission", run: started.run, text: "May it: ls?", options: ["Yes", "No"] });
    const picked = await deliverToRecord(program, "p", "Yes", { supervise: () => {} });
    expect(picked).toMatchObject({ permission: true });
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "answer", card: "perm-1", choice: "Yes" });
    appendEntry(dir, { kind: "card", card: "perm-2", ask: "permission", run: started.run, text: "May it: rm?", options: ["Yes", "No"] });
    await deliverToRecord(program, "p", "Gör det inte, visa mig först", { supervise: () => {}, steer: true, steerTurn: () => "steered" });
    const tail = readRecord(dir).slice(-2);
    expect(tail[0]).toMatchObject({ kind: "answer", card: "perm-2" });
    expect(tail[0].choice).toBeUndefined();
    expect(tail[1]).toMatchObject({ kind: "message", from: "user", text: "Gör det inte, visa mig först" });
    // Written on to wait for the turn's end: the card stays open, the message waits.
    appendEntry(dir, { kind: "card", card: "perm-3", ask: "permission", run: started.run, text: "May it: cat?", options: ["Yes", "No"] });
    await deliverToRecord(program, "p", "En sak till sedan", { supervise: () => {} });
    expect(readRecord(dir).some((entry) => entry.kind === "answer" && entry.card === "perm-3")).toBe(false);
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "message", text: "En sak till sedan" });
  });

  it("starts a thread with no subagent on its coordinator's message, marked as the coordinator's", async () => {
    const dir = recordDir(program, "r1");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ launchCommand: "cat", resolved: "2026-12-01T00:00:00Z" }));
    const result = await deliverToRecord(program, "r1", "Byt versionen och pusha", { from: "coordinator", who: "coordinator", supervise: () => {} });
    expect(result).toMatchObject({ delivered: true, started: true });
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "message", from: "coordinator", text: "Byt versionen och pusha" });
    expect(readRuns(dir)[0]).toMatchObject({ why: "its coordinator wrote" });
    const uuid = tmux("show-options", "-p", "-v", "-t", runningSubagent(program, "r1")!.pane, "@agents_uuid");
    const queued = fs.readdirSync(path.join(program, ".queue", uuid)).map((name) => fs.readFileSync(path.join(program, ".queue", uuid, name), "utf8")).join("\n");
    expect(queued).toContain("From your coordinator:");
    expect(queued).toContain("Byt versionen och pusha");
  });

  it("answers a card's option only on that card, and never as a message once the card is gone", async () => {
    const { answerCard } = await import("./record-send.js");
    const dir = recordDir(program, "q");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ launchCommand: "cat" }));
    appendEntry(dir, { kind: "card", card: "perm-7", ask: "permission", text: "May it: ls?", options: ["Yes", "No"] });
    appendEntry(dir, { kind: "answer", card: "perm-7" });
    await expect(answerCard(program, "q", "perm-7", "Yes")).rejects.toThrow();
    expect(readRecord(dir).filter((entry) => entry.kind === "message")).toHaveLength(0);
    appendEntry(dir, { kind: "card", card: "perm-8", ask: "permission", text: "May it: rm?", options: ["Yes", "No"] });
    expect(await answerCard(program, "q", "perm-8", "Yes", undefined, "computer", "n-1")).toMatchObject({ permission: true });
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "answer", card: "perm-8", choice: "Yes" });
    // Its reply was lost on the way to a phone, which asks again: taken, and once.
    expect(await answerCard(program, "q", "perm-8", "Yes", undefined, "computer", "n-1")).toMatchObject({ already: true });
    expect(readRecord(dir).filter((entry) => entry.kind === "answer" && entry.card === "perm-8")).toHaveLength(1);
    expect(readRecord(dir).filter((entry) => entry.kind === "message")).toHaveLength(0);
  });

  it("starts a thread afresh once when Start fresh is pressed twice", () => {
    const dir = recordDir(program, "f");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ launchCommand: "cat" }));
    let starts = 0;
    const start = () => { starts += 1; return { run: `r${starts}`, window: "@1", pane: "%1" }; };
    const now = Date.parse("2026-12-04T12:00:00Z");
    const cutOff = () => true;
    expect(startAfresh(program, "f", { start, supervise: () => {}, now, cutOff })).toEqual({ started: "r1" });
    expect(startAfresh(program, "f", { start, supervise: () => {}, now: now + 2_000, cutOff })).toMatchObject({ already: true });
    expect(starts).toBe(1);
    expect(startAfresh(program, "f", { start, supervise: () => {}, now: now + 40_000, cutOff })).toEqual({ started: "r2" });
  });

  it("starts nothing on Start fresh when no work was cut off: its next run, at the next message, is a fresh session", () => {
    const dir = recordDir(program, "g");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ launchCommand: "claude" }));
    appendRun(dir, { id: "r-old", agent: "claude", session: "s-old", start: "fresh", startedAt: "2026-12-04T11:00:00.000Z", endedAt: "2026-12-04T11:30:00.000Z" });
    let starts = 0;
    const start = () => { starts += 1; return { run: "r-new", window: "@1", pane: "%1" }; };
    expect(startAfresh(program, "g", { start, supervise: () => {}, cutOff: () => false })).toEqual({ freshNext: true });
    expect(starts).toBe(0);
    expect(readRuns(dir)[0]).toMatchObject({ id: "r-old", freshNext: true });
    // Its next start opens no session of its own: it starts fresh, told the record.
    expect(resumeLaunch(program, "g", "claude", { transcriptOf: () => true })).toBeUndefined();
  });

  it("goes straight on at Start fresh when the last turn failed or was interrupted, also with no agent running", () => {
    const dir = recordDir(program, "h");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ launchCommand: "claude" }));
    const end = (outcome: "ok" | "failed" | "interrupted" | "stopped" | "compacted") => {
      appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
      appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome });
    };
    expect(workCutOff(program, "h")).toBe(false);
    end("failed");
    expect(workCutOff(program, "h")).toBe(true);
    end("ok");
    expect(workCutOff(program, "h")).toBe(false);
    end("interrupted");
    expect(workCutOff(program, "h")).toBe(true);
    // The user stopped it: it waits for their next word.
    end("stopped");
    expect(workCutOff(program, "h")).toBe(false);
    end("failed");
    appendEntry(dir, { kind: "resolved", who: "coordinator" });
    expect(workCutOff(program, "h")).toBe(false);
  });

  /** A thread at work in its turn that reported done, which its coordinator then resolves. */
  const resolvedInItsTurn = async (task: string) => {
    const dir = recordDir(program, task);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ task, createdAt: new Date().toISOString(), title: "Export" }));
    const { run } = startSubagent(program, task, { command: "cat", agent: STAND_IN });
    appendEntry(dir, { kind: "turn", run, phase: "start" });
    const record = coordinationPaneRecords().find((candidate) => candidate.task === task)!;
    writeOwnReport(record, "done", "Exported.");
    await runAgentResolve({ kind: "agent-resolve", tasks: [task], params: { program } });
    const meta = () => JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8"));
    const last = () => readRecord(dir).filter((entry) => entry.kind === "resolved" || entry.kind === "reopened").at(-1);
    return { dir, run, record, meta, last };
  };

  it("keeps a thread resolved when its worker adds to its done in the turn it was resolved in, and its last post reaches the page", async () => {
    const { dir, run, record, meta, last } = await resolvedInItsTurn("late");
    writeOwnReport(record, "done", "Exported; CI green.");
    appendEntry(dir, { kind: "post", run, text: "Klart." });
    appendEntry(dir, { kind: "turn", run, phase: "end", outcome: "ok" });
    homeTick(program, () => undefined);
    expect(meta()).toMatchObject({ resolved: expect.any(String), outcome: { kind: "done" }, title: "Export" });
    expect(last()).toMatchObject({ kind: "resolved" });
    expect(readRecord(dir).some((entry) => entry.kind === "post" && entry.text === "Klart.")).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8")).line).toBe("Exported; CI green.");
    expect(runningSubagent(program, "late")).toBeUndefined();
  });

  it("opens a resolved thread again, by its worker, when the worker needs someone or reports from a later turn", async () => {
    const asks = await resolvedInItsTurn("asks");
    writeOwnReport(asks.record, "ask-user", "Which format?");
    expect(asks.meta().resolved).toBeUndefined();
    expect(asks.last()).toMatchObject({ kind: "reopened", who: "worker" });
    const later = await resolvedInItsTurn("later");
    appendEntry(later.dir, { kind: "turn", run: later.run, phase: "end", outcome: "ok" });
    appendEntry(later.dir, { kind: "turn", run: later.run, phase: "start", at: new Date(Date.now() + 1000).toISOString() });
    writeOwnReport(later.record, "progress", "Exporting the rest.");
    expect(later.meta().resolved).toBeUndefined();
    expect(later.last()).toMatchObject({ kind: "reopened", who: "worker" });
  });

  it("says in agents status who opened a resolved thread again, until its worker reports", async () => {
    const { run, dir, record } = await resolvedInItsTurn("again");
    appendEntry(dir, { kind: "turn", run, phase: "end", outcome: "ok" });
    const row = () => statusRows(coordinationPaneRecords(), program, { live: () => true, closed: () => true }).find((candidate) => candidate.task === "again");
    expect(row()?.reopened).toBeUndefined();
    markUnresolved(program, "again");
    expect(row()?.reopened).toMatchObject({ who: "user", at: expect.any(String) });
    await new Promise((resolve) => setTimeout(resolve, 5));
    writeOwnReport(record, "progress", "Exporting more.");
    expect(row()?.reopened).toBeUndefined();
  });

  it("opens a resolved thread again by itself when it is written to", async () => {
    const { markResolved } = await import("./threads.js");
    const dir = recordDir(program, "c");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ launchCommand: "cat" }));
    markResolved(program, "c", undefined, { kind: "done", who: "coordinator" });
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "resolved", who: "coordinator" });
    await deliverToRecord(program, "c", "En sak till", { supervise: () => {}, start: () => { throw new Error("no agent here"); } });
    expect(JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8")).resolved).toBeUndefined();
    expect(readRecord(dir).map((entry) => entry.kind)).toEqual(["resolved", "reopened", "message", "turn"]);
  });

  it("says on the page what a subagent waits on in its terminal, and closes it when the wait ends", () => {
    const dir = recordDir(program, "w");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "runs.jsonl"), `${JSON.stringify({ id: "r1", agent: "kiro-cli", start: "fresh", startedAt: "2026-12-03T09:00:00Z" })}\n`);
    expect(noteTerminalWaits(program, dir, "r1", { status: "attention", detail: "Allow shell: ls?" })).toBe(true);
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "card", ask: "permission", run: "r1", terminal: true, text: "Kiro asks in its terminal: Allow shell: ls?" });
    // Asked again while it still waits: one card.
    noteTerminalWaits(program, dir, "r1", { status: "attention" });
    expect(readRecord(dir).filter((entry) => entry.kind === "card")).toHaveLength(1);
    expect(noteTerminalWaits(program, dir, "r1", { status: "working" })).toBe(false);
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "answer" });
  });

  it("takes an agent at its prompt whose last words ask something for no wait in its terminal", () => {
    const dir = recordDir(program, "w");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "runs.jsonl"), `${JSON.stringify({ id: "r1", agent: "kiro-cli", start: "fresh", startedAt: "2026-12-03T09:00:00Z" })}\n`);
    // Kiro's hooks say "question" when its answer's last lines hold a "?": it waits on words, which the page gives it.
    expect(noteTerminalWaits(program, dir, "r1", { status: "question", detail: "Här är en lite mer neutral version:" })).toBe(false);
    expect(readRecord(dir).filter((entry) => entry.kind === "card")).toHaveLength(0);
  });

  it("says what a menu in a terminal asks by the line over its options", () => {
    expect(menuAsks(["│  gånger.\" --status \"Klar\"", "Do you want to proceed?", "❯ 1. Yes", "2. No"])).toBe("Do you want to proceed?");
    expect(menuAsks(["Trust this folder?", "❯ Yes", "No"])).toBe("Trust this folder?");
  });

  it("ends the turn of a subagent in its terminal once its hooks say it is back at its prompt", () => {
    const started = startSubagent(program, "t", { command: "cat", agent: "kiro" });
    const dir = recordDir(program, "t");
    const state = (value: string, at = Date.now()) => fs.writeFileSync(path.join(process.env.AGENTS_STATE_DIR!, `kiro-${started.pane}.json`), JSON.stringify({ state: value, ts: Math.floor(at / 1000) + 1, agent: "kiro", session: started.pane }));
    state("working");
    homeTick(program, () => undefined);
    expect(readRecord(dir).filter((entry) => entry.kind === "turn").at(-1)).toMatchObject({ phase: "start", terminal: true });
    // Its answer ends in a question: back at its prompt, no card.
    state("question");
    homeTick(program, () => undefined);
    expect(readRecord(dir).filter((entry) => entry.kind === "turn").at(-1)).toMatchObject({ phase: "end", outcome: "ok" });
    expect(readRecord(dir).some((entry) => entry.kind === "card")).toBe(false);
    // Its host holds the session: the host records its turns, not this.
    tmux("set-option", "-p", "-t", started.pane, "@agents_acp_hosted", "1");
    state("working");
    homeTick(program, () => undefined);
    expect(readRecord(dir).filter((entry) => entry.kind === "turn").at(-1)).toMatchObject({ phase: "end" });
  });

  it("records the turns of a subagent in its terminal from its agent's hooks, which no host sees", () => {
    const dir = recordDir(program, "w");
    fs.mkdirSync(dir, { recursive: true });
    const turns = () => readRecord(dir).filter((entry) => entry.kind === "turn").map((entry) => `${entry.phase}${entry.outcome ? `:${entry.outcome}` : ""}`);
    // At its prompt with nothing typed in: no turn.
    expect(noteTerminalTurns(dir, "r1", "idle", { stateAt: Date.now() - 5_000 })).toBeUndefined();
    expect(noteTerminalTurns(dir, "r1", "working")).toBe("started");
    // Nothing typed in by the CLI: someone wrote in its terminal.
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "turn", run: "r1", phase: "start", terminal: true, typedThere: true });
    // Still at work, then a report of idle from before the turn began: it goes on.
    expect(noteTerminalTurns(dir, "r1", "working")).toBeUndefined();
    expect(noteTerminalTurns(dir, "r1", "idle", { stateAt: Date.now() - 60_000 })).toBeUndefined();
    // Back at its prompt, its answer ending in a question: the turn has ended.
    expect(noteTerminalTurns(dir, "r1", "question", { stateAt: Date.now() })).toBe("ended");
    expect(turns()).toEqual(["start", "end:ok"]);
    // A line typed in and answered between two looks: the turn is still said, once.
    const other = recordDir(program, "v");
    fs.mkdirSync(other, { recursive: true });
    const typed = { stateAt: Date.now() - 1_000, deliveredAt: new Date(Date.now() - 3_000).toISOString() };
    expect(noteTerminalTurns(other, "r2", "idle", typed)).toBe("both");
    expect(noteTerminalTurns(other, "r2", "idle", typed)).toBeUndefined();
    expect(readRecord(other).map((entry) => `${entry.kind}:${entry.phase}`)).toEqual(["turn:start", "turn:end"]);
  });

  it("ends a turn that failed or was interrupted as its agent's own session file says, though its hooks still say working", () => {
    const dir = recordDir(program, "w");
    const config = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
    try {
      const session = "5f0c1f8e-0000-4000-8000-000000000001";
      const file = path.join(root, "claude", "projects", "-shop", `${session}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const write = (entry: Record<string, unknown>) => fs.appendFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
      appendRun(dir, { id: "r1", agent: "claude", session, start: "fresh", startedAt: new Date().toISOString() });
      const stateAt = Math.floor(Date.now() / 1000) * 1000;
      write({ type: "user", message: { content: "Go on" } });
      expect(noteTerminalTurns(dir, "r1", "working", { stateAt })).toBe("started");
      // Trying again is not the end of it.
      write({ type: "system", subtype: "api_error", retryInMs: 1000 });
      expect(noteTerminalTurns(dir, "r1", "working", { stateAt })).toBeUndefined();
      write({ type: "assistant", isApiErrorMessage: true, error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your session limit · resets 3pm (Europe/Stockholm)" }] } });
      expect(noteTerminalTurns(dir, "r1", "working", { stateAt })).toBe("ended");
      const end = readRecord(dir).at(-1)!;
      expect(end).toMatchObject({ kind: "turn", phase: "end", outcome: "failed", terminal: true, why: "Claude: You've hit your session limit · resets 3pm (Europe/Stockholm)", trouble: { kind: "usage" } });
      expect(Date.parse((end as { trouble: { resetsAt: string } }).trouble.resetsAt)).toBeGreaterThan(Date.now() - 120_000);
      // Its hooks still say working, from that second: no new turn.
      expect(noteTerminalTurns(dir, "r1", "working", { stateAt })).toBeUndefined();
      expect(readRecord(dir)).toHaveLength(2);
      // Back at its prompt after one the user interrupted: stopped, not done.
      appendEntry(dir, { kind: "turn", run: "r1", phase: "start", terminal: true });
      write({ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } });
      expect(noteTerminalTurns(dir, "r1", "idle", { stateAt: Date.now() })).toBe("ended");
      expect(readRecord(dir).at(-1)).toMatchObject({ outcome: "stopped" });
    } finally {
      if (config === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = config;
    }
  });

  it("tells the coordinator of a thread out of usage when it goes on by itself, and that nothing is to be done", () => {
    const told: string[][] = [];
    const now = Date.now();
    const stop = (task: string, trouble: Record<string, unknown>) => {
      const dir = recordDir(program, task);
      appendRun(dir, { id: "r1", agent: "codex", start: "fresh", startedAt: new Date(now).toISOString(), window: "@1" });
      appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
      appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome: "failed", why: "Codex: You've hit your usage limit.", trouble } as never);
      tellFailures(program, task, undefined, readRecord(dir), (...line: string[]) => told.push(line), now);
      return told.at(-1)!;
    };
    const waits = stop("a", { kind: "usage", resetsAt: new Date(now + 3_600_000).toISOString() });
    expect(waits[1]).toMatch(/^Worker a stopped: Codex: You've hit your usage limit\. It goes on by itself at .*Do nothing for it/);
    expect(waits[2]).toMatch(/^Worker a stopped and goes on by itself at /);
    expect(stop("b", { kind: "usage", resetsAt: new Date(now + 20 * 86_400_000).toISOString() })[1]).toMatch(/does not go on by itself: its limit opens again only at .*choosing another agent/);
    expect(stop("c", { kind: "login" })[2]).toBe("Worker c is not logged in");
    expect(stop("d", { kind: "other" })[1]).toMatch(/^Worker d stopped unexpectedly in its turn/);
  });

  it("records a Codex TUI's turns from its hooks beside its live host, and leaves the host's own turns to it", () => {
    // 2026-12-17: a Codex thread's lines are typed into its TUI, which its live host never sees;
    // its page and row said Working from the first message until it rested.
    const dir = recordDir(program, "cx");
    fs.mkdirSync(dir, { recursive: true });
    expect(noteTerminalTurns(dir, "r1", "working", { ownOnly: true })).toBe("started");
    expect(noteTerminalTurns(dir, "r1", "idle", { stateAt: Date.now(), ownOnly: true })).toBe("ended");
    // A turn its host began (a client of its view prompted) is the host's to end.
    appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
    expect(noteTerminalTurns(dir, "r1", "idle", { stateAt: Date.now() + 1_000, ownOnly: true })).toBeUndefined();
    expect(readRecord(dir).filter((entry) => entry.kind === "turn").map((entry) => entry.phase)).toEqual(["start", "end", "start"]);
  });

  it("says a rate limit on the page with when it tries again, instead of no output, and takes it back when the wait is over", () => {
    const dir = recordDir(program, "n");
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.parse("2026-12-03T10:30:00Z");
    const retry = { until: now + 4 * 60_000, status: 429 };
    expect(noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: true, activityAt: now - SILENT_MS - 1000, retry }, now)).toEqual(["limited"]);
    expect(rowLine(readRecord(dir))).toMatch(/^Kiro is rate limited \(HTTP 429\) and tries again at \d\d:\d\d$/);
    noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: true, activityAt: now + 1000 }, now + 2000);
    expect(openNotice(readRecord(dir))).toBeUndefined();
  });

  it("knows whether any subagent of the project runs in its home, for the page to keep its supervisor", () => {
    expect(homeHasRuns(program)).toBe(false);
    const started = startSubagent(program, "t1", { command: "cat", agent: "test" });
    expect(homeHasRuns(program)).toBe(true);
    tmux("kill-window", "-t", started.window);
    expect(homeHasRuns(program)).toBe(false);
  });

  it("counts a turn's silence from its session file, not its screen's turn timer", () => {
    const saved = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = path.join(root, "copilot");
    try {
      const started = startSubagent(program, "quiet", { command: "cat", agent: "copilot" });
      const dir = recordDir(program, "quiet");
      updateRun(dir, started.run, { session: "s1" });
      const now = Date.now();
      appendEntry(dir, { kind: "turn", run: started.run, phase: "start", at: new Date(now - SILENT_MS - 60_000).toISOString() } as never);
      const file = path.join(root, "copilot", "session-state", "s1", "events.jsonl");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "{}\n");
      const wrote = (now - SILENT_MS - 30_000) / 1000;
      fs.utimesSync(file, wrote, wrote);
      // Its window was active a moment ago (a turn timer ticks there), its file has been still.
      homeTick(program, () => undefined, now);
      expect(openNotice(readRecord(dir))).toMatchObject({ reason: "silent", run: started.run });
      // It wrote: the notice ends.
      fs.utimesSync(file, now / 1000, now / 1000);
      homeTick(program, () => undefined, now + 1000);
      expect(openNotice(readRecord(dir))).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.COPILOT_HOME; else process.env.COPILOT_HOME = saved;
    }
  });

  it("says on the page when a subagent in its turn shows nothing for long, or a message cannot reach it, and takes it back when that ends", () => {
    const dir = recordDir(program, "n");
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.parse("2026-12-03T10:30:00Z");
    const quietSince = now - SILENT_MS - 1000;
    expect(noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: true, activityAt: quietSince }, now)).toEqual(["silent"]);
    expect(openNotice(readRecord(dir))).toMatchObject({ reason: "silent", run: "r1", since: new Date(quietSince).toISOString() });
    expect(rowLine(readRecord(dir))).toMatch(/^No output from Kiro since \d\d:\d\d$/);
    // Seen again: one notice.
    noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: true, activityAt: quietSince }, now + 1000);
    expect(readRecord(dir).filter((entry) => entry.kind === "notice")).toHaveLength(1);
    // It printed something: the notice ends.
    noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: true, activityAt: now }, now + 2000);
    expect(openNotice(readRecord(dir))).toBeUndefined();
    // A message held because its agent does not say whether it is at its prompt.
    const delivery = { queued: 1, waiting: "the agent in pane %9 is in an unknown state, not waiting at its prompt", waitingSince: new Date(now - HELD_MS - 1000).toISOString() };
    expect(noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: false, activityAt: now, delivery }, now)).toEqual(["held"]);
    expect(openNotice(readRecord(dir))?.text).toMatch(/^A message waits for Kiro/);
    // Held because it works: no notice of that kind.
    noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: true, activityAt: now, delivery: { ...delivery, waiting: "the agent in pane %9 is working, not waiting at its prompt" } }, now);
    expect(openNotice(readRecord(dir))).toBeUndefined();
  });

  it("says on the page when its subagent has not begun on a message for a while, with why, and takes it back once a turn begins", () => {
    const dir = recordDir(program, "u");
    fs.mkdirSync(dir, { recursive: true });
    const sent = Date.parse("2026-12-07T09:41:00Z");
    appendEntry(dir, { kind: "message", from: "user", text: "Hej", at: new Date(sent).toISOString() } as never);
    const message = readRecord(dir).at(-1)!;
    const delivery = { queued: 1, waiting: "the agent in pane %9 is in an unknown state, not waiting at its prompt", waitingSince: new Date(sent).toISOString() };
    // Starting takes a while: nothing said yet.
    expect(noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: false, delivery }, sent + BEGIN_MS - 1000)).toEqual([]);
    // Then said, with why, in place of a held notice.
    expect(noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: false, delivery }, sent + HELD_MS + 1000)).toEqual(["unbegun"]);
    expect(openNotice(readRecord(dir))).toMatchObject({ reason: "unbegun", run: "r1" });
    expect(rowLine(readRecord(dir))).toMatch(/^Kiro has not begun on the message since \d\d:\d\d: it has not said that it is ready$/);
    // Given to it, and nothing since.
    fs.mkdirSync(path.join(program, ".run", "messages"), { recursive: true });
    fs.writeFileSync(path.join(program, ".run", "messages", `${message.id}.json`), JSON.stringify({ id: message.id, state: "delivered" }));
    expect(unbegunMessage(readRecord(dir))?.message.id).toBe(message.id);
    // Its agent could not open its session in the view: that is why.
    noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: true, activityAt: Date.now() }, Date.now());
    expect(noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: false, delivery, handoff: "Session is active in another process (PID 123)" }, sent + HELD_MS + 2000)).toEqual(["unbegun"]);
    expect(openNotice(readRecord(dir))?.text).toMatch(/: Session is active in another process \(PID 123\)$/);
    // A turn began: it ends.
    appendEntry(dir, { kind: "turn", run: "r1", phase: "start" });
    noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: true, activityAt: Date.now() }, Date.now());
    expect(openNotice(readRecord(dir))).toBeUndefined();
    expect(unbegunMessage(readRecord(dir))).toBeUndefined();
  });

  it("says a message it was given and never began on, and none for one its agent began in its terminal", () => {
    const dir = recordDir(program, "g");
    fs.mkdirSync(dir, { recursive: true });
    const sent = Date.now() - BEGIN_MS - 1000;
    appendEntry(dir, { kind: "message", from: "user", text: "Hej", at: new Date(sent).toISOString() } as never);
    const id = readRecord(dir).at(-1)!.id;
    fs.mkdirSync(path.join(program, ".run", "messages"), { recursive: true });
    fs.writeFileSync(path.join(program, ".run", "messages", `${id}.json`), JSON.stringify({ id, state: "delivered" }));
    expect(noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: false })).toEqual(["unbegun"]);
    expect(openNotice(readRecord(dir))?.text).toMatch(/: it was given the message and has not started on it$/);
    fs.writeFileSync(path.join(program, ".run", "messages", `${id}.json`), JSON.stringify({ id, state: "begun" }));
    expect(noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: false })).toEqual([]);
    expect(openNotice(readRecord(dir))).toBeUndefined();
  });

  it("says nothing of the coordinator's message steered into the turn under way, which its agent answered in that turn", () => {
    const dir = recordDir(program, "st");
    fs.mkdirSync(dir, { recursive: true });
    const start = Date.now() - 5 * 60_000;
    appendEntry(dir, { kind: "message", from: "coordinator", text: "Gör planen", via: "agents send", at: new Date(start).toISOString() } as never);
    appendEntry(dir, { kind: "turn", run: "r1", phase: "start", at: new Date(start + 1000).toISOString() } as never);
    appendEntry(dir, { kind: "message", from: "coordinator", text: "Ta med testerna", via: "agents send", delivery: "m-st-1", steer: true, at: new Date(start + 60_000).toISOString() } as never);
    appendEntry(dir, { kind: "post", text: "Klart", at: new Date(start + 120_000).toISOString() } as never);
    appendEntry(dir, { kind: "turn", run: "r1", phase: "end", outcome: "ok", at: new Date(start + 121_000).toISOString() } as never);
    expect(unbegunMessage(readRecord(dir))).toBeUndefined();
    expect(noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: false })).toEqual([]);
  });

  it("reads a sent message's delivery from its message record, not its entry's id", () => {
    const dir = recordDir(program, "dl");
    fs.mkdirSync(dir, { recursive: true });
    const sent = Date.now() - BEGIN_MS - 1000;
    appendEntry(dir, { kind: "message", from: "coordinator", text: "Gör planen", via: "agents send", delivery: "m-dl-1", at: new Date(sent).toISOString() } as never);
    fs.mkdirSync(path.join(program, ".run", "messages"), { recursive: true });
    fs.writeFileSync(path.join(program, ".run", "messages", "m-dl-1.json"), JSON.stringify({ id: "m-dl-1", state: "delivered" }));
    expect(noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: false })).toEqual(["unbegun"]);
    expect(openNotice(readRecord(dir))?.text).toMatch(/: it was given the message and has not started on it$/);
    fs.writeFileSync(path.join(program, ".run", "messages", "m-dl-1.json"), JSON.stringify({ id: "m-dl-1", state: "begun" }));
    expect(noteNotices(program, dir, "r1", { agent: "kiro-cli", turnOpen: false })).toEqual([]);
  });

  it("calls a subagent that ended before it began on its message a failed start, with how it ended", () => {
    const dir = recordDir(program, "k");
    fs.mkdirSync(dir, { recursive: true });
    appendEntry(dir, { kind: "message", from: "user", text: "Hej" } as never);
    // A run before it, which rested: the newest is the one that died.
    fs.writeFileSync(path.join(dir, "runs.jsonl"), `${JSON.stringify({ id: "r0", agent: "kiro-cli", start: "fresh", startedAt: new Date(Date.now() - 60_000).toISOString(), endedAt: new Date(Date.now() - 30_000).toISOString() })}\n`);
    const script = path.join(root, "kiro-fails");
    fs.writeFileSync(script, "#!/bin/sh\necho 'kiro-cli: could not reach the server'\nexit 3\n", { mode: 0o755 });
    const dying = startSubagent(program, "k", { command: script, agent: "kiro-cli" });
    for (let tries = 0; tries < 50 && tmux("display-message", "-p", "-t", dying.pane, "#{pane_dead}") !== "1"; tries++) execFileSync("sleep", ["0.1"]);
    const told: string[] = [];
    homeTick(program, () => undefined, Date.now(), undefined, (_uuid: string, text: string) => told.push(text));
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "turn", run: dying.run, phase: "end", outcome: "failed", why: "it could not start with exit status 3: kiro-cli: could not reach the server" });
    expect(told).toHaveLength(1);
    // Ended once: not said again.
    homeTick(program, () => undefined);
    expect(readRecord(dir).filter((entry) => entry.kind === "turn")).toHaveLength(1);
  });

  it("starts an agent whose start failed no more for what waits, until another is chosen (bd-198q)", () => {
    writeSettings(program, { kind: "coordinator" }, { agent: "no-such-agent-cli" });
    expect(coordinatorFor(program, { start: true })).toBeDefined();
    const dir = recordDir(program, undefined);
    const pane = readRuns(dir)[0].pane!;
    for (let tries = 0; tries < 50 && tmux("display-message", "-p", "-t", pane, "#{pane_dead}") !== "1"; tries++) execFileSync("sleep", ["0.1"]);
    homeTick(program, () => undefined, Date.now(), undefined, () => undefined);
    expect(readRuns(dir)[0]).toMatchObject({ startFailed: true });
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "turn", phase: "end", outcome: "failed", why: expect.stringMatching(/^it could not start with exit status 127: .*not found/) });
    // What a thread has for it starts no other run, tick after tick (it started one every 2 s).
    expect(coordinatorFor(program, { start: true })).toBeUndefined();
    homeTick(program, () => undefined, Date.now(), undefined, () => undefined);
    expect(coordinatorFor(program, { start: true })).toBeUndefined();
    expect(readRuns(dir)).toHaveLength(1);
    // Another agent chosen starts.
    writeSettings(program, { kind: "coordinator" }, { agent: STAND_IN });
    expect(coordinatorFor(program, { start: true })).toBeDefined();
    expect(readRuns(dir)).toHaveLength(2);
  });

  it("calls the newest run whose window went before it began a failed start", () => {
    const dir = recordDir(program, "w");
    fs.mkdirSync(dir, { recursive: true });
    appendEntry(dir, { kind: "message", from: "user", text: "Hej" } as never);
    // An earlier run that ended, then the one started for the message (runs list newest first).
    fs.writeFileSync(path.join(dir, "runs.jsonl"), [
      { id: "r0", agent: "kiro-cli", start: "fresh", startedAt: new Date(Date.now() - 60_000).toISOString(), endedAt: new Date(Date.now() - 30_000).toISOString() },
      { id: "r1", agent: "kiro-cli", start: "continued", startedAt: new Date().toISOString() },
    ].map((run) => `${JSON.stringify(run)}\n`).join(""));
    expect(endGoneRuns(program, new Set(), later())).toEqual(["r1"]);
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "turn", run: "r1", outcome: "failed", why: "its window closed before it began" });
  });

  it("says a start that failed in the record", async () => {
    fs.mkdirSync(recordDir(program, "x"), { recursive: true });
    const result = await deliverToRecord(program, "x", "Hej", { start: () => { throw new Error("Copilot is not signed in"); }, supervise: () => undefined });
    expect(result).toMatchObject({ delivered: false, failed: true });
    expect(readRecord(recordDir(program, "x")).at(-1)).toMatchObject({ kind: "turn", phase: "end", outcome: "failed", why: "Copilot is not signed in" });
  });

  it("calls a subagent that died mid-turn interrupted, reminds a turn that posted nothing once, and rests an idle one", () => {
    const dir = recordDir(program, "a");
    const dying = startSubagent(program, "a", { command: "false", agent: "claude" });
    appendEntry(dir, { kind: "turn", run: dying.run, phase: "start" });
    for (let tries = 0; tries < 50 && tmux("display-message", "-p", "-t", dying.pane, "#{pane_dead}") !== "1"; tries++) execFileSync("sleep", ["0.1"]);
    const reminders: string[] = [];
    const remind = (_uuid: string, text: string) => reminders.push(text);
    expect(homeTick(program, remind)).toBe(0);
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "turn", phase: "end", outcome: "interrupted", why: "Claude ended with exit status 1" });
    expect(readRuns(dir)[0]).toMatchObject({ endedAt: expect.any(String), why: "ended in its turn: Claude ended with exit status 1" });
    const live = startSubagent(program, "b", { command: "cat", agent: "kiro" });
    const bdir = recordDir(program, "b");
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "start" });
    appendEntry(bdir, { kind: "report", text: "Hittade felet", state: "blocked" });
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "end", outcome: "ok" });
    expect(homeTick(program, remind)).toBe(1);
    expect(homeTick(program, remind)).toBe(1);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toMatch(/You reported blocked/);
    expect(reminders[0]).toMatch(/agents post/);
    // The turn the reminder began gets none of its own, and a turn that asked the user (a card)
    // said something: neither is reminded.
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "start" });
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "end", outcome: "ok" });
    homeTick(program, remind);
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "start" });
    appendEntry(bdir, { kind: "card", card: "q1", ask: "question", text: "Vilken port?" });
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "end", outcome: "ok" });
    homeTick(program, remind);
    expect(reminders).toHaveLength(1);
    appendEntry(bdir, { kind: "answer", card: "q1", text: "8080" });
    // A turn that only moved the work along (a progress report, nothing else) owes the user
    // nothing: it is not reminded to post (Peter, 2026-12-16).
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "start" });
    appendEntry(bdir, { kind: "report", text: "Halvvägs" });
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "end", outcome: "ok" });
    homeTick(program, remind);
    expect(reminders).toHaveLength(1);
    // A report is for the coordinator: a turn that reported done and posted nothing is reminded
    // to post its result.
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "start" });
    appendEntry(bdir, { kind: "report", text: "Klart, väntar på beslut", state: "done" });
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "end", outcome: "ok" });
    homeTick(program, remind);
    expect(reminders).toHaveLength(2);
    expect(reminders.at(-1)).toMatch(/You reported done/);
    expect(reminders.at(-1)).toMatch(/agents post/);
    const remindedSoFar = reminders.length;
    // A permission it asked for says nothing to the user: that turn is reminded.
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "start" });
    appendEntry(bdir, { kind: "card", card: "perm-9", ask: "permission", text: "May it: ls?", options: ["Allow"] });
    appendEntry(bdir, { kind: "answer", card: "perm-9", choice: "Allow" });
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "end", outcome: "ok" });
    homeTick(program, remind);
    expect(reminders).toHaveLength(remindedSoFar);
    // A turn someone began by writing in its terminal is answered there: no reminder.
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "start", terminal: true, typedThere: true });
    appendEntry(bdir, { kind: "turn", run: live.run, phase: "end", outcome: "ok", terminal: true });
    homeTick(program, remind);
    expect(reminders).toHaveLength(remindedSoFar);
    // The coordinator is reminded only of a turn the user's own message began (2026-12-21).
    const coordinator = startSubagent(program, undefined, { command: "cat", agent: "codex" });
    const cdir = recordDir(program);
    appendEntry(cdir, { kind: "turn", run: coordinator.run, phase: "start" });
    appendEntry(cdir, { kind: "turn", run: coordinator.run, phase: "end", outcome: "ok" });
    homeTick(program, remind);
    expect(reminders).toHaveLength(remindedSoFar);
    appendEntry(cdir, { kind: "message", from: "user", text: "Hur går det?" });
    appendEntry(cdir, { kind: "turn", run: coordinator.run, phase: "start" });
    appendEntry(cdir, { kind: "turn", run: coordinator.run, phase: "end", outcome: "ok" });
    homeTick(program, remind);
    expect(reminders).toHaveLength(remindedSoFar + 1);
    expect(reminders.at(-1)).toMatch(/The user wrote to you/);
    expect(homeTick(program, remind, Date.now() + REST_IDLE_MS + 1000)).toBe(0);
    expect(runningSubagent(program, "b")).toBeUndefined();
    expect(readRuns(bdir)[0].why).toMatch(/rested/);
  });

  it("does not remind a coordinator's first wake after a rest of the user's message an earlier run answered", () => {
    const cdir = recordDir(program);
    const reminders: string[] = [];
    const remind = (_uuid: string, text: string) => reminders.push(text);
    const first = startSubagent(program, undefined, { command: "cat", agent: "claude" });
    const at = (seconds: number) => new Date(Date.now() - 600_000 + seconds * 1000);
    appendEntry(cdir, { kind: "message", from: "user", text: "Starta en tråd" }, at(0));
    appendEntry(cdir, { kind: "turn", run: first.run, phase: "start" }, at(1));
    appendEntry(cdir, { kind: "post", text: "Jag startade tråden." }, at(5));
    appendEntry(cdir, { kind: "turn", run: first.run, phase: "end", outcome: "ok" }, at(6));
    homeTick(program, remind);
    restSubagent(program, undefined, "rested after 30 minutes idle");
    // A thread's report wakes it in a new run, which goes on in its session; it ends without a post.
    const second = startSubagent(program, undefined, { command: "cat", agent: "claude" });
    appendEntry(cdir, { kind: "turn", run: second.run, phase: "start" }, at(100));
    appendEntry(cdir, { kind: "turn", run: second.run, phase: "end", outcome: "ok" }, at(104));
    homeTick(program, remind);
    expect(reminders).toEqual([]);
    // A message of the user's after that rest is still theirs to be answered.
    appendEntry(cdir, { kind: "message", from: "user", text: "Hur går det?" }, at(200));
    appendEntry(cdir, { kind: "turn", run: second.run, phase: "start" }, at(201));
    appendEntry(cdir, { kind: "turn", run: second.run, phase: "end", outcome: "ok" }, at(205));
    homeTick(program, remind);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toMatch(/The user wrote to you/);
  });

  it("still reminds a run that takes up the user's message a cut-off turn of an earlier run left", () => {
    const at = (seconds: number) => new Date(Date.now() - 600_000 + seconds * 1000);
    for (const [task, outcome] of [["i1", "interrupted"], ["i2", "stopped"], ["i3", "failed"]] as const) {
      const dir = recordDir(program, task);
      const reminders: string[] = [];
      const first = startSubagent(program, task, { command: "cat", agent: "claude" });
      appendEntry(dir, { kind: "message", from: "user", text: "Hur går det?" }, at(0));
      appendEntry(dir, { kind: "turn", run: first.run, phase: "start" }, at(1));
      appendEntry(dir, { kind: "turn", run: first.run, phase: "end", outcome }, at(5));
      restSubagent(program, task, "another agent was chosen");
      const second = startSubagent(program, task, { command: "cat", agent: "codex" });
      appendEntry(dir, { kind: "turn", run: second.run, phase: "start" }, at(6));
      appendEntry(dir, { kind: "turn", run: second.run, phase: "end", outcome: "ok" }, at(9));
      homeTick(program, (_uuid: string, text: string) => reminders.push(text));
      expect(reminders, outcome).toEqual([expect.stringMatching(/The user wrote to you/)]);
      restSubagent(program, task);
    }
  });

  it("compacts a large hosted coordinator before it rests, then rests it once that has ended", () => {
    const dir = recordDir(program);
    const started = startSubagent(program, undefined, { command: "cat", agent: "claude" });
    tmux("set-option", "-p", "-t", started.pane, "@agents_acp_hosted", "1");
    updateRun(dir, started.run, { compacts: true });
    const said = new Date();
    appendEntry(dir, { kind: "turn", run: started.run, phase: "start" }, said);
    appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "quiet" }, said);
    fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify({ run: started.run, tokens: REST_COMPACT_TOKENS + 80_000, at: said.toISOString() }));
    const asked: string[] = [];
    const compact = (pane: string) => { asked.push(pane); return { state: "prompted" }; };
    const idle = Date.now() + REST_IDLE_MS + 1000;
    // Idle long enough to rest: it is asked to compact instead, and stays.
    expect(homeTick(program, () => undefined, idle, undefined, undefined, compact)).toBe(1);
    expect(asked).toEqual([started.pane]);
    expect(runningSubagent(program, undefined)?.pane).toBe(started.pane);
    // While that compaction has not begun, it is neither cut off nor asked again.
    expect(homeTick(program, () => undefined, idle + 5000, undefined, undefined, compact)).toBe(1);
    expect(asked).toHaveLength(1);
    // Its host ends the compaction (the mark gone, the size from before it dropped): idle again
    // for as long, it rests without another compaction.
    const done = new Date(idle + 60_000);
    fs.rmSync(path.join(dir, "compacting.json"));
    fs.rmSync(path.join(dir, "usage.json"));
    appendEntry(dir, { kind: "turn", run: started.run, phase: "start" }, done);
    appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "compacted" }, done);
    expect(homeTick(program, () => undefined, idle + 120_000, undefined, undefined, compact)).toBe(1);
    expect(homeTick(program, () => undefined, done.getTime() + REST_IDLE_MS + 1000, undefined, undefined, compact)).toBe(0);
    expect(asked).toHaveLength(1);
    expect(readRuns(dir)[0].why).toMatch(/rested/);
  });

  it("compacts a large thread that waits on the user's answer while its cache is warm, and keeps it running", () => {
    const dir = recordDir(program, "wi-asks");
    fs.mkdirSync(dir, { recursive: true });
    const started = startSubagent(program, "wi-asks", { command: "cat", agent: "claude" });
    tmux("set-option", "-p", "-t", started.pane, "@agents_acp_hosted", "1");
    updateRun(dir, started.run, { compacts: true });
    const ended = Date.now();
    appendEntry(dir, { kind: "turn", run: started.run, phase: "start" }, new Date(ended));
    appendEntry(dir, { kind: "card", card: "q1", ask: "question", run: started.run, text: "Which one?" }, new Date(ended));
    appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "ok" }, new Date(ended));
    fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify({ run: started.run, tokens: REST_COMPACT_TOKENS + 80_000, at: new Date(ended).toISOString() }));
    const asked: string[] = [];
    let takes = false;
    const tick = (now: number) => homeTick(program, () => undefined, now, undefined, undefined, (pane: string) => { asked.push(pane); return takes && { state: "prompted" }; });
    expect(tick(ended + REST_IDLE_MS - 60_000)).toBe(1);
    expect(asked).toEqual([]);
    // Its host does not take it: asked again after a while, not at every tick.
    expect(tick(ended + REST_IDLE_MS + 1000)).toBe(1);
    expect(tick(ended + REST_IDLE_MS + 3000)).toBe(1);
    expect(asked).toEqual([started.pane]);
    expect(fs.existsSync(path.join(dir, "compacting.json"))).toBe(false);
    takes = true;
    asked.length = 0;
    expect(tick(ended + REST_IDLE_MS + COMPACT_WAIT_MS + 1000)).toBe(1);
    expect(asked).toEqual([started.pane]);
    // Its host ends the compaction: it waits on for the answer, and is not compacted again.
    const done = new Date(ended + REST_IDLE_MS + COMPACT_WAIT_MS + 60_000);
    fs.rmSync(path.join(dir, "compacting.json"));
    appendEntry(dir, { kind: "turn", run: started.run, phase: "start" }, done);
    appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "compacted" }, done);
    expect(tick(done.getTime() + REST_IDLE_MS + 1000)).toBe(1);
    expect(asked).toHaveLength(1);
    expect(runningSubagent(program, "wi-asks")?.pane).toBe(started.pane);
    expect(openCard(readRecord(dir))?.card).toBe("q1");
  });

  it("does not rest a thread whose background command runs, until it has waited for hours; it and its coordinator are then told", () => {
    const dir = recordDir(program, "wi-builds");
    fs.mkdirSync(dir, { recursive: true });
    const started = startSubagent(program, "wi-builds", { command: "cat", agent: "claude" });
    tmux("set-option", "-p", "-t", started.pane, "@agents_acp_hosted", "1");
    const ended = Date.now();
    appendEntry(dir, { kind: "turn", run: started.run, phase: "start" }, new Date(ended));
    appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "ok" }, new Date(ended));
    writeBackground(dir, started.run, [{ id: "b1", what: "npm test", since: ended }]);
    const wakes: Array<[string, string]> = [];
    const again: Array<[string | undefined, string]> = [];
    const tick = (now: number) => homeTick(program, () => undefined, now, undefined, (_uuid, text, _summary, task) => wakes.push([task, text]), undefined, undefined, (task, line) => again.push([task, line]));
    expect(tick(ended + REST_IDLE_MS + 1000)).toBe(1);
    expect(tick(ended + backgroundWaitMs() - 60_000)).toBe(1);
    expect(runningSubagent(program, "wi-builds")?.pane).toBe(started.pane);
    expect([wakes, again]).toEqual([[], []]);
    expect(tick(ended + backgroundWaitMs() + 1000)).toBe(0);
    expect(readRuns(dir)[0].why).toBe("rested after 3 hours idle");
    expect(readRecord(dir).at(-1)).toMatchObject({ kind: "notice", reason: "stopped", text: 'Background command "npm test" was stopped: rested after 3 hours idle' });
    expect(wakes).toEqual([["wi-builds", expect.stringContaining('"npm test"')]]);
    expect(again).toEqual([["wi-builds", expect.stringContaining('Your background command "npm test" was stopped')]]);
  });

  it("rests a thread once its background command has ended, and one resolved at once, its record saying what stopped", () => {
    for (const resolved of [false, true]) {
      const task = resolved ? "wi-over" : "wi-built";
      const dir = recordDir(program, task);
      fs.mkdirSync(dir, { recursive: true });
      const started = startSubagent(program, task, { command: "cat", agent: "claude" });
      tmux("set-option", "-p", "-t", started.pane, "@agents_acp_hosted", "1");
      appendEntry(dir, { kind: "turn", run: started.run, phase: "start" });
      appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "ok" });
      if (resolved) appendEntry(dir, { kind: "resolved", who: "user" }, new Date(Date.now() + 10));
      writeBackground(dir, started.run, resolved ? [{ id: "b1", what: "npm run dev", since: 1 }] : []);
      const told: string[] = [];
      // Its command ended just now, long after its turn: the turn that end starts is on its way.
      if (!resolved) {
        const file = path.join(dir, "background.json");
        const later = Date.now() + 2 * REST_IDLE_MS;
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), at: new Date(later).toISOString() }));
        expect(homeTick(program, () => undefined, later + 1000)).toBe(1);
        writeBackground(dir, started.run, []);
      }
      expect(homeTick(program, () => undefined, Date.now() + (resolved ? 1000 : REST_IDLE_MS + 1000), undefined, (_uuid, text) => told.push(text), undefined, undefined, (_task, line) => told.push(line))).toBe(0);
      expect(told).toEqual([]);
      expect(readRecord(dir).filter((entry) => entry.kind === "notice").map((entry) => entry.text)).toEqual(resolved ? ['Background command "npm run dev" was stopped: its thread was resolved'] : []);
    }
  });

  it("does not compact one whose cache is long cold (the computer slept): it rests as it is, or waits on", () => {
    for (const asks of [false, true]) {
      const task = asks ? "wi-cold-asks" : "wi-cold";
      const dir = recordDir(program, task);
      fs.mkdirSync(dir, { recursive: true });
      const started = startSubagent(program, task, { command: "cat", agent: "claude" });
      tmux("set-option", "-p", "-t", started.pane, "@agents_acp_hosted", "1");
      updateRun(dir, started.run, { compacts: true });
      if (asks) appendEntry(dir, { kind: "card", card: "q2", ask: "question", run: started.run, text: "Which one?" });
      appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "ok" });
      fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify({ run: started.run, tokens: REST_COMPACT_TOKENS * 2, at: new Date().toISOString() }));
      const asked: string[] = [];
      homeTick(program, () => undefined, Date.now() + REST_COMPACT_WARM_MS + 60_000, undefined, undefined, (pane: string) => { asked.push(pane); return { state: "prompted" }; });
      expect(asked).toEqual([]);
      expect(Boolean(runningSubagent(program, task))).toBe(asks);
      if (asks) restSubagent(program, task);
    }
  });

  it("rests at once one that is small, not hosted, offered no compact, has it turned off, or whose compaction was not taken", () => {
    const rests = (task: string | undefined, setup: (dir: string, run: string, pane: string) => void, answer: false | object = { state: "prompted" }, compacts: boolean | null = true) => {
      const dir = recordDir(program, task);
      const started = startSubagent(program, task, { command: "cat", agent: "claude" });
      if (compacts !== null) updateRun(dir, started.run, { compacts });
      setup(dir, started.run, started.pane);
      appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "quiet" });
      const asked: string[] = [];
      const ticked = homeTick(program, () => undefined, Date.now() + REST_IDLE_MS + 1000, undefined, undefined, (pane: string) => { asked.push(pane); return answer; });
      expect(runningSubagent(program, task)).toBeUndefined();
      expect(fs.existsSync(path.join(dir, "compacting.json"))).toBe(false);
      return { ticked, asked };
    };
    const big = (dir: string, run: string) => fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify({ run, tokens: REST_COMPACT_TOKENS * 2, at: new Date().toISOString() }));
    const hosted = (pane: string) => tmux("set-option", "-p", "-t", pane, "@agents_acp_hosted", "1");
    expect(rests(undefined, (dir, run, pane) => { hosted(pane); fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify({ run, tokens: 40_000 })); }).asked).toEqual([]);
    expect(rests(undefined, (dir, run) => big(dir, run)).asked).toEqual([]);
    expect(rests(undefined, (dir, run, pane) => { hosted(pane); big(dir, run); }, false).asked).toHaveLength(1);
    // A session that offered no compact (an old Copilot takes "/compact" as a message), or one
    // that never said, is not asked.
    expect(rests(undefined, (dir, run, pane) => { hosted(pane); big(dir, run); }, { state: "prompted" }, false).asked).toEqual([]);
    expect(rests(undefined, (dir, run, pane) => { hosted(pane); big(dir, run); }, { state: "prompted" }, null).asked).toEqual([]);
    // Turned off: the coordinator's own, the workers' default, a thread's own.
    writeRestCompaction(program, { kind: "coordinator" }, false);
    expect(rests(undefined, (dir, run, pane) => { hosted(pane); big(dir, run); }, false).asked).toEqual([]);
    writeRestCompaction(program, { kind: "coordinator" }, true);
    writeRestCompaction(program, { kind: "workers" }, false);
    expect(rests("wi-7", (dir, run, pane) => { fs.mkdirSync(dir, { recursive: true }); hosted(pane); big(dir, run); }, false).asked).toEqual([]);
  });

  it("calls a context large for compacting at rest by its agent's window: half of it, at most the app's rule", () => {
    expect(restCompactTokens(1_000_000)).toBe(REST_COMPACT_TOKENS);
    expect(restCompactTokens(258_400)).toBe(129_200);
    expect(restCompactTokens(128_000)).toBe(64_000);
    expect(restCompactTokens(undefined)).toBe(REST_COMPACT_TOKENS);
    expect(restCompactTokens(0)).toBe(REST_COMPACT_TOKENS);
    const rests = (task: string, tokens: number, size: number) => {
      const dir = recordDir(program, task);
      fs.mkdirSync(dir, { recursive: true });
      const started = startSubagent(program, task, { command: "cat", agent: "codex" });
      tmux("set-option", "-p", "-t", started.pane, "@agents_acp_hosted", "1");
      updateRun(dir, started.run, { compacts: true });
      appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "quiet" });
      fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify({ run: started.run, tokens, size, at: new Date().toISOString() }));
      const asked: string[] = [];
      homeTick(program, () => undefined, Date.now() + REST_IDLE_MS + 1000, undefined, undefined, (pane: string) => { asked.push(pane); return { state: "prompted" }; });
      fs.rmSync(path.join(dir, "compacting.json"), { force: true });
      restSubagent(program, task);
      return asked.length;
    };
    // 120k is large in a 200k window, not in a 1M one.
    expect(rests("wi-11", 120_000, 200_000)).toBe(1);
    expect(rests("wi-12", 120_000, 1_000_000)).toBe(0);
  });

  it("compacts a large hosted thread before it rests, as it does the coordinator (Compact when resting)", () => {
    const dir = recordDir(program, "wi-9");
    fs.mkdirSync(dir, { recursive: true });
    const started = startSubagent(program, "wi-9", { command: "cat", agent: "copilot" });
    tmux("set-option", "-p", "-t", started.pane, "@agents_acp_hosted", "1");
    updateRun(dir, started.run, { compacts: true });
    const said = new Date();
    appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "ok" }, said);
    appendEntry(dir, { kind: "post", text: "Klart" }, said);
    fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify({ run: started.run, tokens: REST_COMPACT_TOKENS + 10_000, at: said.toISOString() }));
    const asked: string[] = [];
    const compact = (pane: string) => { asked.push(pane); return { state: "prompted" }; };
    expect(homeTick(program, () => undefined, Date.now() + REST_IDLE_MS + 1000, undefined, undefined, compact)).toBe(1);
    expect(asked).toEqual([started.pane]);
    expect(fs.existsSync(path.join(dir, "compacting.json"))).toBe(true);
    // A thread of its own set to off is not asked.
    fs.rmSync(path.join(dir, "compacting.json"));
    writeRestCompaction(program, { kind: "thread", task: "wi-9" }, false);
    expect(homeTick(program, () => undefined, Date.now() + REST_IDLE_MS + 1000, undefined, undefined, compact)).toBe(0);
    expect(asked).toHaveLength(1);
  });

  it("does not rest an agent whose compaction the page asked for until it has had its time", () => {
    const dir = recordDir(program, "wi-8");
    const started = startSubagent(program, "wi-8", { command: "cat", agent: "claude" });
    appendEntry(dir, { kind: "turn", run: started.run, phase: "end", outcome: "ok" });
    const at = Date.now() + REST_IDLE_MS + 1000;
    fs.writeFileSync(path.join(dir, "compacting.json"), JSON.stringify({ run: started.run, at: new Date(at).toISOString() }));
    expect(homeTick(program, () => undefined, at)).toBe(1);
    expect(homeTick(program, () => undefined, at + COMPACT_WAIT_MS + 1000)).toBe(0);
  });

  it("counts idle from a subagent's start when its record has been quiet for longer", () => {
    const dir = recordDir(program, "quiet");
    fs.mkdirSync(dir, { recursive: true });
    appendEntry(dir, { kind: "post", text: "Klart" }, new Date(Date.now() - 3 * REST_IDLE_MS));
    // Started for something that writes no entry (a thread's failure told to it).
    const started = startSubagent(program, "quiet", { command: "cat", agent: "claude" });
    expect(homeTick(program, () => undefined)).toBe(1);
    expect(runningSubagent(program, "quiet")?.pane).toBe(started.pane);
    expect(homeTick(program, () => undefined, Date.now() + REST_IDLE_MS + 1000)).toBe(0);
    expect(readRuns(dir)[0].why).toMatch(/rested/);
  });

  it("keeps an ended window until nobody has it linked, then closes it", () => {
    const started = startSubagent(program, undefined, { command: "true", agent: "test" });
    for (let tries = 0; tries < 50 && tmux("display-message", "-p", "-t", started.pane, "#{pane_dead}") !== "1"; tries++) execFileSync("sleep", ["0.1"]);
    expect(tmux("display-message", "-p", "-t", started.pane, "#{pane_dead}")).toBe("1");
    expect(runningSubagent(program, undefined)).toBeUndefined();
    tmux("link-window", "-d", "-s", started.window, "-t", "work:");
    expect(closeEndedWindows(program)).toEqual([]);
    tmux("unlink-window", "-t", `work:${tmux("display-message", "-p", "-t", started.pane, "#{window_index}")}`);
    expect(closeEndedWindows(program)).toEqual([started.window]);
    expect(readRuns(recordDir(program)).at(0)?.endedAt).toEqual(expect.any(String));
  });
});

describe("a start that is under way or was cut off", () => {
  /** What a CLI that died in the middle of a start leaves: the window and its run, no agent. */
  function halfStarted() {
    appendRun(recordDir(program), { id: "run-half", agent: STAND_IN, start: "fresh", startedAt: new Date().toISOString() });
    const [window, pane] = tmux("new-window", "-d", "-P", "-F", "#{window_id}\t#{pane_id}", "-t", `=${ensureHome(program)}:`, "exec sleep 30").split("\t");
    tmux("set-option", "-w", "-t", window, "@agents_task", "coordinator");
    tmux("set-option", "-w", "-t", window, "@agents_run", "run-half");
    tmux("set-option", "-p", "-t", pane, "@agents_program", program);
    return pane;
  }

  it("is no agent yet: a message to it starts one, and reaches it", async () => {
    const half = halfStarted();
    expect(runningSubagent(program, undefined)).toBeUndefined();
    const sent = await deliverToRecord(program, undefined, "Hello", { supervise: () => undefined });
    expect(sent).toMatchObject({ delivered: true, started: true });
    const running = runningSubagent(program, undefined);
    expect(running?.pane).not.toBe(half);
    expect(queueNames(program, runUUID(running!.pane), ".txt").length).toBeGreaterThan(0);
  });
});

describe("the user's message to a coordinator", () => {
  it("carries the threads' notes it held after the user's words, and the line stays theirs", () => {
    const pane = tmux("display-message", "-p", "-t", "work", "#{pane_id}");
    tmux("send-keys", "-t", pane, "cat", "Enter");
    // A slow machine's shell may not have started cat yet, and would take the line itself.
    for (let tries = 0; tries < 50 && tmux("display-message", "-p", "-t", pane, "#{pane_current_command}") !== "cat"; tries++) execFileSync("sleep", ["0.1"]);
    const uuid = "c-1";
    const held = enqueueRider(program, uuid, "Thread pay posted: the refund flow is done", "Thread pay posted", undefined, { kind: "thread", thread: "pay", from: "worker:pay" }, { due: Date.now() - 1, held: true });
    settleScreened(program, uuid, queueNames(program, uuid, ".info"), "hold");
    enqueueMessage(program, uuid, "From the user: how are the threads?", "how are the threads?", "m-1", { event: { kind: "message", from: "user" } });
    expect(held).toBeTruthy();
    const names = queueNames(program, uuid, ".txt");
    expect(typeQueuedLines(program, uuid, { paneID: pane }, names, undefined)).toBe(true);
    // Taken with the user's turn, not left for a turn of agents' that may be hours off.
    expect(queueNames(program, uuid, ".info")).toEqual([]);
    const file = fs.readdirSync(path.join(program, "messages")).filter((name) => name.endsWith(".md")).map((name) => path.join(program, "messages", name))[0];
    const text = fs.readFileSync(file, "utf8");
    const at = (words: string) => text.indexOf(words);
    expect(at("how are the threads?")).toBeGreaterThanOrEqual(0);
    expect(at("for knowing only")).toBeGreaterThan(at("how are the threads?"));
    expect(at("the refund flow is done")).toBeGreaterThan(at("for knowing only"));
    const typedLine = () => tmux("capture-pane", "-p", "-J", "-t", pane).split("\n").find((row) => row.includes("<agents-event")) ?? "";
    for (let tries = 0; tries < 50 && !parseEnvelopeLine(typedLine()); tries++) execFileSync("sleep", ["0.1"]);
    const line = typedLine();
    expect(parseEnvelopeLine(line)).toMatchObject({ from: "user", words: "verbatim", summary: "how are the threads?" });
  });
});
