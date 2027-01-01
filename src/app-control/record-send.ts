// `agents project send <task> --from user --program <dir> "<text>"` (threads rework, step 2, M3):
// writing is enough to wake a thread. The user's message lands in the record at once; then the CLI delivers it
// to the thread's running subagent in the agents' home (queued for its prompt), or starts one there
// in the background and delivers it as that subagent's first line. A start that fails is a `turn
// end failed` entry the page shows in place. Never through the app's controls, so it works while
// the app is closed. Without a task it is the coordinator's.
import fs from "node:fs";
import path from "node:path";
import { requestID } from "./app-socket.js";
import { deliveryLine, languageReminder, dropQueued, enqueueMessage, enqueueThreadEvent, enqueueThreadsNow, moveQueued, queueNames, threadTitle, waitsToBegin } from "./messages.js";
import { fail } from "./output.js";
import { agentExecutable, processTable } from "./processes.js";
import { coordinationPaneRecords, programLanguage, programMeta, programName, readJSON, recordAround, setProgramFolder } from "./program.js";
import { ensureSupervisor } from "./supervisor-control.js";
import { inOrder, takeLock } from "./file-lock.js";
import { askTMux, TMuxUnanswered } from "../tmux-server.js";
import { COORDINATOR_ADDRESS, followSettings, noteForLater, recordAddress, recordStartFailure, restSubagent, runningSubagent, startSubagent, whileStarting } from "./home.js";
import * as threadsModule from "./threads.js";
import { addEntries, appendEntry, COMPACTING_FILE, liveEntries, openCard, readRecord, readRuns, recordDir, recordState, shownCards, shownPosts, updateRun, type ForwardedMessage, type RecordEntry } from "./record.js";
import { answerUserQuestions } from "./questions.js";
import { askedInFull, picksOf } from "../asked.js";
import { runTMux } from "./panes.js";
import { givenPassword, requireUserAct } from "./user-act.js";
import { mayAnswer, saysNo, takesPassword, thisComputer, whereToAllow, type GivenBy } from "../approvals/rule.js";
import { allow, askOf, gone, passwordMissing, passwordRefused, takeBack, type Refusal } from "../approvals/give.js";
import { levelHash, prove } from "../approvals/proof.js";
import { waitingApprovals } from "../approvals/waiting.js";
import { ensureSharedCLI, sharedCLIPath, workerGuidePath, writeWorkerGuide } from "./briefs.js";
import { shellQuote } from "./launch.js";
import { protocolFile } from "./coordinator.js";
import { NO_AGENT, LooserLevel, approvalsOf, effectiveSettings, noEffortReason, threadOwnChoice, workersOwnChoice, writeNoteSettings, writeOtherProjects, writeRestCompaction, writeSettings, type EffectiveSettings, type SettingsTarget } from "./agent-settings.js";
import { acpViewHost, hostsSession, promptHosted, type ViewHost } from "./spawn-support.js";
import { followOffer, steerCodex, steerThroughInbox } from "./steer.js";
import { linesAreIn } from "./taken.js";
import { askRunner, refuseElsewhere, runnerOf, runnersLine, runnerState, type RunnerPin } from "./runner-threads.js";
import { workUnderWay } from "../record-work.js";
import { newMessageID, writeMessageRecord } from "./delivery.js";
import { resumeLaunch } from "./record-resume.js";
import { ensureStartMessage } from "./start-message.js";
import { attachFiles } from "./post.js";
import { spawnSync } from "node:child_process";
import { sameAgent } from "../agent-registry.js";
import { inheritedCommand, newSessionCommand } from "../agent-options.js";
import { parseSentFrom, sentFromText, type SentFrom } from "./sent-from.js";
import type { MessageEvent, MessageRequeue, PassedOn, TaskMeta } from "./types.js";

/** How many of the record's latest entries a fresh subagent is given. */
export const FRESH_ENTRIES = 20;

/** The command a record's subagents start with: the coordinator's, the workers' or the thread's own
 *  agent, with its model and effort (agent-settings.ts). */
export function recordAgent(program: string, task: string | undefined) {
  const { agent, command } = effectiveSettings(program, task || undefined);
  if (!agent) throw new Error(NO_AGENT);
  return command;
}

