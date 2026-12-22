// agents send and agents delivery.

import { editDistance } from "./verbs.js";
import { appControlCommandText } from "./self.js";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { requestID } from "./app-socket.js";
import { cancelMessage, deliveryView, typeQueuedLines } from "./ask.js";
import { programDirectories } from "./coordinator.js";
import { deliveryState, messageRecordFile, newMessageID, noteDelivery, pruneMessageRecords, readMessageRecord, writeMessageRecord } from "./delivery.js";
import { shellQuote } from "./launch.js";
import { deliveryReminder, enqueueMessage, enqueueRider, enqueueThreadEvent, queueNames, readQueued } from "./messages.js";
import { appInputState, appRequestIfRunning, userIsWriting } from "./supervisor.js";
import { fail } from "./output.js";
import { localPaneRef, paneIDFromRef } from "./panes.js";
import { oneLine, paneRunsAgent } from "./processes.js";
import { coordinationPaneRecords, ensurePaneUUID, ownCoordinationRecord, readJSON, slug, taskPaths, writeFileAtomic } from "./program.js";

import { answerQuestion, answerUserQuestions, claimWaitingAsk, openQuestionsFor, questionView, readQuestion, writeQuestion } from "./questions.js";
import { hostsSession, isWorkerRecord, promptHosted } from "./spawn-support.js";
import { confirmSteer, findSteered, followOffer, settleOffer, steerCodex, steerThroughInbox } from "./steer.js";
import { agentStatuses, ensureSupervisor, readFileOr } from "./supervisor-control.js";
import { isFinished } from "./thread-state.js";
import { markUnresolved } from "./threads.js";
import { appendThreadMessage } from "./conversation.js";
import { appendEntry, recordDir } from "./record.js";
import { forwardedMessage, forwardText } from "./forward.js";

// The app runs `agents send --from user` with a token of its own (AGENTS_USER_ACT) and confirms it
// over its control socket; anything else that claims to be the user is refused.
export async function requireUserAct() {
  // On a remote host the app forwards a socket of its own over the command's ssh
  // (AGENTS_USER_ACT_SOCKET), which answers only whether the act is one it gave. The act comes on
  // stdin there, never in the environment or the command line, which others on the host can read
  // (or in the request `agents project request` read from stdin: givenAct).
  const forwarded = process.env.AGENTS_USER_ACT_SOCKET;
  const act = forwarded ? givenAct ?? await firstLineOfStdin() : process.env.AGENTS_USER_ACT || "";
  const answer = !act ? undefined
    : forwarded ? await verifyOverSocket(forwarded, act).finally(() => { try { fs.unlinkSync(forwarded); } catch { /* sshd's to clean */ } })
      : await appRequestIfRunning("user.act.verify", { act });
  if (answer?.verified !== true) fail(2, "userActRefused", "Only Agents Next sends a message as the user's; nothing was sent.");
}

let givenAct: string | undefined;
/** The act a command run in-process was given with its request (record-host/request.ts), which
 *  read stdin already: requireUserAct checks it over the forwarded socket as it would one read there. */
export function giveUserAct(act: string) { givenAct = act; }

/** The first line the app wrote on stdin (the act), or "" when none comes within a few seconds. */
export function firstLineOfStdin(timeoutMs = 5000, input = process.stdin) {
  return new Promise<string>((resolve) => {
    let text = "";
    const done = (value: string) => { clearTimeout(timer); input.removeListener("data", onData); input.removeListener("end", onEnd); input.pause?.(); resolve(value); };
    const onData = (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const end = text.indexOf("\n");
      if (end >= 0) done(text.slice(0, end).trim());
    };
    const onEnd = () => done(text.trim());
    const timer = setTimeout(() => done(""), timeoutMs);
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume?.();
  });
}

/** Asks the app's act socket (one JSON line each way) whether `act` is one it gave. */
export function verifyOverSocket(socketPath: string, act: string, timeoutMs = 5000) {
  return new Promise<unknown>((resolve) => {
    let settled = false;
    let text = "";
    const done = (value: unknown) => { if (!settled) { settled = true; clearTimeout(timer); socket.destroy(); resolve(value); } };
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => done(undefined), timeoutMs);
    socket.on("connect", () => socket.write(`${JSON.stringify({ act })}\n`));
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      const end = text.indexOf("\n");
      if (end < 0) return;
      try { done(JSON.parse(text.slice(0, end))); } catch { done(undefined); }
    });
    socket.on("error", () => done(undefined));
    socket.on("end", () => done(undefined));
  });
}
import { closerOf, recordReopen } from "./report.js";
import type { CommandOf, MessageRecord, PaneRecord, Question } from "./types.js";

