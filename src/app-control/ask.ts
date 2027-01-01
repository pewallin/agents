// agents ask, cancelling messages and typing queued lines.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { requestID } from "./app-socket.js";
import { deliveryState, paneContent, readMessageRecord, screenState, updateMessageRecord, writeMessageRecord } from "./delivery.js";
import { RIDER_SUFFIX, deliveryLine, queueNames, readQueued, ridingEntries, usersTurn } from "./messages.js";
import { fail } from "./output.js";
import { runTMux } from "./panes.js";
import { sleep } from "./placement.js";
import { oneLine } from "./processes.js";
import { coordinationPaneRecords, ownCoordinationRecord, recordedCoordinatorProgram, writeFileAtomic } from "./program.js";
import { readAgentStateForPane } from "./agent-state.js";
import { dropSent, keepSent, lineMark, sentLines } from "./taken.js";
import { closeCoordinatorQuestion, closeUserQuestions, readQuestion, recordCoordinatorQuestion, recordQuestion, recordUserQuestion, waitFile, writeQuestion, type AskedOfUser } from "./questions.js";
import { askedLine, choiceOf, readAsked } from "../asked.js";
import { setWorkerReportState } from "./report.js";
import { announceToView, hostsSession, promptHosted } from "./spawn-support.js";
import { supervisorLog } from "./supervisor-tick.js";
import { ensureSupervisor, writeOwnReport } from "./supervisor-control.js";
import { ASK_DEFAULT_TIMEOUT_MS, ASK_MAX_TIMEOUT_MS, ASK_TIMEOUT_STATUS } from "./ask-limits.js";
import { parseDuration } from "./watch.js";
import { postText } from "./post.js";
import { isCoordinatorAddress } from "./home.js";
import type { CommandOf, CommandParams, MessageRecord, PaneRecord } from "./types.js";

export { ASK_DEFAULT_TIMEOUT_MS, ASK_MAX_TIMEOUT_MS, ASK_TIMEOUT_STATUS };

export async function runAgentAsk(command: CommandOf<"agent-ask">) {
  const params = command.params;
  if (params.withdraw !== undefined) return withdrawQuestion(params);
  const asked = params.user ? askedOf(params, postText(command.text)) : {};
  const text = asked.questions ? askedLine(asked.questions) : postText(command.text);
  const line = oneLine(text);
  if (!line) fail(64, "usage", "agents ask needs the question: agents ask [--user] \"<question>\", or --file <file>.");
  // The user, and the coordinator, read the whole question; the report keeps its one line.
  if (params.user) return askUser(params, line, text, asked);
  // Another thread, or another project (peers.ts). A thread's coordinator is its parent, by any name.
  if (params.project !== undefined || (params.to !== undefined && !["parent", "coordinator"].includes(params.to))) return (await import("./peers.js")).runPeerAsk(params, text);
  const timeoutMs = params.timeout === undefined ? ASK_DEFAULT_TIMEOUT_MS : parseDuration(params.timeout, "agents ask --timeout");
  if (timeoutMs > ASK_MAX_TIMEOUT_MS) fail(64, "usage", "agents ask --timeout is at most 10m: wait longer by ending your turn; the answer comes in your prompt.");
  const record = ownCoordinationRecord(params, "agents ask");
  if (!record.task || !record.program) {
    fail(2, "notAWorker", `Pane ${record.paneID} has no task. Only workers started with 'agents spawn' ask their coordinator.`);
  }
  const records = coordinationPaneRecords();
  // A thread in a project's agents' home asks its project's coordinator, whichever runs: the
  // supervisor gives the question to the one running, or starts one for it.
  const homeCoordinator = record.parent && isCoordinatorAddress(record.program, record.parent);
  if (!record.parent || (!homeCoordinator && !records.some(candidate => candidate.uuid === record.parent))) {
    fail(2, "paneUnavailable", "This pane has no live coordinator to ask.");
  }
  const program = record.program;
  writeOwnReport(record, "ask-coordinator", line);
  const id = recordQuestion(program, record, text, true);
  const wait = waitFile(program, id);
  const until = Date.now() + timeoutMs;
  writeFileAtomic(wait, `${JSON.stringify({ pid: process.pid, until })}\n`);
  // A harness that kills the command at its own timeout: the answer then goes to the prompt.
  const giveUp = () => {
    try {
      fs.renameSync(wait, `${wait}.expired`);
      fs.rmSync(`${wait}.expired`, { force: true });
    } catch {
      // Claimed by the answer, which then waits on a dead ask: it is queued instead.
    }
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      giveUp();
      process.exit(128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 }[signal]));
    });
  }
  ensureSupervisor(program);

  const answered = () => {
    const question = readQuestion(program, id);
    return question?.state === "answered" && question.answer?.via === "ask" ? question : undefined;
  };
  let question;
  while (!(question = answered()) && Date.now() < until) await sleep(300);
  if (!question) {
    let expired = false;
    try {
      fs.renameSync(wait, `${wait}.expired`);
      fs.rmSync(`${wait}.expired`, { force: true });
      expired = true;
    } catch {
      // The answer claimed it a moment ago and is being written.
    }
    if (!expired) {
      const grace = Date.now() + 15000;
      while (!(question = answered()) && Date.now() < grace) await sleep(200);
    }
  }
  if (!question) {
    const payload = {
      id: requestID("cli"),
      ok: false,
      error: {
        code: "askTimedOut",
        message: `No answer within ${Math.round(timeoutMs / 1000)}s. The question stays open: the coordinator's answer comes in your prompt as an <agents-event> line. Go on with what does not depend on it, or end your turn.`,
      },
      result: { questionId: id, answered: false, state: "open", task: record.task },
    };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    process.exit(ASK_TIMEOUT_STATUS);
  }
  // The worker goes on in the same turn: its row says so, and a stop without a report after this
  // wakes its coordinator as any stop does.
  writeOwnReport(record, "progress", `Got the coordinator's answer to: ${oneLine(line, 120)}`);
  return {
    id: requestID("cli"),
    ok: true,
    result: { questionId: id, answered: true, task: record.task, from: question.answer!.from, answer: question.answer!.text, file: question.answer!.file, messageId: question.answer!.messageId },
  };
}