/** What a fresh subagent starts from: its brief, the record's recent entries and the memory. */
export function freshPrompt(program: string, task: string | undefined) {
  const dir = recordDir(program, task || undefined);
  // What Delete From Here cut is not told again (Peter, 2026-12-11: it must leave the context).
  const entries = liveEntries(readRecord(dir));
  // Permission asks and what the user picked on them are its agent's own tool asks, not something
  // said: in a project whose agents ask for each tool they would crowd out the user's words.
  const asks = new Set(entries.flatMap((entry) => (entry.kind === "card" && (entry.ask === "permission" || entry.terminal) ? [entry.card] : [])));
  const said = entries.flatMap((entry) => {
    if (entry.kind === "message") return [entry.from === "user" ? `- the user (${entry.at}): ${entry.text}` : `- ${entry.who || "an agent"}, not the user (${entry.at}): ${entry.text}`];
    if (entry.kind === "post") return [`- you posted (${entry.at}): ${entry.text}`];
    if (entry.kind === "report") return [`- you reported (${entry.at}): ${entry.text.split("\n")[0]}`];
    if (entry.kind === "card" && !asks.has(entry.card)) return [`- you asked the user (${entry.at}): ${[entry.background, entry.questions ? askedInFull(entry.questions) : entry.text, ...(entry.questions ?? []).map(({ choices }) => `(${choices.map(({ label }) => label).join(" / ")})`)].filter(Boolean).join(" ")}`];
    if (entry.kind === "answer" && !asks.has(entry.card)) return [entry.closed ? `- your question closed unanswered: ${entry.closed}` : `- the user answered: ${entry.text ?? entry.choice ?? ""}`];
    return [];
  });
  // The user's first message is the goal everything since builds on: it stays, however long ago.
  const first = said.findIndex((line) => line.startsWith("- the user ("));
  const recent = first >= 0 && first < said.length - FRESH_ENTRIES ? [said[first], ...said.slice(-FRESH_ENTRIES)] : said.slice(-FRESH_ENTRIES);
  const brief = task ? path.join(dir, "brief.md") : undefined;
  // How workers work here as this CLI says it: a project from before the threads rework keeps the
  // guide of its time, which told workers to report instead of posting what the user reads.
  if (task) writeWorkerGuide(program, shellQuote(sharedCLIPath()));
  const memory = path.join(program, "MEMORY.md");
  const context = path.join(program, "CONTEXT.md");
  // A project from before the threads rework kept its coordinator's conversation (the user's
  // messages and the coordinator's replies) in thread.jsonl, which no page shows: a coordinator
  // whose record has little of its own reads its end, so it knows what was going on.
  const earlier = path.join(program, "thread.jsonl");
  // The ACP host still writes its turns there in every project: only one whose thread.jsonl began
  // before its record did had a conversation there that the record does not have.
  const carriedOver = !task && startedBefore(earlier, entries[0]?.at) && entries.filter((entry) => entry.kind === "message" || entry.kind === "post").length < FRESH_ENTRIES;
  return [
    task
      ? `ROLE: worker. You work on thread "${task}" of the project in ${program}. Read ${workerGuidePath(program)} once: how workers work here. Run the CLI as ${sharedCLIPath()}.`
      : `ROLE: coordinator of the project in ${program}. Your protocol: ${protocolFile() || "the agents-coordinator skill's coordinator.md"}; read it first. Run the CLI as ${sharedCLIPath()}.`,
    brief && fs.existsSync(brief) ? `Your brief: ${brief}. Read it first.` : undefined,
    fs.existsSync(memory) ? `The project's memory: ${memory}. Its lines name files in memory/: open one when its line fits the work.` : undefined,
    task ? undefined : runnersLine(program),
    // A thread whose page has nothing of its own yet (one from before the threads rework, whose
    // worker only reported) first says where it stands, where the user reads it.
    task && !readRecord(dir).some((entry) => entry.kind === "post") ? `Its page shows the user nothing from this thread yet: before anything else, post where it stands in a few plain sentences (what is done, what is left, what it waits on), from your brief${fs.existsSync(path.join(dir, "report.md")) ? ` and ${path.join(dir, "report.md")}` : ""}.` : undefined,
    !task && fs.existsSync(context) ? `What every thread needs to know: ${context}.` : undefined,
    carriedOver ? `This project had a coordinator before the threads rework: its conversation with the user (their messages and its replies) is in ${earlier}, older than the entries below. Read its last 40 lines before you answer, and \`agents status --json\` for every thread, open and closed.` : undefined,
    recent.length ? `The thread so far (latest ${recent.length} entries):\n${recent.join("\n")}` : "Nothing has been said in the thread yet.",
    // The coordinator's threads, which its own record does not have: it starts knowing them.
    task ? undefined : threadsModule.threadsDigest(program),
    `Say what the user should read with \`${sharedCLIPath()} post "<text>"\` (short, their language); ${task ? `report to the coordinator with \`${sharedCLIPath()} report "<text>" [--done]\`` : "end a turn a wake began that tells them nothing with only \"·\" as its text"}. ${languageReminder(program)}`,
  ].filter(Boolean).join("\n\n");
}

/** Whether a JSONL file's first entry is older than `at` (or `at` is none and the file has one). */
function startedBefore(file: string, at: string | undefined) {
  let line;
  try {
    line = fs.readFileSync(file, "utf8").split("\n").find((text) => text.trim());
  } catch {
    return false;
  }
  if (!line) return false;
  let first;
  try { first = JSON.parse(line).at; } catch { /* an old line without a time */ }
  return !at || typeof first !== "string" || first < at;
}

/**
 * The user picked an option on a card (its button on the page): that card's answer and nothing
 * else. A card no longer open (answered elsewhere, or its question went with its turn) takes no
 * answer, and the pick never becomes a message: "Yes" on a permission is no word to the agent.
 */
export async function answerCard(program: string, task: string | undefined, card: string, choice: string, sentFrom?: SentFrom, by: GivenBy = "computer", cid?: string) {
  const dir = recordDir(program, task || undefined);
  // Asked for again because its reply was lost on the way: it was taken, not closed by another.
  const had = cid ? readRecord(dir).find((entry) => "cid" in entry && entry.cid === cid) : undefined;
  if (had) return { message: had.id, delivered: true, already: true };
  const open = openCard(liveEntries(readRecord(dir)));
  if (!open || open.card !== card || open.terminal || !(open.options?.includes(choice) || picksOf(open.questions, choice))) {
    fail(2, "cardClosed", "That question is no longer open.", { card });
  }
  return deliverToRecord(program, task, choice, { sentFrom, by, ...(cid ? { cid } : {}), ...(open.questions ? { pressed: true } : {}) });
}

/**
 * A fresh subagent's start (its brief, its record's end, the memory): queued before whatever already
 * waits for it, which a start moved over from the subagent before it (startSubagent). Queued after
 * those, the user's message went in alone, without the start that says what it is for.
 */
export function enqueueStart(program: string, uuid: string, task: string | undefined) {
  const waiting = queueNames(program, uuid, ".txt").map((name) => Number(name.split("-")[0])).filter((at) => Number.isFinite(at) && at > 0);
  enqueueMessage(program, uuid, freshPrompt(program, task), "Your start", undefined, { lines: true, event: { kind: "start", thread: task || undefined }, ...(waiting.length ? { at: Math.min(...waiting) - 1 } : {}) });
}

/** Whether subagentFor starts one when none runs, and why; the rest is what a test puts in place. */
interface SubagentWanted { start?: boolean; starter?: typeof startSubagent; resume?: typeof resumeLaunch; why?: string }

/**
 * The subagent of a record to give something (the coordinator: a thread's report, question,
 * failure; a thread: what waited for one that went): the agent address of the one that runs in the
 * home, as long as it runs the agent the settings name (followSettings), or, with `start`, of one it
 * starts for it (in its last session, else fresh from the record and the memory, as a message to it
 * would). Undefined when none runs and none starts. Throws TMuxUnanswered where tmux cannot say
 * whether one runs: what waits then goes on waiting.
 */
export function subagentFor(program: string, task: string | undefined, { start = false, starter = startSubagent, resume = resumeLaunch, why = undefined }: SubagentWanted = {}) {
  const running = runningSubagent(program, task);
  if (running && followSettings(program, task, running) !== "now") return running.uuid;
  if (runnerOf(program, task)) return undefined;
  // No agent chosen: what waits stays until the user chooses one and writes, never a failure a tick.
  if (!start || !effectiveSettings(program, task).agent) return undefined;
  try {
    return whileStarting(program, task, () => startedFor(program, task, starter, resume, why));
  } catch (error) {
    if (error instanceof TMuxUnanswered) throw error;
    recordStartFailure(program, task, undefined, error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

function startedFor(program: string, task: string | undefined, starter: typeof startSubagent, resume: typeof resumeLaunch, why: string | undefined): string | undefined {
  const meanwhile = runningSubagent(program, task);
  if (meanwhile) return meanwhile.uuid;
  const command = recordAgent(program, task);
  // Its agent's last start failed (its command not found): its page says so, and what waits
  // starts it no more, every tick without end (bd-198q). The user's words, or another agent
  // chosen, start it again.
  const last = readRuns(recordDir(program, task || undefined))[0];
  if (last?.startFailed && last.endedAt && sameAgent(last.agent, command.split(/\s+/)[0])) return undefined;
  // It goes on in its last session when it can, as a message to it would start it.
  const resumed = resume(program, task, command);
  const started = starter(program, task, { command: resumed?.command ?? command, agent: command.split(/\s+/)[0], start: resumed ? "continued" : "fresh", why: why ?? (task ? "a message waited for it" : "a thread had something for it") });
  const uuid = addressOf(started);
  if (uuid && !resumed) enqueueStart(program, uuid, task);
  if (uuid && resumed && !task) enqueueThreadsNow(program, uuid, threadsModule.threadsDigest(program));
  if (uuid && resumed && task) writeWorkerGuide(program, shellQuote(sharedCLIPath()));
  return uuid || undefined;
}

/** The project's coordinator to tell something: subagentFor its record. */
export function coordinatorFor(program: string, options: SubagentWanted = {}) {
  return subagentFor(program, undefined, options);
}

/** Steers the user's words into the turn of a running subagent: through its ACP host when that
 *  holds its session; else, for an agent that runs in its terminal (Codex under codex-session, a
 *  thread switched to its TUI), as `agents send --mode steer` does: Codex through its app-server,
 *  Claude Code and Pi through the pane's steer inbox (steer.ts). Before, ⌥⏎ to such an agent only
 *  queued the words for its turn's end (Peter, 2026-12-17: steering did not seem to work). The
 *  state ("steered", "acknowledged", "offered", "queued", "prompted"), or undefined when nothing
 *  took it. `requeue`: what goes into the agent's queue if an offer is withdrawn (its turn ended
 *  before it took it), so the words are never lost. */
export async function steerIntoTurn(program: string, pane: string, text: string, summary: string, task: string | undefined, requeue: MessageRequeue | undefined = undefined, sentFrom?: string) {
  const line = deliveryLine(program, [{ summary, text, event: { kind: "message", from: "user", thread: task || undefined, sentFrom } }]);
  const file = /· read (\S+\.md)<\/agents-event>/.exec(line)?.[1];
  let body = "";
  try { body = file ? fs.readFileSync(file, "utf8").trim() : ""; } catch { /* the line alone */ }
  const said = body ? `${line}\n\nThe file's text, so you need not open it:\n\n${body}` : line;
  if (hostsSession(pane)) {
    const result = promptHosted(pane, said, true);
    return result ? result.state : undefined;
  }
  const target = coordinationPaneRecords().find((record) => record.paneID === pane);
  if (!target) return undefined;
  const id = newMessageID();
  let outcome = await steerCodex(target, id, said);
  if (!outcome.ok && outcome.missing) outcome = await steerThroughInbox(program, target, id, said);
  if (!outcome.ok) return undefined;
  // The supervisor follows an offer the agent has not taken yet, and queues it if its turn ends first.
  if (outcome.inbox) {
    writeMessageRecord(program, { id, program, target: target.uuid, task: task || undefined, pane: target.paneID, createdAt: new Date().toISOString(), mode: "steer", line: said, ...(requeue ? { requeue } : {}) },
      outcome.state, outcome.detail, { harness: outcome.harness, inbox: outcome.inbox });
    if (outcome.state === "offered" || (outcome.state === "steered" && outcome.harness !== "claude")) followOffer(program, id);
  }
  return outcome.state;
}

