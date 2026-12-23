// What becomes of the lines the supervisor gave to agents (supervisor.ts), once a tick: taken once
// the agent works on them, put back where it refused them, told of where nothing shows either.

import { NOTIFY_OPTION, notifyOptionValue } from "./conversation.js";
import { HOOK_STATES, screenState, updateMessageRecord } from "./delivery.js";
import { recordOfAddress } from "./home.js";
import { enqueueMessage, wakeSummary } from "./messages.js";
import { readRuns, recordDir } from "./record.js";
import { localPaneRef, runTMux, setPaneOptionIfThere } from "./panes.js";
import { AT_PROMPT_STATES } from "./processes.js";
import { notifyApp, writeFileAtomic } from "./program.js";
import { hostsSession } from "./spawn-support.js";
import { processAlive } from "./supervisor-control.js";
import { appInputState, userIsWriting } from "./user-input.js";
import { supervisorLog, type SupervisorTick } from "./supervisor-tick.js";
import { COORDINATOR_NOT_TAKEN, dropGoal, dropSent, noteGoalRefused, notTakenLine, requeue, sentLines, sessionHas, showsMark, takenMs, takenState, TYPING_MS, type SentLine } from "./taken.js";
import type { PaneRecord } from "./types.js";

// When a line still in a prompt gets its Enter once more.
export const ENTER_AGAIN_MS = 8000;

/** Follows every line given to an agent of the program. How many there were. */
export async function followSentLines(tick: SupervisorTick) {
  const lines = sentLines(tick.program);
  for (const { uuid, file, sent } of lines) {
    if (!sent || !Array.isArray(sent.queued)) dropSent(file);
    else await followSentLine(tick, uuid, file, sent);
  }
  return lines.length;
}

function mark(program: string, sent: Pick<SentLine, "queued">, state: string, detail: string) {
  for (const item of sent.queued) updateMessageRecord(program, item.entry?.id, state, detail);
}

async function followSentLine(tick: SupervisorTick, uuid: string, file: string, sent: SentLine) {
  const { program, now, records, statuses, statusOf, panes } = tick;
  // Another process types it now (a message given at once, `agents delivery --deliver-now`).
  if (sent.typist && sent.typist !== process.pid && now - sent.at < TYPING_MS && processAlive(sent.typist)) return;
  const record = records.find(candidate => candidate.uuid === uuid);
  if (!record || record.dead) {
    // A record's line goes back to its queue, and from there to the subagent that runs it next.
    const home = recordOfAddress(program, uuid);
    const run = home && readRuns(recordDir(program, home.task)).find(candidate => candidate.uuid === uuid);
    if (sessionHas(sent, run)) mark(program, sent, "begun", "its agent had it before it went");
    else if (home) {
      requeue(program, uuid, sent, { always: true });
      mark(program, sent, "queued", "its agent went before it took it; the next one gets it");
    } else mark(program, sent, "undelivered", "its agent's pane went away before it was taken");
    dropSent(file);
    return;
  }
  const status = statusOf(record.paneID);
  const screen = panes.get(record.paneID)?.text;
  // Seen once is seen: a long answer soon takes it off the screen.
  if ((sent.fresh || sent.typist) && !sent.seen && showsMark(screen, sent.mark)) {
    sent.seen = true;
    writeFileAtomic(file, `${JSON.stringify(sent)}\n`);
  }
  const hook = statuses.get(record.paneID)?.status;
  const taken = takenState(sent, { status, hook: HOOK_STATES.has(hook) ? hook : undefined, screen });
  if (taken === "taken" || taken === "unknown") {
    if (taken === "taken") {
      mark(program, sent, "begun", "its agent works on it");
      const pane = panes.get(record.paneID);
      if (pane) pane.begunAt = now;
    }
    // An agent nothing is known of has it, unless it stands at a question.
    if (taken === "taken" || !["attention", "question"].includes(status!)) dropGoal(program, sent.queued.map(item => item.entry?.id));
    dropSent(file);
    return;
  }
  if (taken === "waiting" && await pressEnterAgain(tick, record, file, sent)) return;
  let over = sent.queued;
  if (taken === "refused") {
    over = requeue(program, uuid, sent);
    if (over.length < sent.queued.length) {
      mark(program, { queued: sent.queued.filter(item => !over.some(({ name }) => name === item.name)) }, "queued", sent.typist ? "the CLI typing it stopped before it was in; it is sent again" : "its agent refused it; it is sent again");
      supervisorLog(sent.typist ? `a line for ${record.paneID} is sent again: whoever typed it stopped midway` : `${record.paneID} refused a line; it is sent again`);
    }
    if (over.length === 0) {
      dropSent(file);
      return;
    }
  }
  if (taken === "waiting" && now - sent.at < takenMs()) return;
  if (taken === "refused") noteGoalRefused(program, over.map(item => item.entry?.id));
  mark(program, { queued: over }, "notTaken", taken === "refused" ? "its agent refused it three times" : "nothing shows that its agent began on it");
  dropSent(file);
  tellNotTaken(tick, record, taken === "refused");
}

/** The line may still lie in the prompt: Enter once more, unless the user writes there. */
async function pressEnterAgain({ now, statusOf, panes }: SupervisorTick, record: PaneRecord, file: string, sent: SentLine) {
  const screen = panes.get(record.paneID)?.text;
  if (sent.promptId || sent.entered || now - sent.at < ENTER_AGAIN_MS || now - sent.at >= takenMs()) return false;
  if (!String(screen || "").trim().split("\n").slice(-6).some(text => text.includes("<agents-event"))) return false;
  if (!AT_PROMPT_STATES.has(statusOf(record.paneID)) || screenState(screen) === "choice") return false;
  if (hostsSession(record.paneID) || userIsWriting(await appInputState(record.paneID))) return false;
  runTMux(["send-keys", "-t", record.paneID, "Enter"]);
  writeFileAtomic(file, `${JSON.stringify({ ...sent, entered: true })}\n`);
  supervisorLog(`pressed Enter again in ${record.paneID}: its agent has not begun on a line`);
  return true;
}

/** Nobody began on a line: the user hears it of the coordinator's, the coordinator of a thread's. */
function tellNotTaken({ program, now, workers }: SupervisorTick, record: PaneRecord, refused: boolean) {
  supervisorLog(`${record.task || "the coordinator"} in ${record.paneID} has not taken a line`);
  const tracked = workers.get(record.uuid);
  if (tracked) tracked.notTakenAt = now;
  if (record.role === "coordinator" && !record.task) {
    const notice = notifyOptionValue(undefined, new Date(now).toISOString(), { text: COORDINATOR_NOT_TAKEN, why: "waiting" });
    if (setPaneOptionIfThere(localPaneRef(record.paneID), NOTIFY_OPTION, notice)) notifyApp(record.sessionName);
  } else if (record.task && record.parent) {
    enqueueMessage(program, record.parent, notTakenLine(record.task, refused), wakeSummary(record.task, "not-taken"), undefined, { event: { kind: "wake", thread: record.task } });
  }
}