// `agents ask --user`: a question for the person the worker works for. The app shows it on the
// worker's row and in Needs you; the worker ends its turn, and the question closes with the user's
// next prompt in its pane or view.
export function askUser(params: CommandParams, line: string, text = line, asked: AskedOfUser = {}) {
  const record = ownCoordinationRecord(params, "agents ask --user");
  const program = record.role === "coordinator" ? recordedCoordinatorProgram(record) : undefined;
  if (program) {
    const id = recordCoordinatorQuestion(program, text, params.attach, asked);
    return { id: requestID("cli"), ok: true, result: { questionId: id, to: "user", ...(params.attach !== undefined ? { attached: [].concat(params.attach).length } : {}), next: "End your turn now, and do not post the question too: your page shows it, and the user's answer comes in your prompt." } };
  }
  if (!record.task || !record.program) {
    fail(2, "notInProject", `Pane ${record.paneID} is no project's: only a project's coordinator and its threads ask with agents ask --user; ask the user in your reply.`);
  }
  // The question first: one that cannot be asked (a file that is not there) leaves the report as it was.
  const id = recordUserQuestion(record.program, record, line, text, params.attach, asked);
  writeOwnReport(record, "ask-user", line);
  ensureSupervisor(record.program);
  return {
    id: requestID("cli"),
    ok: true,
    result: {
      questionId: id,
      to: "user",
      ...(params.attach !== undefined ? { attached: [].concat(params.attach).length } : {}),
      task: record.task,
      next: "End your turn now, with the question as the last thing in your reply: the user answers in your pane, and the question closes when they do.",
    },
  };
}

/** What --choice, --recommend, --questions, --background and --final say, checked. */
function askedOf(params: CommandParams, text: string): AskedOfUser {
  let background = params.background === undefined ? "" : postText(params.background);
  if (params["background-file"] !== undefined) {
    if (background) fail(64, "usage", "agents ask takes its background once: --background or --background-file.");
    try { background = fs.readFileSync(path.resolve(String(params["background-file"])), "utf8").trim(); } catch { fail(2, "fileUnavailable", `Could not read ${params["background-file"]}.`); }
  }
  const rest = { ...(background ? { background } : {}), ...(params.final ? { final: true } : {}) };
  let given: unknown;
  if (params.questions !== undefined) {
    const source = String(params.questions).trim();
    try { given = JSON.parse(source.startsWith("[") ? source : fs.readFileSync(path.resolve(source), "utf8")); } catch { fail(64, "usage", "agents ask --questions is a JSON list, or a file with one: [{ \"question\": \"...\", \"choices\": [{ \"label\": \"...\", \"detail\": \"...\" }], \"recommended\": 1 }]."); }
  } else if (params.choice !== undefined) {
    given = [{ question: text, choices: ([] as unknown[]).concat(params.choice).map((choice) => choiceOf(choice === true ? "" : String(choice))), recommended: params.recommend }];
  } else {
    if (params.recommend !== undefined) fail(64, "usage", "agents ask --recommend names one of the --choice answers, and there are none.");
    return rest;
  }
  const read = readAsked(given);
  if (read.error !== undefined) fail(64, "usage", read.error);
  return { questions: read.questions, ...rest };
}