/** A message of the user's as its line names it: their own words (a view of the subagent draws
 *  the line as their bubble, so never "Message from the user"). */
function userSummary(text: string) {
  return String(text || "").replace(/\s+/g, " ").trim() || "Message from the user";
}

/** What the agent is given of the files sent with a message: each as `@<path>` on a line of its
 *  own, as a queued message in the ACP view carries its attachments (views draw them as such). */
export function withAttached(text: string, files: string[]) {
  return files.length ? `${text}\n\n${files.map((file: string) => `@${file}`).join("\n")}` : text;
}

/** Who a message to a record is from and how it goes in; the rest is what a test puts in place. */
interface RecordDelivery {
  via?: string;
  from?: "user" | "agent" | "coordinator";
  who?: string;
  /** The page's own id for what it sent. */
  cid?: string;
  /** Where the user wrote it, as their app says. */
  sentFrom?: SentFrom;
  files?: string[];
  forwarded?: ForwardedMessage[];
  /** Into the turn under way, where its agent can take it. An answer to its question goes there anyway. */
  steer?: boolean;
  /** What whoever wrote it has access to: a permission is given from this computer alone. */
  by?: GivenBy;
  start?: typeof startSubagent;
  supervise?: (program: string) => unknown;
  steerTurn?: typeof steerIntoTurn;
  resume?: typeof resumeLaunch;
  /** Pressed on the question, not written in the field. */
  pressed?: boolean;
  /** From another thread or project (peers.ts): its line as it says it, under the message's own
   *  id, what its entry says of the exchange, and why it starts an agent. */
  peer?: { id: string; line: string; summary: string; event: MessageEvent; said?: PassedOn[]; entry: Pick<Extract<RecordEntry, { kind: "message" }>, "exchange" | "as" | "project">; why: string };
  /** The entry it is already, written on the computer that keeps the project (docs/runner.md): the
   *  record gets that one, and what the project's coordinator hears of it that computer has told. */
  entry?: Extract<RecordEntry, { kind: "message" | "answer" }>;
}

/** A yes that takes the computer's password and did not get it: an app asks for it and comes again with it. */
const refused = ({ code, message, asks }: Refusal): never => fail(2, code, message, asks && { asks });

/** Delivers the user's message to a record: to its running subagent, or a new one it starts.
 *  `files`: files sent with it (a pasted screenshot), copied into the record first. */