// Longer than this, a message waits in a file and the line typed into the prompt points at it.
export const INLINE_MESSAGE_LIMIT = 600;

export function isPaneRefText(value: unknown) {
  return /^(local:)?%\d+$/.test(String(value || ""));
}

// An agent's @agents_uuid, which outlasts its pane number.
export function isAgentUUIDText(value: unknown) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ""));
}

/** Who sends: an agent, by its pane, or the user, whom only the app vouches for. */
type Sender = Partial<PaneRecord> & Pick<PaneRecord, "program" | "role"> & { fromUser?: boolean };

export async function runAgentSend(command: CommandOf<"agent-send">) {
  const params = command.params;
  let raw: string | undefined = command.text;
  if (params.file) {
    if (raw) fail(64, "usage", "agents send takes the text or --file, not both.");
    raw = readFileOr(path.resolve(params.file), undefined);
    if (raw === undefined) fail(2, "fileUnavailable", `Could not read ${params.file}.`);
  }
  if (!params.to) fail(64, "usage", "agents send requires --to parent, --to <task> or --to <pane>.");
  // The user's own words, from the app (a thread's reply field): only the app can vouch for them.
  const fromUser = params.from === "user";
  if (params.from !== undefined && !fromUser) fail(64, "usage", "agents send --from takes user, and only from Agents Next.");
  if (fromUser) await requireUserAct();
  if (fromUser && (!params.program || params.to === "parent")) fail(64, "usage", "agents send --from user needs --program and a task, pane or agent uuid in --to.");
  const own: Sender = fromUser
    ? { fromUser: true, role: "user", program: path.resolve(params.program), paneID: "the app" }
    : ownCoordinationRecord(params, "agents send");
  // --forward: the user's own messages from the project chat, word for word from the coordinator's
  // record by id (forward.ts): the thread's page shows them as theirs, the agent reads them as
  // theirs with what the coordinator adds, and the page keeps the whole of what it got (Peter,
  // 2026-12-06: Claude's model, agent-agnostic, fully traceable).
  if (params.forward !== undefined && fromUser) fail(64, "usage", "agents send --forward is a coordinator's; the user's own message needs none.");
  const forwarded = params.forward === undefined ? [] : [].concat(params.forward).map((id) => forwardedMessage(own.program, String(id)));
  if (forwarded.length) raw = forwardText(forwarded, raw);
  const records = coordinationPaneRecords();
  let target: PaneRecord | undefined;
  let resolvedTo: { given: string; task: string } | undefined;
  if (params.to === "parent") {
    target = own.parent ? records.find(record => record.uuid === own.parent) : undefined;
    // A coordinator in the agents' home that rests (or ended) is not gone: its address takes the
    // line, and the supervisor starts one on it (Peter's work Mac, 2026-12-07: a worker was told
    // its coordinator's pane was gone and kept what it had to say in its report).
    const { isCoordinatorAddress } = await import("./home.js");
    if ((!target || target.dead) && !fromUser && own.parent && own.program && !params["dry-run"] && isCoordinatorAddress(own.program, own.parent)) {
      if (!String(raw || "").trim()) fail(64, "usage", "agents send requires text or --file.");
      const id = params.id || newMessageID();
      const { line } = messageLine(own.program, own, { program: own.program }, raw, []);
      if (params["no-wake"]) enqueueRider(own.program, own.parent, line, `Note from ${senderName(own)}`, id, { from: senderFrom(own), thread: own.task });
      else enqueueMessage(own.program, own.parent, line, `Message from ${senderName(own)}`, id, { event: { kind: "message", from: senderFrom(own), thread: own.task } });
      ensureSupervisor(own.program);
      return {
        id: requestID("cli"),
        ok: true,
        result: {
          to: "parent", messageId: id, delivered: false, queued: true,
          next: params["no-wake"]
            ? "Your coordinator is not running now; the note goes with the next line it is given."
            : "Your coordinator is not running now; one starts on your message and answers when its turn ends.",
        },
      };
    }
    if (!target) fail(2, "paneUnavailable", own.parent ? "Your coordinator's pane is gone; nothing was sent. Report with agents report instead: it reaches whoever takes over." : "This pane has no coordinator (no @agents_parent); nothing was sent. Send to a task, pane or agent uuid instead.");
  } else if (isPaneRefText(params.to)) {
    target = records.find(record => record.paneID === paneIDFromRef(params.to));
    if (!target) fail(2, "paneUnavailable", `Could not find pane '${params.to}' in local tmux.`);
  } else if (isAgentUUIDText(params.to)) {
    target = records.find(record => record.uuid === params.to.toLowerCase());
    if (!target) fail(2, "identityUnavailable", `No tmux pane carries @agents_uuid ${params.to}; nothing was sent.`);
  } else {
    // A thread of the project with no subagent running (it rested, or was resolved and is wanted
    // again) starts on the message in the agents' home: the record takes it, and it is never lost
    // for want of a pane.
    const program = own.program;
    const live = records.some((record) => record.task === params.to && !record.dead && record.program === program);
    if (!fromUser && program && !live && !params["dry-run"] && fs.existsSync(path.join(program, "tasks", String(params.to), "task.json"))) {
      const { deliverToRecord } = await import("./record-send.js");
      markUnresolved(program, String(params.to));
      const delivered = await deliverToRecord(program, String(params.to), raw || "", { via: "coordinator", from: "coordinator", who: senderName(own), ...(forwarded.length ? { forwarded } : {}) });
      return { id: requestID("cli"), ok: true, result: { to: params.to, ...delivered, next: delivered.started ? `${params.to} starts on your message; it answers when its turn ends.` : undefined } };
    }
    ({ target, resolvedTo } = taskTarget(records, own.program, params.to));
  }
  const program = own.program || target.program;
  if (!program) fail(2, "noProgram", "Neither this pane nor the target belongs to a program.");
  const mode = params.mode || "queue";
  const wake = !params["no-wake"];
  // A message to a resolved thread is work on it again; one to a done thread reopens it, visibly,
  // with the sender and what it asks.
  if (target.task && target.program && !params["dry-run"]) {
    const text = oneLine(raw || "", 160);
    if (wake && text && isFinished(readJSON(taskPaths(target.program, target.task).reportJSON, undefined))) {
      recordReopen(target.program, target.task, closerOf(own), `Reopened by ${senderName(own)}: ${text}`);
    }
    markUnresolved(target.program, target.task);
  }
  const targetUUID = ensurePaneUUID(target);
  pruneMessageRecords(program);

  // What the message answers: the question --reply-to names, or the worker's one open question
  // for this sender. An answer to a question that is answered or closed already is a late reply.
  let question: Question | undefined;
  let late: Question | undefined;
  let repliesTo: string | undefined;
  let unthreaded: Array<ReturnType<typeof questionView>> | undefined;
  if (params["reply-to"]) {
    const asked = readQuestion(program, params["reply-to"]);
    if (asked) {
      if (asked.from !== targetUUID) {
        fail(2, "replyMismatch", `Message ${asked.id} is a question from another agent, not from ${target.task || target.paneID}; nothing was sent.`, { messageId: asked.id });
      }
      if (asked.state === "open") question = asked;
      else late = asked;
    } else if (readMessageRecord(program, params["reply-to"])) {
      repliesTo = params["reply-to"];
    } else {
      fail(2, "messageUnavailable", `No message has id ${params["reply-to"]}; nothing was sent.`);
    }
  } else if (wake && !fromUser) {
    const open = openQuestionsFor(program, target, own as PaneRecord);
    if (open.length === 1) question = open[0];
    if (open.length > 1) unthreaded = open.map(item => questionView(item));
  }

  // A send repeated with the same --id (a retry) never delivers twice: a message that is queued,
  // typed or steered is only reported. One that was not sent (a steer that was not possible) may be
  // sent again, without its text: the record keeps it.
  const id = params.id || newMessageID();
  const lock = messageRecordFile(program, id).replace(/\.json$/, ".lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  let lockFD;
  try {
    lockFD = fs.openSync(lock, "wx");
  } catch {
    fail(2, "messageBusy", `Another agent send of message ${id} is running.`, { messageId: id });
  }
  // fail() exits without running finally blocks.
  process.once("exit", () => fs.rmSync(lock, { force: true }));
  try {
    let existing = readMessageRecord(program, id);
    if (existing && existing.target !== targetUUID) {
      fail(2, "messageIdTaken", `Message ${id} went to another agent; use a new id.`, { messageId: id });
    }
    // A steer that died before it knew how it went: the harness knows. Steering again asks it
    // first; queueing instead asks it here, so the message is not queued after all it reached the turn.
    if (existing?.state === "steering" && mode === "queue") {
      const landed = await findSteered(target, id);
      if (landed.turnId) existing = writeMessageRecord(program, existing, "acknowledged", `Codex lists it as input of turn ${landed.turnId}`, { turnId: landed.turnId });
      else if (landed.unknown) fail(2, "steerUnknown", `Cannot tell whether the earlier steer of ${id} reached the agent (${landed.unknown}); nothing was queued.`, { messageId: id });
      else existing = writeMessageRecord(program, existing, "notSent", "the earlier steer did not reach the agent");
    }
    const settled = existing && !["notSent", "steering"].includes(existing.state as string);
    if (settled) {
      return { id: requestID("cli"), ok: true, result: { ...deliveryView(existing), repeated: true } };
    }
    // The message it replaces goes, while it is still queued or offered; one that reached the
    // agent stays, and the new line says it replaces it.
    let superseded: ReturnType<typeof cancelMessage> | undefined;
    if (params.supersedes) {
      const old = readMessageRecord(program, params.supersedes);
      if (!old) fail(2, "messageUnavailable", `No message has id ${params.supersedes}; nothing was sent.`);
      if (old.id === id) fail(64, "usage", "agents send --supersedes names an earlier message, not this one.");
      if (old.from !== own.uuid || old.target !== targetUUID) {
        fail(2, "supersedeMismatch", `Message ${old.id} is not one of yours to ${target.task || target.paneID}; --supersedes takes your own earlier message to the same agent. Nothing was sent.`, { messageId: old.id });
      }
      superseded = cancelMessage(program, old, `superseded by ${id}`);
    }
    const leads: string[] = [];
    if (question) leads.push(`answering your question "${oneLine(question.text, 80)}"`);
    if (late) leads.push(`a late reply to your question "${oneLine(late.text, 80)}" (${late.state === "answered" ? "already answered" : late.closedReason || "closed"})`);
    if (repliesTo) leads.push(`replying to message ${repliesTo}`);
    if (superseded && !superseded.cancelled) leads.push(`replacing its earlier message ${superseded.messageId}`);
    let line = existing?.line;
    let file = existing?.file;
    if (String(raw || "").trim()) {
      ({ line, file } = messageLine(program, own, target, raw, leads));
    } else if (!line) {
      fail(64, "usage", "agents send requires text or --file.");
    }
    const base = existing || { id, program, target: targetUUID, task: target.task, pane: localPaneRef(target.paneID), from: own.uuid, createdAt: new Date().toISOString() };
    const threading = {
      replyTo: (question || late)?.id || repliesTo,
      late: late ? true : undefined,
      supersedes: superseded?.messageId,
      wake: wake ? undefined : false,
    };
    const record = { ...base, ...threading, mode, line, file, pane: localPaneRef(target.paneID) };
    // An agent's message to a thread of the record model is on the thread's page too, folded (Peter,
    // 2026-12-04: what the coordinator told a worker, for debugging). Once per message: a retry of
    // the same --id is in already.
    // Written once it is known how it went: one steered into the turn under way is in that turn
    // (`steer`), not a message waiting for the next (Peter, 2026-12-08: a Kiro thread answered the
    // coordinator's steered message in its turn, and the page said it had not begun on it). A steer
    // that was not sent leaves nothing; a retry of it writes it. `delivery` is its message record.
    let paged = !(!fromUser && target.task && String(raw || "").trim() && fs.existsSync(path.join(recordDir(program, target.task), "runs.jsonl")));
    const onPage = (steered = false) => {
      if (paged) return;
      paged = true;
      appendEntry(recordDir(program, target.task), { kind: "message", from: own.role === "coordinator" ? "coordinator" : "agent", who: senderName(own), text: String(raw).trim(), via: "agents send", delivery: id, ...(steered ? { steer: true } : {}), ...(forwarded.length ? { forwarded } : {}) });
    };
    // What the result says of the threading.
    const threaded = (result: { hint?: string; [field: string]: unknown }) => ({
      ...result,
      resolvedTo,
      answers: question?.id,
      lateReplyTo: late?.id,
      superseded,
      openQuestions: unthreaded,
      hint: unthreaded ? `${target.task || target.paneID} has ${unthreaded.length} open questions for you; this message answers none of them. Answer one with --reply-to <id>.` : result.hint,
    });
    const answered = (via: string) => {
      if (question) answerQuestion(program, question, target, { messageId: id, via, from: senderName(own) });
      // The user's message to a worker's thread wakes its coordinator with a line of it (one
      // message, one short line; Peter, 2026-11-27).
      if (fromUser && target.task && target.parent && target.role !== "coordinator") {
        enqueueThreadEvent(program, target.parent, target.task, "user", raw || line);
        ensureSupervisor(program);
      }
    };

    // A blocking `agents ask` that still waits takes the answer itself: the worker goes on in the
    // same turn, and nothing is typed into its prompt.
    if (question?.blocking && claimWaitingAsk(program, question.id)) {
      onPage(true);
      const handed = writeMessageRecord(program, { ...record, mode: "ask" }, "answered", `handed to the waiting agent ask in pane ${target.paneID}`, { reason: undefined });
      writeQuestion(program, {
        ...question,
        state: "answered",
        answer: { messageId: id, via: "ask", from: senderName(own), text: String(raw || "").trim() || line, file, at: new Date().toISOString() },
      });
      supervisorLogTo(program, `handed answer ${id} to the waiting agent ask of ${target.paneID}`);
      return { id: requestID("cli"), ok: true, result: threaded({ ...deliveryView(handed), task: target.task, file, delivered: true }) };
    }

    if (mode === "steer") {
      const steering = writeMessageRecord(program, record, "steering", `into the turn of pane ${target.paneID}`);
      // An agent whose pane's host holds its session: a prompt into the session, which the agent
      // takes with its turn.
      if (hostsSession(target.paneID)) {
        const hostedSteer = promptHosted(target.paneID, line, true);
        if (!hostedSteer) {
          const why = "its agent did not take it";
          const done = writeMessageRecord(program, steering, "notSent", why, { reason: why });
          const next = target.task ? ` An agent that works takes one at once, so it may be hung: ${appControlCommandText()} respawn ${target.task} --replace --why "<why>" starts it again on its brief and report.` : "";
          fail(3, "steerUnavailable", `Not steered: ${why}.${next}`, { messageId: id, sent: false, task: target.task, delivery: deliveryView(done) });
        }
        // The host steers the agent's turn where it can; else the line is the agent's next prompt.
        const how = {
          steered: ["steered", `steered into the turn through the ACP host of pane ${target.paneID}`],
          acknowledged: ["acknowledged", `steered into the turn through the ACP host of pane ${target.paneID}`],
          offered: ["steered", `offered to the agent's next step through the ACP host of pane ${target.paneID}; queued for its next prompt if the turn ends first`],
          prompted: ["steered", `prompted through the ACP host of pane ${target.paneID} (no turn was running)`],
          queued: ["steered", `queued through the ACP host of pane ${target.paneID}: the agent takes no steering, so it is the agent's next prompt`],
        }[hostedSteer.state] || ["steered", `prompted through the ACP host of pane ${target.paneID}`];
        const done = writeMessageRecord(program, steering, how[0], how[1], { harness: "acp", reason: undefined });
        onPage(["steered", "acknowledged", "offered"].includes(hostedSteer.state));
        supervisorLogTo(program, `steered message ${id} into ${target.paneID} through its ACP host (${hostedSteer.state})`);
        answered("steer");
        return { id: requestID("cli"), ok: true, result: threaded({ ...deliveryView(done), task: target.task, file, delivered: true }) };
      }
      // Codex through its app-server; any other agent through the pane's steer inbox, which its
      // own hook or extension takes from at a safe point of the turn.
      let outcome = await steerCodex(target, id, line);
      if (!outcome.ok && outcome.missing) outcome = await steerThroughInbox(program, target, id, line);
      if (!outcome.ok) {
        const reason = outcome.reason;
        const done = writeMessageRecord(program, steering, "notSent", reason, { reason });
        const fallback = `${appControlCommandText()} send --to ${shellQuote(params.to)} --id ${id} --mode queue --json`;
        fail(3, "steerUnavailable", `Not steered, and not queued: ${reason}. To deliver it at the agent's next prompt instead, run: ${fallback}`, {
          messageId: id, sent: false, why: outcome.code, task: target.task, fallback, delivery: deliveryView(done),
        });
      }
      if (outcome.inbox) {
        const done = writeMessageRecord(program, steering, outcome.state, outcome.detail, { harness: outcome.harness, inbox: outcome.inbox, reason: undefined });
        onPage(true);
        if (outcome.state === "offered" || (outcome.state === "steered" && outcome.harness !== "claude")) {
          followOffer(program, id);
          ensureSupervisor(program);
        }
        supervisorLogTo(program, `offered message ${id} to the ${outcome.harness} in ${target.paneID} (${outcome.state})`);
        answered("steer");
        return {
          id: requestID("cli"),
          ok: true,
          result: threaded({
            ...deliveryView(done),
            task: target.task,
            file,
            delivered: outcome.state !== "offered",
            next: outcome.state === "offered"
              ? `${outcome.harness === "claude" ? "Claude Code takes it after its next tool call" : "The agent takes it at its next safe point"}. If its turn ends first, it is withdrawn and you are told; check with agents delivery ${id}.`
              : undefined,
          }),
        };
      }
      const done = writeMessageRecord(program, steering, outcome.state, outcome.state === "acknowledged"
        ? `Codex lists it as input of turn ${outcome.turnId}`
        : `Codex accepted it into turn ${outcome.turnId}`, { turnId: outcome.turnId, threadId: outcome.threadId, harness: "codex", reason: undefined });
      onPage(true);
      supervisorLogTo(program, `steered message ${id} into ${target.paneID} (turn ${outcome.turnId}, ${outcome.state})`);
      answered("steer");
      return { id: requestID("cli"), ok: true, result: threaded({ ...deliveryView(done), task: target.task, file, delivered: true, repeated: outcome.repeated || undefined }) };
    }

    onPage();
    // Information only: it waits for the next line that goes to the agent and rides along.
    if (!wake) {
      enqueueRider(program, targetUUID, line, `Note from ${senderName(own)}`, id, { from: senderFrom(own), thread: target.task || own.task });
      const riding = writeMessageRecord(program, record, "queued", `rides along with the next line to pane ${target.paneID}`, { reason: undefined });
      return {
        id: requestID("cli"),
        ok: true,
        result: threaded({ ...deliveryView(riding), queuedFor: localPaneRef(target.paneID), task: target.task, file, delivered: false, wakes: false }),
      };
    }

    // The user writing to a thread answers what it asked them; to a coordinator, it is a message of
    // its conversation (conversation.ts).
    const answeredUser = fromUser ? answerUserQuestions(program, target, Date.now(), raw) : [];
    if (fromUser && target.role === "coordinator") appendThreadMessage(program, { text: raw || "", via: "app" });
    // The record (threads rework, step 2): the user's message lands before delivery, in the
    // coordinator's record or its thread's; an answer to the open card is that card's answer.
    if (fromUser && (target.role === "coordinator" || target.task) && !answeredUser.length) {
      appendEntry(recordDir(program, target.role === "coordinator" ? undefined : target.task), { kind: "message", from: "user", text: raw || "", via: "app" });
    }
    const summary = question || answeredUser.length ? `Answer from ${senderName(own)}` : late ? `Late reply from ${senderName(own)}` : `Message from ${senderName(own)}`;
    enqueueMessage(program, targetUUID, line, summary, id, { lines: fromUser, event: { kind: question ? "answer" : "message", from: senderFrom(own), thread: target.task || own.task, replyTo: question?.id || late?.id || repliesTo } });
    const queuedRecord = writeMessageRecord(program, record, "queued", `for the prompt of pane ${target.paneID}`, { reason: undefined });
    answered("prompt");
    ensureSupervisor(program);
    // Queued, not delivered: the supervisor types it in once the agent waits at its prompt.
    // `agents delivery <id>` and `agents status` show where it stands and why it waits.
    const front = paneRunsAgent(target);
    const status = agentStatuses([target.paneID]).get(target.paneID)?.status;
    const busy = status === "working" || status === "compacting";
    return {
      id: requestID("cli"),
      ok: true,
      result: threaded({
        ...deliveryView(queuedRecord),
        queuedFor: localPaneRef(target.paneID),
        task: target.task,
        file,
        delivered: false,
        queued: deliveryState(program, targetUUID).queued,
        waiting: front.ok ? (busy ? `the agent in pane ${target.paneID} is ${status}; the line waits for its turn to end` : undefined) : front.reason,
        hint: busy ? `It reaches the agent only after its current turn. A correction that cannot wait: send it with --mode steer.` : undefined,
      }),
    };
  } finally {
    fs.closeSync(lockFD);
    fs.rmSync(lock, { force: true });
  }
}

// The live worker a task name names: the task itself, else the one task it is a prefix of (the
// result then says which). A name that fits none suggests the closest.
export function taskTarget(records: PaneRecord[], program: string | undefined, name: string) {
  const live = records.filter(record => record.task && !record.dead && (!program || record.program === program));
  const exact = live.filter(record => record.task === name);
  if (exact.length === 1) return { target: exact[0] };
  if (exact.length > 1) {
    fail(2, "taskAmbiguous", `More than one live worker has task '${name}' (panes ${exact.map(record => record.paneID).join(", ")}); nothing was sent. Send to one of those panes with --to <pane>.`);
  }
  const wanted = String(name).toLowerCase();
  const prefixed = live.filter(record => record.task.toLowerCase().startsWith(wanted));
  if (prefixed.length === 1) return { target: prefixed[0], resolvedTo: { given: name, task: prefixed[0].task } };
  // Its threads by name: never the coordinator's own window in the agents' home, which carries the
  // task "coordinator" ("Live workers: coordinator", Peter's work Mac, 2026-12-04).
  const names = [...new Set(live.filter(isWorkerRecord).map(record => record.task))].sort();
  if (prefixed.length > 1) {
    fail(2, "taskAmbiguous", `'${name}' begins more than one task: ${prefixed.map(record => record.task).join(", ")}; nothing was sent. Give more of the name.`, { matches: prefixed.map(record => record.task) });
  }
  const closest = names
    .map(task => ({ task, distance: editDistance(wanted, task.toLowerCase()) }))
    .sort((a, b) => a.distance - b.distance)[0];
  const suggestion = closest && closest.distance <= Math.max(2, Math.floor(closest.task.length / 3)) ? closest.task : undefined;
  const known = names.length ? ` Live workers: ${names.join(", ")}.` : " There are no live workers; agents status --all lists the tasks, and agents reopen <task> brings one back.";
  fail(2, "taskUnavailable", `No live worker has task '${name}'; nothing was sent.${suggestion ? ` Did you mean '${suggestion}'?` : ""}${known}`, suggestion ? { suggestion } : undefined);
}

// Who a message is from, as its envelope says: the coordinator or a worker by its task. The
// user is only ever named by the app (`--from user`).
export function senderFrom(own: Sender) {
  if (own.fromUser) return "user";
  if (own.role === "coordinator") return "coordinator";
  return own.task ? `worker:${own.task}` : "agents";
}

export function senderName(own: Sender) {
  if (own.fromUser) return "the user";
  return own.task || (own.role === "coordinator" ? "coordinator" : `pane ${own.paneID}`);
}

// The line a message makes: inline, or for a long one a pointer to a file that keeps it word for word.
// `leads` say what it answers or replaces: "From coordinator, answering your question "…": …".
export function messageLine(program: string, own: Sender, target: Partial<Pick<PaneRecord, "task" | "program">>, raw: string | undefined, leads: string[] = []): { line: string; file?: string } {
  const from = senderName(own);
  const head = [`From ${from}`, ...leads].join(", ");
  // The user's own words go as they wrote them, line breaks and all: the delivery is a file anyway.
  if (own.fromUser) return { line: `${head}: ${String(raw).trim()}` };
  const text = oneLine(raw, Number.MAX_SAFE_INTEGER);
  if (text.length <= INLINE_MESSAGE_LIMIT) return { line: `${head}: ${text}` };
  // Kept as written, line breaks too: the user's words reach the worker unchanged.
  const inbox = target.task && target.program === program
    ? path.join(taskPaths(program, target.task).dir, "inbox")
    : path.join(program, "inbox");
  const file = path.join(inbox, `${new Date().toISOString().replace(/[:.]/g, "-")}-from-${slug(from) || "agent"}.md`);
  writeFileAtomic(file, `${String(raw).trim()}\n`);
  return { line: `${head}: a message of ${text.length} characters is in ${file}. Read it all; it is meant word for word.`, file };
}

export function supervisorLogTo(program: string, message: string) {
  try {
    fs.mkdirSync(path.join(program, ".run"), { recursive: true });
    fs.appendFileSync(path.join(program, ".run", "supervisor.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Only a log line.
  }
}

// Where a message stands, by the id `agents send` gave it.
export async function runAgentDelivery(command: CommandOf<"agent-delivery">) {
  const hint = command.params.pane || process.env.AGENTS_APP_TMUX_PANE_ID || process.env.TMUX_PANE;
  const own = hint ? coordinationPaneRecords().find(candidate => candidate.paneID === paneIDFromRef(hint)) : undefined;
  const programs = [...new Set([own?.program, ...programDirectories()].filter((program): program is string => Boolean(program)))];
  for (const program of programs) {
    let record = readMessageRecord(program, command.id);
    if (record?.state === "steered" && !record.inbox) record = await confirmSteer(program, record);
    if (record?.inbox && ["offered", "steered"].includes(record.state as string)) record = settleOffer(program, record, false).record;
    if (record && command.params["deliver-now"]) {
      const outcome = await deliverNow(program, record);
      record = readMessageRecord(program, command.id) || record;
      return { id: requestID("cli"), ok: true, result: { ...deliveryView(record), ...outcome, history: record.history } };
    }
    if (record && command.params.cancel) {
      const outcome = cancelMessage(program, record, "cancelled by its sender");
      record = readMessageRecord(program, command.id) || record;
      return { id: requestID("cli"), ok: true, result: { ...deliveryView(record), ...outcome, history: record.history } };
    }
    if (record) return { id: requestID("cli"), ok: true, result: { ...deliveryView(record), history: record.history } };
  }
  fail(2, "messageUnavailable", `No message has id ${command.id}.`);
}

// Types a held message into its agent's prompt now, as the user would, busy or not: the user
// asked for it (Needs you: Deliver now). Never into a prompt that holds a draft of the user's,
// and only while it is still queued.
export async function deliverNow(program: string, record: MessageRecord) {
  if (record.state !== "queued") fail(2, "notQueued", `Message ${record.id} is ${record.state}, not waiting in a queue; nothing was typed.`, { messageId: record.id, state: record.state });
  const target = coordinationPaneRecords().find(candidate => candidate.uuid === record.target && !candidate.dead);
  if (!target) fail(2, "paneUnavailable", `The pane of message ${record.id} is gone; nothing was typed.`, { messageId: record.id });
  if (userIsWriting(await appInputState(target.paneID))) {
    fail(3, "draftInPrompt", `The user is writing in pane ${target.paneID}; nothing was typed. Try again once the prompt is empty.`, { messageId: record.id });
  }
  const name = queueNames(program, record.target!, ".txt").find(candidate => readQueued(path.join(program, ".queue", record.target!, candidate))?.id === record.id);
  if (!name) fail(2, "notQueued", `Message ${record.id} is no longer in the queue; nothing was typed.`, { messageId: record.id });
  const typed = typeQueuedLines(program, record.target!, target, [name], deliveryReminder(target));
  if (!typed) fail(3, "notTyped", `tmux could not type into pane ${target.paneID}; the message waits again.`, { messageId: record.id });
  noteDelivery(program, record.target!, target.paneID, { queued: deliveryState(program, record.target!).queued || 0, delivered: 1 }, Date.now());
  supervisorLogTo(program, `delivered message ${record.id} now, as asked, into ${target.paneID}`);
  return { deliveredNow: true };
}

// Coordinators. Any agent can become one (`agent promote`), take over another's workers
// (`--take-over`), and take on an agent that already runs as its worker (`agent adopt`).