/** `agents ask --withdraw "<why>"`: the question stands where it was asked, and says that it needs
 *  no answer any more. */
function withdrawQuestion(params: CommandParams) {
  const record = ownCoordinationRecord(params, "agents ask --withdraw");
  const closed = `Withdrawn: ${oneLine(postText(params.withdraw))}`;
  const program = record.role === "coordinator" ? recordedCoordinatorProgram(record) : undefined;
  const open = program ? closeCoordinatorQuestion(program, closed) : record.task && record.program ? closeUserQuestions(record.program, record.task, closed) : false;
  if (!open) fail(2, "noQuestion", "You have no open question to the user: they answered it, or it was closed.");
  if (!program && record.program) setWorkerReportState(record.program, record, "progress", closed, "worker");
  return { id: requestID("cli"), ok: true, result: { withdrawn: true } };
}

// Cancels a message that has not reached its agent: a queued line or rider, an offer not taken
// yet, a steer that was not possible. One that reached the agent (typed, steered, answered) cannot
// be taken back: its record notes that cancellation was asked for, and nothing is removed.
export const REACHED_STATES = new Set(["typing", "delivered", "steering", "steered", "acknowledged", "answered", "begun", "notTaken"]);

export function cancelMessage(program: string, record: MessageRecord, why: string) {
  const view = (state: string | undefined) => ({ messageId: record.id, cancelled: state === "cancelled", state });
  const cancel = () => {
    const done = writeMessageRecord(program, record, "cancelled", why, { cancelledAt: new Date().toISOString(), supersededBy: /^superseded by /.test(why) ? why.slice(14) : undefined });
    // A cancelled question is withdrawn; a cancelled answer leaves its question open again.
    if (record.question) {
      const question = readQuestion(program, record.id);
      if (question?.state === "open") writeQuestion(program, { ...question, state: "closed", closedAt: done.updatedAt, closedReason: "the worker withdrew it" });
    }
    if (record.replyTo) {
      const question = readQuestion(program, record.replyTo);
      if (question?.state === "answered" && question.answer?.messageId === record.id) {
        writeQuestion(program, { ...question, state: "open", answer: undefined });
      }
    }
    return view("cancelled");
  };
  if (record.state === "cancelled") return view("cancelled");
  if (record.state === "queued" && record.target) {
    const dir = path.join(program, ".queue", record.target);
    let removed = false;
    for (const name of [...queueNames(program, record.target, ".txt"), ...queueNames(program, record.target, RIDER_SUFFIX)]) {
      const file = path.join(dir, name);
      if (readQueued(file)?.id !== record.id) continue;
      try {
        // Renamed first: a supervisor that claims it to type it wins or loses as a whole.
        fs.renameSync(file, `${file}.cancelled`);
        fs.rmSync(`${file}.cancelled`, { force: true });
        removed = true;
      } catch {
        // Claimed for typing just now.
      }
    }
    if (removed) return cancel();
    record = readMessageRecord(program, record.id) || record;
  }
  if (record.state === "offered" && record.inbox) {
    try {
      fs.renameSync(path.join(record.inbox, `${record.id}.msg`), path.join(record.inbox, `${record.id}.withdrawn`));
      fs.rmSync(path.join(program, ".run", "offered", record.id), { force: true });
      return cancel();
    } catch {
      record = readMessageRecord(program, record.id) || record; // Taken just now.
    }
  }
  if (record.state === "notSent") return cancel();
  if (REACHED_STATES.has(record.state as string) || record.state === "offered") {
    const at = new Date().toISOString();
    writeMessageRecord(program, record, record.state as string, `cancellation requested (${why}); it had reached the agent already, so nothing was removed`, { cancellationRequested: at });
    return { ...view(record.state), cancellationRequested: at };
  }
  // undelivered, or a state this CLI does not know: nothing to take back.
  return view(record.state);
}