export async function deliverToRecord(program: string, task: string | undefined, text: string, { via = "app", from = "user", who, cid = undefined, sentFrom = undefined, files = [], forwarded = [], start = startSubagent, supervise = ensureSupervisor, steer = false, by = "computer", steerTurn = steerIntoTurn, resume = resumeLaunch, peer = undefined, entry = undefined, pressed = false }: RecordDelivery = {}) {
  const dir = recordDir(program, task || undefined);
  if (task && !fs.existsSync(dir)) fail(2, "unknownThread", `No thread '${task}' in ${program}.`);
  // The page asks again with the same id when it never heard how the first time went (the
  // connection broke): what the record has already is not sent twice.
  const had = cid ? readRecord(dir).find((entry) => "cid" in entry && entry.cid === cid) : undefined;
  if (had) return { message: had.id, delivered: true, already: true };
  // Refused before anything is recorded: the page keeps what was written, marked not sent, with why.
  if (!effectiveSettings(program, task || undefined).agent) fail(2, "noAgent", `${NO_AGENT}.`);
  ensureSharedCLI();
  // A new project's goal goes under its start message, also when no page has opened yet.
  if (!task) ensureStartMessage(program);
  // An open card waits on the user: this is its answer (the card leaves), else a message. A card
  // for what a subagent asks in its terminal is answered there (Open Terminal), never here.
  const open = from === "user" ? openCard(liveEntries(readRecord(dir))) : undefined;
  const card = open && !open.terminal ? open : undefined;
  // A permission its agent asked for: an option's name is the pick, which its host answers with.
  // Words sent into the turn (⌥⏎) answer no option and go to the agent: the user redirects it.
  // Words sent to wait for the turn's end (⏎) leave the card open: writing on while the agent
  // works never refuses what it asked (Peter's flow, 2026-12-04: its command was refused and the
  // card went from under him).
  // On a runner (`entry`) only an answer is one: a message that waited for it may read as an option.
  const picked = card?.ask === "permission" && !files.length && entry?.kind !== "message" && (card.options ?? []).includes(text);
  const pin = runnerOf(program, task);
  // To the computer a thread runs on, everyone who writes from here has the project alone.
  if (card && picked && !mayAnswer(card, text, pin ? "project" : by)) fail(2, "approveThere", whereToAllow(pin?.name ?? thisComputer(), Boolean(pin)));
  if (card && picked && !saysNo(card, text) && takesPassword(program)) {
    const waiting = waitingApprovals(program).find((each) => each.card.card === card.card);
    const { password, ask } = givenPassword();
    const refusal = !waiting || (password !== undefined && ask !== askOf(program, waiting)) ? gone() : allow(program, waiting, text, password, cid);
    if (refusal) refused(refusal);
    return { message: card.card, delivered: true, permission: true };
  }
  if (card?.ask === "permission" && (picked || steer)) {
    if (entry?.kind === "answer") addEntries(dir, [entry]);
    else appendEntry(dir, { kind: "answer", card: card.card, ...(picked ? { choice: text, ...(cid ? { cid } : {}) } : {}) });
    if (picked) return { message: card.card, delivered: true, permission: true };
  }
  // A resolved thread that is written to is open again (it reopens by itself).
  if (task && fs.existsSync(path.join(program, "tasks", task, "task.json")) && readJSON<TaskMeta>(path.join(program, "tasks", task, "task.json"), {})?.resolved) {
    threadsModule.markUnresolved(program, task, from === "user" ? "user" : from);
  }
  if (pin && task) return writeForRunner(program, task, pin, text, { via, from, who, cid, sentFrom, files, forwarded, steer, card: card && card.ask !== "permission" ? card.card : undefined, pressed, supervise });
  // The page's own id for what it sent (its bubble's), and whether it went into the turn under way:
  // the page draws the recorded entry where and as it drew the sent one.
  // ⌥⏎ to a subagent at work: into its turn first, and marked steered only when it went there. A
  // steer its agent took as its next prompt (it cannot steer, or its turn had just ended) opens the
  // next turn on the page like any message, so that turn has its opener and its Working row
  // (Peter, 2026-12-04: a turn with no opener showed no Working row until it posted).
  // Where tmux does not answer, whether it has one cannot be told: what was written is recorded and
  // waits for the supervisor, which gives it to the one that runs, or starts one, once tmux answers.
  // Taken for none, it once got a second agent beside the first.
  let unanswered = false;
  let running: ReturnType<typeof runningSubagent>;
  try { running = runningSubagent(program, task); } catch (error) {
    if (!(error instanceof TMuxUnanswered)) throw error;
    unanswered = true;
  }
  // The agent the settings name answers: one of another agent that runs hands over first, at once
  // when it is in no turn (its message then starts the one named), else once its turn ends, and
  // what is queued for it waits for that one (the supervisor holds it, then moves it over).
  if (running && followSettings(program, task, running) === "now") running = undefined;
  const question = card && card.ask !== "permission" ? card : undefined;
  // The user's own files, whatever their size: they are copied on disk, never read here.
  const attached = entry ? files : attachFiles(dir, files, { maxBytes: Infinity });
  const kept = attached.length ? { files: attached } : {};
  const said = withAttached(`From the user${question ? `, answering your question "${question.questions ? askedInFull(question.questions) : question.text}"` : ""}:\n${text}`, attached);
  const place = from === "user" ? sentFromText(sentFrom) : undefined;
  const written = from === "user" && sentFrom ? { sentFrom } : {};
  const requeue = { text: said, summary: userSummary(text), event: { kind: "message", from: "user", thread: task || undefined, sentFrom: place } };
  const inTurn = running && readRecord(dir).filter((entry) => entry.kind === "turn" && entry.run === running?.run).at(-1);
  const atWork = Boolean(inTurn && "phase" in inTurn && inTurn.phase === "start");
  // An answer to what its agent asked goes into the turn it works on, however it was sent (the
  // field, an option, the phone's notice): it waits for nothing (Peter, 2026-12-24: one waited three
  // minutes for the turn's end). Not past a permission the agent waits on.
  const intoTurn = from === "user" && (steer || (question !== undefined && atWork
    && !shownCards(liveEntries(readRecord(dir))).some((other) => other.open && other.ask === "permission")));
  // One that was to go in at once and still waits for its agent to stand there goes before it: a
  // steer went past the message the agent was started for, and was answered first (2026-12-23).
  const steersInto = intoTurn && running ? addressOf(running) : undefined;
  const behind = steersInto !== undefined && (waitsToBegin(program, steersInto, { byUser: true })
    || !await linesAreIn(program, steersInto) || waitsToBegin(program, steersInto, { byUser: true }));
  // Asked with its agent's own question tool, which still waits for it: its host gives it the answer
  // from the record (acp-host.ts), and the turn goes on.
  // A turn begun since it was asked is another: the one that waited is gone.
  const held = Boolean(question?.native && atWork && inTurn && running?.run === question.run && inTurn.at <= question.at);
  const steered = !held && intoTurn && running && !behind ? await steerTurn(program, running.pane, said, userSummary(text), task, requeue, place) : undefined;
  // In the turn under way: taken, or offered to the agent's next step (queued if the turn ends first).
  const mark = { ...(cid ? { cid } : {}), ...(pressed ? { pressed: true as const } : {}), ...(["steered", "acknowledged", "offered"].includes(steered as string) ? { steer: true } : {}) };
  const answered = question ? answerUserQuestions(program, { task: task as string }, Date.now(), text, { recorded: Boolean(entry), ...mark, ...kept, ...written }) : [];
  if (entry) addEntries(dir, [entry]);
  else if (question && answered.length === 0) appendEntry(dir, { kind: "answer", card: question.card, text, ...mark, ...kept, ...written });
  // A coordinator's message that forwards the user's words keeps them apart, to show as theirs;
  // its text is the whole of what the agent got.
  const message = question ? { id: question.card } : entry ?? appendEntry(dir, { kind: "message", from, text, via, ...written, ...(who ? { who } : {}), ...mark, ...kept, ...(forwarded.length ? { forwarded } : {}), ...(peer ? { ...peer.entry, delivery: peer.id } : {}) });
  // The coordinator hears of what the user tells a thread (it may change what another thread
  // builds on); it is told so that it knows, and starts for it only with its next real wake.
  const tellCoordinator = (pane: string) => {
    if (from === "user" && task && !entry) enqueueThreadEvent(program, runTMux(["show-options", "-p", "-v", "-t", pane, "@agents_parent"]) || COORDINATOR_ADDRESS, task, "user", text, undefined, place);
  };
  if (held && running) {
    tellCoordinator(running.pane);
    return { message: message.id, delivered: true, run: running.run, started: false };
  }
  // ⌥⏎ on a page: into the turn the running subagent works on, where its host can steer it (the
  // host queues it for the agent's next prompt where it cannot). Else, and when that fails, queued.
  if (steered && running) {
    tellCoordinator(running.pane);
    supervise(program);
    return { message: message.id, delivered: true, run: running.run, started: false, steered };
  }
  // Queued before an agent is started for it, so that it is given also when this command is killed
  // meanwhile: the supervisor then starts one. Under its record entry's id: its envelope names it
  // (id="m-…"), which is what a coordinator passes on with agents send --forward, and Delete From
  // Here finds it.
  const line = peer ? { text: peer.line, summary: peer.summary, id: peer.id, from: peer.event.from }
    : from === "user" ? { text: said, summary: userSummary(text), id: question ? undefined : message.id, from: "user" }
    // The coordinator's message to a thread that has no subagent running (it rested, it was
    // resolved): the thread starts on it, as on the user's (Peter, 2026-12-04: a reopened thread
    // never started, and the coordinator's message to it was refused).
    : from === "coordinator" ? { text: `From your coordinator:\n${text}`, summary: "Message from the coordinator", id: message.id, from: "coordinator" }
    // Not the user's words: an agent made the project and gave it this goal (agents project new).
    : { text: `From ${who || "an agent"}, who made this project for the user (not the user's own words):\n${text}`, summary: "Goal from an agent", id: undefined, from: "agent" };
  // It goes in at once, but for one the user or the coordinator lets wait for the end of a turn.
  const atOnce = behind || !atWork;
  const waitsAt = (running && addressOf({ pane: running.pane })) || recordAddress(task);
  const queued = enqueueMessage(program, waitsAt, line.text, line.summary, line.id, { lines: true, event: peer?.event ?? { kind: "message", from: line.from, thread: task || undefined, sentFrom: place }, atOnce, ...(peer?.said ? { said: peer.said } : {}) });
  let started: ReturnType<typeof startSubagent> | undefined;
  let resumed: ReturnType<typeof resumeLaunch>;
  const notStarted = (run: string | undefined, why: string) => {
    recordStartFailure(program, task, run, why);
    // Said on the page as not begun on: it is the user's to send again.
    for (const address of [waitsAt, recordAddress(task)]) dropQueued(program, address, queued);
  };
  const waitsForTMux = () => ({ message: message.id, delivered: true, started: false, waits: "This computer is too busy to answer now; its agent gets this once it does." });
  if (!running) {
    supervise(program);
    if (unanswered) return waitsForTMux();
    try {
      running = whileStarting(program, task, () => {
        const meanwhile = runningSubagent(program, task);
        if (meanwhile) return meanwhile;
        const command = recordAgent(program, task);
        // It goes on in its last session when it can (record-resume.ts); else a fresh one, seeded.
        resumed = resume(program, task, command);
        started = start(program, task, { command: resumed?.command ?? command, agent: command.split(/\s+/)[0], start: resumed ? "continued" : "fresh", why: peer ? peer.why : from === "user" ? "the user wrote" : from === "coordinator" ? "its coordinator wrote" : `${who || "an agent"} made the project` });
        return started;
      });
    } catch (error) {
      if (error instanceof TMuxUnanswered) return waitsForTMux();
      notStarted(undefined, error instanceof Error ? error.message : String(error));
      return { message: message.id, delivered: false, failed: true };
    }
  }
  // One that ran may have gone since: asked anew.
  const uuid = addressOf(started ?? { pane: running.pane });
  if (!uuid) {
    if (started) {
      notStarted(running.run, "its window has no agent to deliver to");
      return { message: message.id, delivered: false, failed: true };
    }
    // The one that ran went this very moment (another took over, it was closed): what waits is
    // for the next, which the supervisor starts where nobody else does.
    supervise(program);
    return { message: message.id, delivered: true, started: false };
  }
  // Another command may have started it before this one's line was there to go with it.
  moveQueued(program, recordAddress(task), uuid);
  // A resumed session knows its thread: only a fresh one is told where it stands. A worker's guide
  // is written again either way (how workers work here may have changed since).
  if (started && resumed && task) writeWorkerGuide(program, shellQuote(sharedCLIPath()));
  if (started && !resumed) enqueueStart(program, uuid, task);
  // A coordinator going on in its last session knows its threads as they were when it rested.
  if (started && resumed && !task) enqueueThreadsNow(program, uuid, threadsModule.threadsDigest(program));
  tellCoordinator(running.pane);
  supervise(program);
  return { message: message.id, delivered: true, run: running.run, started: Boolean(started), ...(resumed ? { resumed: resumed.session } : {}) };
}

