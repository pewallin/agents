// @ts-nocheck
// `agents send <task> --from user --program <dir> "<text>"` (threads rework, step 2, M3): writing is
// enough to wake a thread. The user's message lands in the record at once; then the CLI delivers it
// to the thread's running subagent in the agents' home (queued for its prompt), or starts one there
// in the background and delivers it as that subagent's first line. A start that fails is a `turn
// end failed` entry the page shows in place. Never through the app's controls, so it works while
// the app is closed. Without a task it is the coordinator's.
//
// Today's `agents app agent send --from user` stays what the app runs until step 3.
import fs from "node:fs";
import path from "node:path";
import { requestID } from "./app-socket.js";
import { languageReminder, enqueueMessage } from "./messages.js";
import { fail } from "./output.js";
import { programLanguage, readJSON } from "./program.js";
import { ensureSupervisor } from "./supervisor-control.js";
import { recordStartFailure, runningSubagent, startSubagent } from "./home.js";
import { appendEntry, openCard, readRecord, recordDir, shownPosts } from "./record.js";
import { answerUserQuestions } from "./questions.js";
import { runTMux } from "./panes.js";
import { requireUserAct } from "./send.js";
import { ensureSharedCLI, sharedCLIPath, workerGuidePath } from "./briefs.js";
import { protocolFile } from "./coordinator.js";

/** How many of the record's latest entries a fresh subagent is given. */
export const FRESH_ENTRIES = 20;

/** The agent a record's subagents run: the thread's own launch command, else the project's. */
export function recordAgent(program, task) {
  const meta = task ? readJSON(path.join(recordDir(program, task), "task.json"), {}) : {};
  const project = readJSON(path.join(program, "program.json"), {});
  return String(meta.launchCommand || project.agent || "kiro-cli").trim();
}

/** What a fresh subagent starts from: its brief, the record's recent entries and the memory. */
export function freshPrompt(program, task) {
  const dir = recordDir(program, task || undefined);
  const recent = readRecord(dir).slice(-FRESH_ENTRIES).flatMap((entry) => {
    if (entry.kind === "message") return [entry.from === "user" ? `- the user (${entry.at}): ${entry.text}` : `- ${entry.who || "an agent"}, not the user (${entry.at}): ${entry.text}`];
    if (entry.kind === "post") return [`- you posted (${entry.at}): ${entry.text}`];
    if (entry.kind === "report") return [`- you reported (${entry.at}): ${entry.text.split("\n")[0]}`];
    if (entry.kind === "card") return [`- you asked the user (${entry.at}): ${entry.text}`];
    if (entry.kind === "answer") return [`- the user answered: ${entry.text ?? entry.choice ?? ""}`];
    return [];
  });
  const brief = task ? path.join(dir, "brief.md") : undefined;
  const memory = path.join(program, "MEMORY.md");
  return [
    task
      ? `ROLE: worker. You work on thread "${task}" of the project in ${program}. Read ${workerGuidePath(program)} once: how workers work here. Run the CLI as ${sharedCLIPath()}.`
      : `ROLE: coordinator of the project in ${program}. Your protocol: ${protocolFile() || "the agents-coordinator skill's coordinator.md"}; read it first. Run the CLI as ${sharedCLIPath()}.`,
    brief && fs.existsSync(brief) ? `Your brief: ${brief}. Read it first.` : undefined,
    fs.existsSync(memory) ? `The project's memory: ${memory}.` : undefined,
    recent.length ? `The thread so far (latest ${recent.length} entries):\n${recent.join("\n")}` : "Nothing has been said in the thread yet.",
    `Say what the user should read with \`${sharedCLIPath()} agent post "<text>"\` (short, their language); ${task ? `report to the coordinator with \`${sharedCLIPath()} agent report "<text>" [--done]\`` : "end a turn a wake began that tells them nothing with `" + sharedCLIPath() + " agent quiet`"}. ${languageReminder(program)}`,
  ].filter(Boolean).join("\n\n");
}

/** Delivers the user's message to a record: to its running subagent, or a new one it starts. */
export function deliverToRecord(program, task, text, { via = "app", from = "user", who, start = startSubagent, supervise = ensureSupervisor } = {}) {
  const dir = recordDir(program, task || undefined);
  if (task && !fs.existsSync(dir)) fail(2, "unknownThread", `No thread '${task}' in ${program}.`);
  ensureSharedCLI();
  // An open card waits on the user: this is its answer (the card leaves), else a message. A card
  // for what a subagent asks in its terminal is answered there (Open Terminal), never here.
  const open = from === "user" ? openCard(readRecord(dir)) : undefined;
  const card = open && !open.terminal ? open : undefined;
  // A permission its agent asked for: an option's name is the pick, which its host answers with;
  // other words answer no option and go to the agent as a message.
  if (card?.ask === "permission") {
    const picked = (card.options ?? []).includes(text);
    appendEntry(dir, { kind: "answer", card: card.card, ...(picked ? { choice: text } : {}) });
    if (picked) return { message: card.card, delivered: true, permission: true };
  }
  const question = card && card.ask !== "permission" ? card : undefined;
  const answered = question ? answerUserQuestions(program, { task }, Date.now(), text) : [];
  if (question && answered.length === 0) appendEntry(dir, { kind: "answer", card: question.card, text });
  const message = question ? { id: question.card } : appendEntry(dir, { kind: "message", from, text, via, ...(who ? { who } : {}) });
  let running = runningSubagent(program, task);
  let started;
  if (!running) {
    try {
      started = start(program, task, { command: recordAgent(program, task), agent: recordAgent(program, task).split(/\s+/)[0], start: "fresh", why: from === "user" ? "the user wrote" : `${who || "an agent"} made the project` });
      running = { window: started.window, pane: started.pane, run: started.run };
    } catch (error) {
      recordStartFailure(program, task, undefined, error instanceof Error ? error.message : String(error));
      return { message: message.id, delivered: false, failed: true };
    }
  }
  const uuid = runTMux(["show-options", "-p", "-v", "-t", running.pane, "@agents_uuid"]);
  if (!uuid) {
    recordStartFailure(program, task, running.run, "its window has no agent to deliver to");
    return { message: message.id, delivered: false, failed: true };
  }
  if (started) enqueueMessage(program, uuid, freshPrompt(program, task), "Your start", undefined, { lines: true, event: { kind: "start", thread: task || undefined } });
  if (from === "user") {
    enqueueMessage(program, uuid, `From the user${question ? `, answering your question "${question.text}"` : ""}:\n${text}`, question ? "Answer from the user" : "Message from the user", undefined, { lines: true, event: { kind: "message", from: "user", thread: task || undefined } });
  } else {
    // Not the user's words: an agent made the project and gave it this goal (agents project new).
    enqueueMessage(program, uuid, `From ${who || "an agent"}, who made this project for the user (not the user's own words):\n${text}`, "Goal from an agent", undefined, { lines: true, event: { kind: "message", from: "agent", thread: task || undefined } });
  }
  supervise(program);
  return { message: message.id, delivered: true, run: running.run, started: Boolean(started) };
}