/** What the sender sees of its message: what its record says, and what it waits on while queued. */
interface DeliveryView extends Pick<MessageRecord, "mode" | "state" | "updatedAt" | "harness" | "turnId" | "reason" | "replyTo" | "late" | "supersedes" | "supersededBy" | "cancellationRequested"> {
  messageId: string;
  to?: string;
  wakes?: boolean;
  waiting?: string;
  waitingSince?: string;
}

// What `agents send` and `agents delivery` show of a record.
export function deliveryView(record: MessageRecord | undefined) {
  if (!record) return undefined;
  const view: DeliveryView = { messageId: record.id, mode: record.mode, state: record.state, to: record.task || record.pane, updatedAt: record.updatedAt };
  if (record.harness) view.harness = record.harness;
  if (record.turnId) view.turnId = record.turnId;
  if (record.reason) view.reason = record.reason;
  if (record.replyTo) view.replyTo = record.replyTo;
  if (record.late) view.late = true;
  if (record.supersedes) view.supersedes = record.supersedes;
  if (record.supersededBy) view.supersededBy = record.supersededBy;
  if (record.cancellationRequested) view.cancellationRequested = record.cancellationRequested;
  if (record.wake === false) view.wakes = false;
  if (record.state === "queued" && record.wake === false) {
    view.waiting = "it wakes nobody: it goes out with the next line typed into the agent's prompt";
  } else if (record.state === "queued") {
    const held = record.program && record.target ? deliveryState(record.program, record.target) : {};
    if (held.waiting) view.waiting = held.waiting;
    if (held.waitingSince) view.waitingSince = held.waitingSince;
  }
  return view;
}

/** The line with the text of the message file it names under it, for a host's prompt. */
export function withMessageText(line: string) {
  const file = /· read (\S+\.md)<\/agents-event>/.exec(line)?.[1];
  if (!file) return line;
  let text;
  try { text = fs.readFileSync(file, "utf8").trim(); } catch { return line; }
  if (!text || text.length > 12000) return line;
  return `${line}\n\nThe file's text, so you need not open it:\n\n${text}`;
}

// Claims a queue file for typing. The claim's age counts from now, not from when the line was queued
// (a rename keeps the file's time): one that had waited a minute looked at once like a claim its
// process died on, and was set aside by whoever looked while it was typed.
function claim(dir: string, name: string) {
  const sending = path.join(dir, `${name}.sending`);
  const now = new Date();
  try {
    fs.utimesSync(path.join(dir, name), now, now);
    fs.renameSync(path.join(dir, name), sending);
    return true;
  } catch {
    return false;
  }
}