/** The agent address of a subagent. */
function addressOf({ uuid, pane }: { uuid?: string; pane: string }) {
  return uuid ?? (runTMux(["show-options", "-p", "-v", "-t", pane, "@agents_uuid"]) || undefined);
}

/** A message to a thread that runs on another computer (runner-threads.ts): it is in the record, in
 *  its place among all that is said there, and the hub gives it to that computer from there, now or
 *  when it is back. */
function writeForRunner(program: string, task: string, pin: RunnerPin, text: string, { via, from = "user", who, cid, sentFrom, files = [], forwarded = [], steer, card, pressed, supervise }: RecordDelivery & { card?: string }) {
  const dir = recordDir(program, task);
  const attached = attachFiles(dir, files, { maxBytes: Infinity });
  const connected = Boolean(runnerState(program, task)?.connected);
  const works = connected && workUnderWay(readRecord(dir), readRuns(dir)).working;
  const mark = { ...(cid ? { cid } : {}), ...(steer && works ? { steer: true } : {}), ...(attached.length ? { files: attached } : {}), ...(from === "user" && sentFrom ? { sentFrom } : {}) };
  const written = card
    ? appendEntry(dir, { kind: "answer", card, text, ...(pressed ? { pressed: true as const } : {}), ...mark })
    : appendEntry(dir, { kind: "message", from, text, via, ...(who ? { who } : {}), ...mark, ...(forwarded.length ? { forwarded } : {}) });
  if (from === "user") {
    enqueueThreadEvent(program, COORDINATOR_ADDRESS, task, "user", text, undefined, sentFromText(sentFrom));
    supervise?.(program);
  }
  return { message: card ?? written.id, delivered: true, started: false, runsOn: pin.name, ...(connected ? {} : { waits: `${pin.name} is not connected now; it gets this when it is.` }) };
}

/**
 * `agents subagent-window --program <dir> [--task <task>] --run <id> --wake` (a row in Agents, the
 * agent's name over its transcript): the agent itself, writable, as a pane the app links beside
 * the user (Peter, 2026-12-04: the row opened a read-only transcript). A run that runs is where it
 * runs; one that ended goes on in its session when no other agent runs the thread now; else the
 * one that runs the thread now.
 */
export function openAgent(program: string, task: string | undefined, runID: string, { start = startSubagent, resume = resumeLaunch } = {}) {
  refuseElsewhere(program, task, "its agent is opened there.");
  const listing = askTMux(["list-windows", "-a", "-F", "#{window_id}\t#{pane_id}\t#{@agents_run}\t#{pane_dead}"]) || "";
  const live = (id: string) => listing.split("\n").map((line) => line.split("\t")).find(([, , run, dead]) => run === id && dead !== "1");
  const found = live(runID);
  if (found) return { run: runID, window: found[0], pane: found[1] };
  const dir = recordDir(program, task || undefined);
  const running = runningSubagent(program, task);
  if (running) return { run: running.run, window: running.window, pane: running.pane, instead: true };
  const ended = readRuns(dir).find((run) => run.id === runID);
  if (!ended) fail(2, "unknownRun", `No agent '${runID}' in this thread.`);
  const command = recordAgent(program, task);
  const resumed = ended.session ? resume(program, task, command, { session: ended.session }) : undefined;
  if (!resumed) fail(2, "notResumable", "This agent's session cannot be opened again. Write in the thread to start one.", { run: runID });
  const started = whileStarting(program, task, () => runningSubagent(program, task) ? undefined : start(program, task, { command: resumed.command, agent: command.split(/\s+/)[0], start: "continued", why: "you opened it" }));
  // Someone wrote to it meanwhile: the agent that began for that is the one to show.
  if (!started) return openAgent(program, task, runID, { start, resume });
  if (task) writeWorkerGuide(program, shellQuote(sharedCLIPath()));
  else {
    const uuid = addressOf(started);
    if (uuid) enqueueThreadsNow(program, uuid, threadsModule.threadsDigest(program));
  }
  ensureSupervisor(program);
  return { run: started.run, window: started.window, pane: started.pane, resumed: resumed.session };
}

export async function runOpenAgent(args: string[]) {
  const words = [...args];
  const flag = (name: string) => { const at = words.indexOf(`--${name}`); return at < 0 ? undefined : words[at + 1]; };
  const program = flag("program");
  const run = flag("run");
  if (!program || !run) fail(64, "usage", "agents subagent-window --program <dir> [--task <task>] --run <id> --wake");
  await requireUserAct();
  return { id: `cli-${Date.now()}`, ok: true, result: openAgent(path.resolve(program), flag("task"), run) };
}

/** One send of the page's id at a time: asked for again while the first still waits for its agent to
 *  take it, the second hears how that went (`already`), and steers nothing in twice. */
export async function oneAtATime<T>(program: string, cid: string, send: () => Promise<T>, waitMs = 60_000): Promise<T> {
  const lock = path.join(program, ".run", "sends", `${cid.replace(/[^\w-]/g, "_").slice(0, 100)}.lock`);
  const deadline = Date.now() + waitMs;
  let release = takeLock(lock, waitMs);
  while (!release && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    release = takeLock(lock, waitMs);
  }
  try { return await send(); } finally { release?.(); }
}

export async function runRecordSend(args: string[]) {
  const words = [...args];
  const flag = (name: string) => { const at = words.indexOf(`--${name}`); if (at < 0) return undefined; const value = words[at + 1]; words.splice(at, 2); return value; };
  const program = flag("program");
  const from = flag("from");
  const card = flag("card");
  // The page's id for this send (its bubble's), kept on the entry it records.
  const cid = flag("cid");
  // Where the user wrote it, as the app says (JSON, sent-from.ts).
  const sentFrom = parseSentFrom(flag("sent-from"));
  // Files sent with the message (a pasted screenshot the app saved): --attach <file>, repeated.
  const files: string[] = [];
  for (let file = flag("attach"); file !== undefined; file = flag("attach")) files.push(file);
  const json = words.includes("--json") ? (words.splice(words.indexOf("--json"), 1), true) : false;
  // ⌥⏎: into the running turn where the subagent's host can steer it.
  const steer = words.includes("--steer");
  if (steer) words.splice(words.indexOf("--steer"), 1);
  // The page's context warning: compact the running subagent's session, or start it afresh.
  const compact = words.includes("--compact");
  if (compact) words.splice(words.indexOf("--compact"), 1);
  const fresh = words.includes("--fresh");
  if (fresh) words.splice(words.indexOf("--fresh"), 1);
  if (from !== "user") fail(64, "usage", "agents project send takes --from user: the user's message, from the app.");
  // Only the app sends as the user (AGENTS_USER_ACT, checked over its socket).
  const by = await requireUserAct();
  if (!program) fail(64, "usage", "agents send needs --program <dir>.");
  const [task, ...rest] = words;
  const pin = runnerOf(path.resolve(program), task);
  if (pin && (compact || fresh)) return { id: requestID("cli"), ok: true, result: await askRunner(path.resolve(program), task, pin, { action: compact ? "compact" : "fresh" }) };
  if (compact || fresh) {
    const result = (compact ? compactSubagent : startAfresh)(path.resolve(program), task === "coordinator" ? undefined : task);
    return { id: requestID("cli"), ok: true, result };
  }
  const text = rest.join(" ").trim();
  if (!text && !files.length) fail(64, "usage", "agents project send <task|coordinator> --from user --program <dir> \"<text>\" [--attach <file>]...");
  const send = () => card
    ? answerCard(path.resolve(program), task === "coordinator" ? undefined : task, card, text, sentFrom, by, cid)
    // One after the other: each may wait for the agent to stand there before it is steered in.
    : inOrder(path.join(path.resolve(program), ".run", "sends", task), () =>
        deliverToRecord(path.resolve(program), task === "coordinator" ? undefined : task, text, { steer, files, sentFrom, by, ...(cid ? { cid } : {}) }));
  const result = cid ? await oneAtATime(path.resolve(program), cid, send) : await send();
  void json;
  return { id: requestID("cli"), ok: true, result };
}