export async function runRecordSend(args) {
  const words = [...args];
  const flag = (name) => { const at = words.indexOf(`--${name}`); if (at < 0) return undefined; const value = words[at + 1]; words.splice(at, 2); return value; };
  const program = flag("program");
  const from = flag("from");
  const json = words.includes("--json") ? (words.splice(words.indexOf("--json"), 1), true) : false;
  // ⌥⏎ (a steer) is queued like ⏎ until steering through the home lands (the CLI's steer path).
  if (words.includes("--steer")) words.splice(words.indexOf("--steer"), 1);
  if (from !== "user") fail(64, "usage", "agents send takes --from user: the user's message, from the app.");
  // Only the app sends as the user (AGENTS_USER_ACT, checked over its socket).
  await requireUserAct();
  if (!program) fail(64, "usage", "agents send needs --program <dir>.");
  const [task, ...rest] = words;
  const text = rest.join(" ").trim();
  if (!text) fail(64, "usage", "agents send <task|coordinator> --from user --program <dir> \"<text>\"");
  const result = deliverToRecord(path.resolve(program), task === "coordinator" ? undefined : task, text);
  void json;
  return { id: requestID("cli"), ok: true, result };
}

export { programLanguage, shownPosts };

/** `agents resolve <task> --program <dir> [--reopen]` (threads rework, D3): the user resolves a
 *  thread (its subagent rests at once) or reopens it. From the app only (AGENTS_USER_ACT). */
export async function runRecordResolve(args) {
  const words = [...args];
  const at = words.indexOf("--program");
  const program = at >= 0 ? words.splice(at, 2)[1] : undefined;
  const reopen = words.includes("--reopen");
  const [task] = words.filter((word) => !word.startsWith("--"));
  if (!program || !task) fail(64, "usage", "agents resolve <task> --program <dir> [--reopen]");
  await requireUserAct();
  const dir = path.resolve(program);
  if (!fs.existsSync(recordDir(dir, task))) fail(2, "unknownThread", `No thread '${task}' in ${dir}.`);
  const { markResolved, markUnresolved } = await import("./threads.js");
  if (reopen) markUnresolved(dir, task);
  else {
    markResolved(dir, task, undefined, { kind: "done", by: "user" });
    const { restSubagent } = await import("./home.js");
    restSubagent(dir, task, "its thread was resolved");
  }
  return { id: requestID("cli"), ok: true, result: { task, resolved: !reopen } };
}

/**
 * `agents project new --name <name> [--folder <dir>] [--goal "<goal>"] [--agent "<command>"]`
 * (threads rework): any agent can make a project for the user. It gets a program of its own and,
 * with a goal, its coordinator starts in the project's agents' home with it, marked as the agent's
 * words, never the user's. The user opens it from the picker; nothing on screen changes.
 */
export async function runProjectNew(args) {
  const words = [...args];
  const flag = (name) => { const at = words.indexOf(`--${name}`); if (at < 0) return undefined; const value = words[at + 1]; words.splice(at, 2); return value; };
  const name = flag("name");
  const folder = path.resolve(flag("folder") || process.cwd());
  const goal = flag("goal")?.trim();
  const own = process.env.TMUX_PANE ? runTMux(["show-options", "-p", "-q", "-v", "-t", process.env.TMUX_PANE, "@agents_command_launch"]) : undefined;
  const agent = (flag("agent") || own || "claude").trim();
  if (!name?.trim()) fail(64, "usage", "agents project new --name <name> [--folder <dir>] [--goal \"<goal>\"] [--agent \"<command>\"]");
  if (!fs.existsSync(folder)) fail(2, "folderMissing", `No folder ${folder}.`);
  const { newProgram, writeFileAtomic } = await import("./program.js");
  const made = newProgram({ folder, name: name.trim() });
  fs.mkdirSync(made.program, { recursive: true });
  writeFileAtomic(path.join(made.program, "program.json"), `${JSON.stringify({ ...made.meta, agent }, null, 2)}\n`);
  const who = agent.split(/\s+/)[0];
  const started = goal ? deliverToRecord(made.program, undefined, goal, { via: "cli", from: "agent", who }) : undefined;
  return { id: requestID("cli"), ok: true, result: { program: made.program, name: name.trim(), folder, agent, started: Boolean(started?.delivered) } };
}