// Types queued lines (file names in the pane's queue directory) into the agent's prompt as one
// line. Each is claimed first by renaming it to .sending, so a supervisor and a promote that run
// at once never type the same line. Before a key is sent the claims become a sent line (taken.ts)
// that names who types it: where that CLI dies midway, the next supervisor sees by the agent's
// screen and session whether it came in, and gives it again where it did not. True when the line
// was typed.
export function typeQueuedLines(program: string, uuid: string, record: PaneRecord, names: string[], reminder: string | undefined) {
  const dir = path.join(program, ".queue", uuid);
  // Looked at again as it is now, whatever its state was said to be: what is typed into a question,
  // with its Enter, answers it, and only the user does that.
  if (!hostsSession(record.paneID) && screenState(paneContent(record.paneID).text) === "choice") return false;
  const claimed = [];
  // The user's words take a turn of their own (usersTurn); the rest wait for the next.
  for (const name of usersTurn(names.map(name => ({ name, entry: readQueued(path.join(dir, name)) })))) {
    if (!claim(dir, name)) continue; // Another process took it.
    const entry = readQueued(path.join(dir, `${name}.sending`));
    if (!entry) {
      fs.rmSync(path.join(dir, `${name}.sending`), { force: true });
      continue;
    }
    claimed.push({ name, entry });
  }
  if (claimed.length === 0) return false;
  // A turn of the user's words carries their words first and the notes that waited after them,
  // for knowing (ridingEntries); lines from agents still wait for a turn of their own (usersTurn).
  const users = claimed.some(({ entry }) => entry.event?.from === "user");
  const lines = claimed.length;
  // Riders go with the first line that wakes the agent, after the lines themselves.
  for (const name of queueNames(program, uuid, RIDER_SUFFIX)) {
    if (!claim(dir, name)) continue; // Cancelled, or taken by another process.
    const entry = readQueued(path.join(dir, `${name}.sending`));
    if (entry) claimed.push({ name, entry });
    else fs.rmSync(path.join(dir, `${name}.sending`), { force: true });
  }
  for (const { entry } of claimed) updateMessageRecord(program, entry.id, "typing", `into pane ${record.paneID}`);
  const riding = ridingEntries(claimed.slice(lines).map(item => item.entry), { users });
  const line = deliveryLine(program, [...claimed.slice(0, lines).map(item => item.entry), ...riding], reminder);
  const hosted = hostsSession(record.paneID);
  // Whether it has shown itself: what is typed before that may go to a TUI that only starts.
  const fresh = !hosted && !readAgentStateForPane(record.paneID)?.ts;
  // A host takes a prompt of many lines: the messages go with their line, so the agent need not
  // read a file outside its folder (Kiro asks leave for each new file it reads there).
  const mark = lineMark(line);
  // Kept until the agent works on them (taken.ts). The notes that rode with them too: refused, they
  // wait again with their line.
  const given = { paneID: record.paneID, mark, ...(fresh ? { fresh } : {}), queued: claimed.map(({ name, entry }) => ({ name, entry, tries: entry.tries })) };
  const sent = keepSent(program, uuid, { ...given, typist: process.pid });
  for (const { name } of claimed) fs.rmSync(path.join(dir, `${name}.sending`), { force: true });
  const prompted: ReturnType<typeof promptHosted> | undefined = hosted ? promptHosted(record.paneID, withMessageText(line)) : undefined;
  const typed = hosted ? Boolean(prompted) : runTMux(["send-keys", "-t", record.paneID, "-l", line]) !== undefined;
  if (typed && !hosted) {
    // The pane's ACP view (a Codex sharing its session live) shows the line with the turn it
    // starts: Codex does not pass on a prompt typed into its terminal.
    announceToView(record.paneID, line);
    // Some agent TUIs treat Enter that follows typed text too closely as part of a paste.
    spawnSync("sleep", ["0.6"]);
    runTMux(["send-keys", "-t", record.paneID, "Enter"]);
  }
  if (typed) keepSent(program, uuid, { ...given, promptId: prompted ? prompted.promptId : undefined }, Date.now(), sent.file);
  for (const { name, entry } of claimed) {
    if (typed) {
      updateMessageRecord(program, entry.id, "delivered", hosted
        ? `prompted through the ACP host of pane ${record.paneID}`
        : `typed into pane ${record.paneID} and submitted`);
    } else {
      // Nothing reached the pane: the line waits again.
      updateMessageRecord(program, entry.id, "queued", `tmux could not type into pane ${record.paneID}`);
      writeFileAtomic(path.join(dir, name), `${JSON.stringify(entry)}\n`);
    }
  }
  if (!typed) dropSent(sent.file);
  return typed;
}

// Claims left by a CLI that died before it typed a key (what it typed is a sent line, taken.ts):
// they wait again. Once they were set aside for good, and the user's message with them.
export const STALE_CLAIM_MS = 10000;

export function settleStaleClaims(program: string, uuid: string) {
  const dir = path.join(program, ".queue", uuid);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter(name => name.endsWith(".sending"));
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    let age = 0;
    try {
      age = Date.now() - fs.statSync(file).mtimeMs;
    } catch {
      continue;
    }
    if (age < STALE_CLAIM_MS) continue;
    const queued = name.slice(0, -".sending".length);
    // It died between the two: the sent line has it.
    if (sentLines(program).some(line => line.uuid === uuid && line.sent?.queued?.some(item => item.name === queued))) {
      fs.rmSync(file, { force: true });
      continue;
    }
    fs.renameSync(file, path.join(dir, queued));
    updateMessageRecord(program, readQueued(path.join(dir, queued))?.id, "queued", "the CLI that was to type it stopped before it did");
    supervisorLog(`a line for ${uuid} waits again: the CLI that was to type it stopped`);
  }
}