/** The page's Compact: the running subagent compacts its session (its host turns "/compact" into
 *  what its agent does for it, acp-compaction.ts). Nothing is said on the page: its turn shows. */
export function compactSubagent(program: string, task: string | undefined) {
  const running = runningSubagent(program, task);
  if (!running) fail(2, "notRunning", "No subagent runs for it now: its next run starts with what it knew.");
  const mark = path.join(recordDir(program, task || undefined), COMPACTING_FILE);
  fs.writeFileSync(mark, `${JSON.stringify({ run: running.run, at: new Date().toISOString() })}\n`);
  if (!promptHosted(running.pane, "/compact", false)) {
    fs.rmSync(mark, { force: true });
    fail(3, "notTaken", "Its agent did not take the request to compact.");
  }
  return { compacting: running.run };
}

const AFRESH = "you started it afresh";

/** The page's Start fresh: the running subagent rests, and its next run is a new session, told
 *  where the thread stands (its brief, its record's end, the memory), as a fresh run is. It starts
 *  at once only when its work was cut off (a turn under way, one that failed or was interrupted, a
 *  line waiting for it); otherwise at the next message, which goes in with that start (2026-12-22: a fresh start of a done thread
 *  ran its 46 tests again to say there was nothing to do, and the coordinator's took a whole start
 *  turn, 30-40k written to the cache each, for nothing). */
export function startAfresh(program: string, task: string | undefined, { start = startSubagent, supervise = ensureSupervisor, now = Date.now(), cutOff = workCutOff } = {}) {
  const dir = recordDir(program, task || undefined);
  if (!cutOff(program, task)) {
    restSubagent(program, task, "the user started it afresh");
    const last = readRuns(dir).find((run) => run.session);
    if (last) updateRun(dir, last.id, { freshNext: true });
    return { freshNext: true };
  }
  return startAfreshNow(program, task, { start, supervise, now });
}

/** Whether work is left that nothing else takes up: its subagent is in a turn, its last turn failed
 *  or was interrupted (whether it still runs or not: Start fresh is how the user gets it going
 *  again), or a line waits for it. A compaction is no work. */
export function workCutOff(program: string, task: string | undefined): boolean {
  const dir = recordDir(program, task || undefined);
  const entries = readRecord(dir);
  if (recordState(entries, readRuns(dir)) === "resolved") return false;
  const lastTurn = entries.filter((entry): entry is Extract<RecordEntry, { kind: "turn" }> => entry.kind === "turn" && entry.outcome !== "compacted" && entry.outcome !== "compact-failed").at(-1);
  if (lastTurn?.outcome === "failed" || lastTurn?.outcome === "interrupted") return true;
  const running = runningSubagent(program, task);
  if (!running) return false;
  const now = entries.filter((entry): entry is Extract<RecordEntry, { kind: "turn" }> => entry.kind === "turn" && entry.run === running.run).at(-1);
  if (now?.phase === "start") return true;
  return queueNames(program, running.uuid, ".txt").length > 0;
}

function startAfreshNow(program: string, task: string | undefined, { start, supervise, now }: { start: typeof startSubagent; supervise: typeof ensureSupervisor; now: number }) {
  // Pressed twice, at once or from two pages: one start in 30 seconds (the mark is taken with
  // O_EXCL, so two at the same moment cannot both have it).
  const dir = recordDir(program, task || undefined);
  const mark = path.join(dir, ".afresh");
  let taken = false;
  try { fs.writeFileSync(mark, String(now), { flag: "wx" }); taken = true; } catch {
    const at = Number(fs.readFileSync(mark, "utf8")) || 0;
    if (now - at >= 30_000) { fs.writeFileSync(mark, String(now)); taken = true; }
  }
  if (!taken) {
    const just = readRuns(dir).find((run) => !run.endedAt && run.why === AFRESH);
    return { ...(just ? { started: just.id } : {}), already: true };
  }
  const command = recordAgent(program, task);
  let started: ReturnType<typeof startSubagent>;
  try {
    started = whileStarting(program, task, () => {
      restSubagent(program, task, "the user started it afresh");
      return start(program, task, { command, agent: command.split(/\s+/)[0], start: "fresh", why: AFRESH });
    });
  } catch (error) {
    // None was started: pressed again, it is tried again.
    fs.rmSync(mark, { force: true });
    throw error;
  }
  const uuid = addressOf(started);
  if (uuid) enqueueStart(program, uuid, task);
  supervise(program);
  return { started: started.run };
}

export { programLanguage, shownPosts };

/** `agents resolve <task> --program <dir> [--reopen]` (threads rework, D3): the user resolves a
 *  thread (its subagent rests at once) or reopens it. From the app only (AGENTS_USER_ACT). */
export async function runRecordResolve(args: string[]) {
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
    try { restSubagent(dir, task, "its thread was resolved"); } catch (error) {
      // The supervisor rests a resolved thread's agent by itself, once tmux answers.
      if (!(error instanceof TMuxUnanswered)) throw error;
      ensureSupervisor(dir);
    }
    await (await import("./serve.js")).releaseThreadServers(dir, task, "user");
  }
  return { id: requestID("cli"), ok: true, result: { task, resolved: !reopen } };
}

/** The agent this command runs under (one started by hand in a shell has no launch option on its pane). */
function callingAgent(): string | undefined {
  const { byPid } = processTable();
  for (let entry = byPid.get(process.ppid), steps = 0; entry && steps < 64; entry = byPid.get(entry.ppid), steps += 1) {
    const agent = agentExecutable(entry);
    if (agent) return agent;
  }
  return undefined;
}

/**
 * `agents project new --name <name> [--folder <dir>] [--goal "<goal>"] [--agent "<command>"]`
 * (threads rework): any agent can make a project for the user. It gets a program of its own and,
 * with a goal, its coordinator starts in the project's agents' home with it, marked as the agent's
 * words, never the user's. The user opens it from the picker; nothing on screen changes.
 */
export async function runProjectNew(args: string[]) {
  const words = [...args];
  const flag = (name: string) => { const at = words.indexOf(`--${name}`); if (at < 0) return undefined; const value = words[at + 1]; words.splice(at, 2); return value; };
  const name = flag("name");
  const folder = path.resolve(flag("folder") || process.cwd());
  const goal = flag("goal")?.trim();
  const own = process.env.TMUX_PANE ? runTMux(["show-options", "-p", "-q", "-v", "-t", process.env.TMUX_PANE, "@agents_command_launch"]) : undefined;
  const named = flag("agent")?.trim();
  const agent = named ? newSessionCommand(named) : (own && inheritedCommand(own)) || callingAgent() || "";
  if (!name?.trim()) fail(64, "usage", "agents project new --name <name> [--folder <dir>] [--goal \"<goal>\"] [--agent \"<command>\"]");
  if (!agent) fail(64, "noAgent", "Say which agent the project's coordinator runs: --agent \"<command>\" (claude, codex, ...). If the user named none, ask them.");
  if (!fs.existsSync(folder)) fail(2, "folderMissing", `No folder ${folder}.`);
  const { newProgram, writeFileAtomic } = await import("./program.js");
  const made = newProgram({ folder, name: name.trim() });
  fs.mkdirSync(made.program, { recursive: true });
  writeFileAtomic(path.join(made.program, "program.json"), `${JSON.stringify({ ...made.meta, agent, startMessage: goal ? "goal" : "ask" }, null, 2)}\n`);
  const who = agent.split(/\s+/)[0];
  const started = goal ? await deliverToRecord(made.program, undefined, goal, { via: "cli", from: "agent", who }) : undefined;
  return { id: requestID("cli"), ok: true, result: { program: made.program, name: name.trim(), folder, agent, started: Boolean(started?.delivered) } };
}

/** A model or effort for a subagent that runs now, through its ACP host: from its next turn, where
 *  its agent lets the session change it. Answers what the host said, or why it could not. */
export function setRunningSetting(pane: string, settings: Record<string, unknown>, { host = undefined }: { host?: ViewHost } = {}) {
  const view = host ?? acpViewHost(String(pane));
  if (!view) return { applied: false, why: "no host" };
  const result = spawnSync("curl", ["-s", "-m", "20", "-K", "-", "-X", "POST", "-H", "Content-Type: application/json",
    "--data-binary", JSON.stringify(settings), `${view.url}/api/settings`], {
    input: `header = "Authorization: Bearer ${view.token}"\n`,
    encoding: "utf8",
    timeout: 25000,
  });
  try {
    const answer = JSON.parse(result.stdout || "{}");
    return { applied: answer.applied === true, ...(answer.why ? { why: answer.why } : {}) };
  } catch {
    return { applied: false, why: "the host did not answer" };
  }
}

function threadTasks(program: string) {
  try {
    return fs.readdirSync(path.join(program, "tasks")).filter((task) => fs.existsSync(path.join(program, "tasks", task, "task.json")));
  } catch {
    return [];
  }
}

/**
 * `agents project set --program <dir> [--thread <task> | --workers] [--agent "<command>" | --follow]
 * [--model <id>|default] [--effort <level>|default] [--approvals <level>|default]` (Project Agent
 * Settings), or `--rest-compact on|off|follow` alone (Compact when resting, agent-settings.ts), `--forget <id>` alone (something always allowed is asked about again, docs/approvals.md), or
 * `--notes screen|hold|always`, `--screener-agent`, `--screener-model` alone (how the coordinator
 * takes its threads' notes, note-screening.ts), or `--folder <dir>` alone (where the project works;
 * an agent may give it, when the user asks for it, as a project's name): the user's choice of the agent, model, effort and approval level the coordinator, the
 * workers or one thread runs. Saved at once; a new agent takes over at once: a subagent of the old
 * one that runs hands over now, or once the turn it is in ends (followSettings), and the user's next
 * message goes to the new one. A model or effort is also set on a subagent running the same agent
 * now, from its next turn. From the app only.
 */
export async function runProjectSet(args: string[]) {
  const words = [...args];
  const flag = (name: string) => { const at = words.indexOf(`--${name}`); if (at < 0) return undefined; const value = words[at + 1]; words.splice(at, 2); return value; };
  const program = flag("program");
  const thread = flag("thread");
  const agent = flag("agent");
  const model = flag("model");
  const effort = flag("effort");
  const approvals = flag("approvals");
  const restCompact = flag("rest-compact");
  const notes = flag("notes");
  const screenerAgent = flag("screener-agent");
  const screenerModel = flag("screener-model");
  const others = flag("other-projects");
  const forgotten = flag("forget");
  const folder = flag("folder");
  const workers = words.includes("--workers");
  const follow = words.includes("--follow");
  const usage = "agents project set --program <dir> [--thread <task> | --workers] [--agent \"<command>\" | --follow] [--model <id>|default] [--effort <level>|default] [--approvals <level>|default] | [--rest-compact on|off|follow] | [--notes screen|hold|always] [--screener-agent claude|kiro|default] [--screener-model <id>|default] | [--other-projects allowed|off] | [--forget <id>] | [--folder <dir>]";
  if (folder !== undefined) {
    // Its agents' sessions go on: an agent finds its own by its id, in whichever folder it starts.
    if (!program || !folder || words.some((word) => word !== "--json")) fail(64, "usage", usage);
    if ([thread, agent, model, effort, approvals, restCompact, notes, screenerAgent, screenerModel, others, forgotten].some((each) => each !== undefined)) fail(64, "usage", usage);
    const dir = path.resolve(program);
    if (!fs.existsSync(path.join(dir, "program.json"))) fail(2, "unknownProject", `No project in ${dir}.`);
    const to = path.resolve(folder);
    if (!fs.statSync(to, { throwIfNoEntry: false })?.isDirectory()) fail(2, "folderMissing", `No folder ${to}.`);
    const record = recordAround(to);
    if (record) fail(2, "folderInRecord", `${to} lies in the record of the project ${programName(record)}, which holds its notes and threads. Name the folder its work is in.`);
    // An agent that runs stays where it started, until it rests or ends.
    const running = [undefined, ...threadTasks(dir)].filter((task) => runningSubagent(dir, task)).map((task) => task ?? "coordinator");
    const was = programMeta(dir)?.folder;
    if (was !== to) setProgramFolder(dir, to);
    return { id: requestID("cli"), ok: true, result: { program: dir, folder: to, was: was ?? null, running } };
  }
  if (notes !== undefined || screenerAgent !== undefined || screenerModel !== undefined) {
    // How the coordinator takes its threads' notes (note-screening.ts): the project's own, given alone.
    if (!program || thread || workers || restCompact !== undefined || agent || model !== undefined || effort !== undefined || approvals !== undefined || follow) fail(64, "usage", usage);
    await requireUserAct();
    const dir = path.resolve(program);
    if (!fs.existsSync(path.join(dir, "program.json"))) fail(2, "unknownProject", `No project in ${dir}.`);
    let settled;
    try {
      settled = writeNoteSettings(dir, { ...(notes !== undefined ? { mode: notes } : {}), ...(screenerAgent !== undefined ? { agent: screenerAgent } : {}), ...(screenerModel !== undefined ? { model: screenerModel } : {}) });
    } catch (error) {
      fail(2, "settingsRefused", error instanceof Error ? error.message : String(error));
    }
    return { id: requestID("cli"), ok: true, result: { program: dir, target: "coordinator", notes: settled } };
  }
  if (forgotten !== undefined) {
    // Something the project's agents may always do is asked about again (approvals/always.ts): given alone.
    if (!program || !/^[0-9a-f]{64}$/.test(forgotten) || workers || follow || [thread, agent, model, effort, approvals, restCompact, others].some((each) => each !== undefined)) fail(64, "usage", usage);
    if (await requireUserAct() !== "computer") fail(2, "approveThere", whereToAllow(thisComputer()));
    const dir = path.resolve(program);
    if (!fs.existsSync(path.join(dir, "program.json"))) fail(2, "unknownProject", `No project in ${dir}.`);
    const refusal = takeBack(dir, forgotten, givenPassword());
    if (refusal) refused(refusal);
    return { id: requestID("cli"), ok: true, result: { program: dir, forgot: forgotten } };
  }
  if (others !== undefined) {
    // Whether other projects' agents reach this one, and its agents them (peers.ts): given alone.
    if (!program || !["allowed", "off"].includes(others) || thread || workers || restCompact !== undefined || agent || model !== undefined || effort !== undefined || approvals !== undefined || follow) fail(64, "usage", usage);
    await requireUserAct();
    const dir = path.resolve(program);
    if (!fs.existsSync(path.join(dir, "program.json"))) fail(2, "unknownProject", `No project in ${dir}.`);
    return { id: requestID("cli"), ok: true, result: { program: dir, target: "coordinator", otherProjects: writeOtherProjects(dir, others) } };
  }
  if (restCompact !== undefined) {
    // Compact when resting: a setting of its own, given alone.
    if (!program || (thread && workers) || !["on", "off", "follow"].includes(restCompact) || (restCompact === "follow" && !thread) || agent || model !== undefined || effort !== undefined || approvals !== undefined || follow) fail(64, "usage", usage);
    await requireUserAct();
    const dir = path.resolve(program);
    if (!fs.existsSync(path.join(dir, "program.json"))) fail(2, "unknownProject", `No project in ${dir}.`);
    const target: SettingsTarget = thread ? { kind: "thread", task: thread } : workers ? { kind: "workers" } : { kind: "coordinator" };
    let rest;
    try {
      rest = writeRestCompaction(dir, target, restCompact === "follow" ? undefined : restCompact === "on");
    } catch (error) {
      fail(2, "settingsRefused", error instanceof Error ? error.message : String(error));
    }
    return { id: requestID("cli"), ok: true, result: { program: dir, target: thread ?? (workers ? "workers" : "coordinator"), restCompact: rest } };
  }
  if (!program || (thread && workers) || (follow && !thread && !workers) || (!agent && model === undefined && effort === undefined && approvals === undefined && !follow)) {
    fail(64, "usage", usage);
  }
  const by = await requireUserAct();
  const dir = path.resolve(program);
  if (!fs.existsSync(path.join(dir, "program.json"))) fail(2, "unknownProject", `No project in ${dir}.`);
  const target: SettingsTarget = thread ? { kind: "thread", task: thread } : workers ? { kind: "workers" } : { kind: "coordinator" };
  // What each record runs before and after: a record whose agent stays gets the model and effort now.
  const affected = thread ? [thread] : workers ? threadTasks(dir).filter((task) => !threadOwnChoice(dir, task)) : [undefined, ...threadTasks(dir).filter((task) => !threadOwnChoice(dir, task) && !workersOwnChoice(dir))];
  const before = new Map(affected.map((task) => [task ?? "coordinator", effectiveSettings(dir, task)]));
  // An effort the agent would run without is not written as if it applied.
  if (effort !== undefined && effort !== "default") {
    const current = effectiveSettings(dir, thread);
    const why = noEffortReason(agent ?? current.agent, model ?? current.model, "Its agent");
    if (why) fail(2, "settingsRefused", why);
  }
  let choice;
  const change = { ...(agent !== undefined ? { agent } : {}), ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}), ...(approvals !== undefined ? { approvals } : {}), follow };
  try {
    try {
      choice = writeSettings(dir, target, { ...change, noLooser: by === "project" || takesPassword(dir) });
    } catch (error) {
      if (!(error instanceof LooserLevel) || by === "project") throw error;
      // A looser level is a yes to all that comes: where a yes takes the password, so does this.
      const title = thread ? threadTitle(dir, thread) ?? thread : workers ? "Threads" : "Coordinator";
      const ask = levelHash(dir, error.level);
      const { password, ask: shownAsk } = givenPassword();
      const refusal = password !== undefined && shownAsk !== ask ? gone()
        : passwordMissing(password, { ask, title, question: "May it do more without asking?", detail: `Approvals: ${error.levelName}` }) ?? (prove(ask, { password }) ? undefined : passwordRefused());
      if (refusal) refused(refusal);
      choice = writeSettings(dir, target, change);
    }
  } catch (error) {
    fail(2, "settingsRefused", error instanceof Error ? error.message : String(error));
  }
  const live = [];
  const switched = [];
  for (const task of affected) {
    const was = before.get(task ?? "coordinator");
    const now = effectiveSettings(dir, task);
    // A new agent takes over now: the one running hands over, at once or once its turn ends.
    if (was && was.agent !== now.agent) {
      let handed: ReturnType<typeof followSettings>;
      try { handed = followSettings(dir, task); } catch (error) { handed = noteForLater(dir, task, error, { switchAfterTurn: true }) ? "afterTurn" : undefined; }
      if (handed) switched.push({ record: task ?? "coordinator", when: handed });
      continue;
    }
    if (!was) continue;
    const change: { model?: string; effort?: string; approvals?: string } = {};
    if (was.model !== now.model && now.model) change.model = now.model;
    if (was.effort !== now.effort && now.effort) change.effort = now.effort;
    const level = (settings: EffectiveSettings) => settings.approvals ?? approvalsOf(settings.agent);
    if (level(was) !== level(now) && level(now)) change.approvals = level(now);
    if (Object.keys(change).length === 0) continue;
    let running: ReturnType<typeof runningSubagent>;
    try { running = runningSubagent(dir, task); } catch (error) {
      if (!(error instanceof TMuxUnanswered)) throw error;
      live.push({ record: task ?? "coordinator", applied: false, why: error.message });
      continue;
    }
    if (!running) continue;
    live.push({ record: task ?? "coordinator", ...setRunningSetting(running.pane, change) });
  }
  return { id: requestID("cli"), ok: true, result: { program: dir, target: thread ?? (workers ? "workers" : "coordinator"), choice: choice ?? null, live, switched } };
}

/**
 * `agents project stop --program <dir> [--thread <task>]` (Stop on a project page): the turn of the
 * coordinator's or a thread's running subagent stops, through its ACP host (session/cancel), as
 * Stop in the ACP view does. Fails with why when nothing runs or the host holds no turn.
 */
export async function runProjectStop(args: string[]) {
  const words = [...args];
  const flag = (name: string) => { const at = words.indexOf(`--${name}`); if (at < 0) return undefined; const value = words[at + 1]; words.splice(at, 2); return value; };
  const program = flag("program");
  const thread = flag("thread");
  if (!program) fail(64, "usage", "agents project stop --program <dir> [--thread <task>]");
  await requireUserAct();
  const pin = runnerOf(path.resolve(program), thread);
  if (pin) return { id: requestID("cli"), ok: true, result: await askRunner(path.resolve(program), thread!, pin, { action: "stop" }) };
  const stopped = stopRecord(path.resolve(program), thread);
  if (!stopped.stopped) fail(2, "notStopped", stopped.why!);
  return { id: requestID("cli"), ok: true, result: stopped };
}

/**
 * Stops the running turn of a record's subagent: through its host when the host holds the turn,
 * else in its terminal (Esc, as a person would) for a turn seen there. Either way a turn its
 * record has open is closed, stopped: a turn its hooks opened and never closed (Codex after Esc
 * or an internal error) kept Peter's pages on "working" with a Stop that answered "not in a turn
 * it can stop from here" (2026-12-21), and nothing on the page could end it.
 */
export function stopRecord(program: string, task: string | undefined, { host = undefined, keys = (pane: string) => runTMux(["send-keys", "-t", pane, "Escape"]) }: { host?: ViewHost; keys?: (pane: string) => unknown } = {}) {
  const running = runningSubagent(program, task);
  if (!running) return { stopped: false, why: "Nothing runs here to stop." };
  const dir = recordDir(program, task || undefined);
  const last = readRecord(dir).filter((entry): entry is Extract<RecordEntry, { kind: "turn" }> => entry.kind === "turn" && entry.run === running.run).at(-1);
  const open = last?.phase === "start";
  const view = host ?? acpViewHost(String(running.pane));
  let code;
  if (view) {
    const result = spawnSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "-m", "5", "-K", "-", "-X", "POST", `${view.url}/api/cancel`], {
      input: `header = "Authorization: Bearer ${view.token}"\n`,
      encoding: "utf8",
      timeout: 8000,
    });
    code = String(result.stdout || "").trim();
    if (code === "200") return { stopped: true, run: running.run };
  }
  if (open) {
    // The host holds no turn (or there is none): the turn is its terminal's, or one nothing runs.
    if (last!.terminal) keys(String(running.pane));
    appendEntry(dir, { kind: "turn", run: running.run, phase: "end", outcome: "stopped", ...(last!.terminal ? { terminal: true } : {}), why: "stopped from its page" });
    return { stopped: true, run: running.run };
  }
  if (!view) return { stopped: false, why: "Its agent could not be reached to stop it. Open Terminal and stop it there." };
  if (code === "409") return { stopped: false, why: "Its agent is not in a turn it can stop from here. Open Terminal and stop it there." };
  return { stopped: false, why: "Its agent did not answer. Open Terminal and stop it there." };
}
