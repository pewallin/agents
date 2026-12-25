// `agents runner act <file>` (docs/runner.md): what a runner does in a thread for the project's
// user or coordinator, who asked for it on the computer that keeps the project: starts the thread's
// agent, or gives it what was said to it. The runner's own, vouched for by it (copy.ts runAct).
import fs from "node:fs";
import { allAllowed } from "../approvals/always.js";
import { cannotProve } from "../approvals/proof.js";
import { writeBrief } from "../app-control/briefs.js";
import { startSubagent } from "../app-control/home.js";
import { fail, outputResponse } from "../app-control/output.js";
import { localPaneRef, runTMux, setPaneOption } from "../app-control/panes.js";
import { readJSON } from "../app-control/program.js";
import { claimWaitingAsk, isUserQuestion, questionsByTask, writeQuestion } from "../app-control/questions.js";
import { deliverToRecord, enqueueStart, recordAgent } from "../app-control/record-send.js";
import { addEntries, liveEntries, openCard, readRecord, recordDir, type RecordEntry } from "../app-control/record.js";
import { ensureSupervisor } from "../app-control/supervisor-control.js";
import { requireUserAct } from "../app-control/user-act.js";

interface Work {
  program: string;
  task: string;
  start?: { prompt: string; language?: string; title?: string };
  entry?: Extract<RecordEntry, { kind: "message" | "answer" }>;
}

export async function runAct(file: string | undefined): Promise<never> {
  // The runner vouches for whoever has the project (approvals/rule.ts).
  await requireUserAct();
  const work = readJSON<Work | undefined>(file ?? "", undefined);
  if (!work?.program || !work.task) fail(64, "usage", "agents runner act is the runner's own.");
  const { program, task, start, entry } = work;
  if (start) startThread(program, task, start);
  if (entry) await deliver(program, task, entry);
  outputResponse({ id: "runner", ok: true, result: {} });
}

function startThread(program: string, task: string, { prompt, language, title }: NonNullable<Work["start"]>): void {
  writeBrief(program, task, [prompt, leaveHere(program)].filter(Boolean).join("\n\n"), { paneID: "", role: "coordinator", task: "" }, language);
  const command = recordAgent(program, task);
  const started = startSubagent(program, task, { command, agent: command.split(/\s+/)[0], start: "fresh", why: "its coordinator started it" });
  if (title) setPaneOption(localPaneRef(started.pane), "@agents_title", title);
  const uuid = runTMux(["show-options", "-p", "-v", "-t", started.pane, "@agents_uuid"]);
  if (uuid) enqueueStart(program, uuid, task);
  ensureSupervisor(program);
}

/** What a thread's agent is told of leave on this computer, where it differs from others: it cannot know that
 *  nobody can allow what it asks, nor that only the exact command is let through. */
export function leaveHere(program: string, { onlyNo = cannotProve() !== undefined, allowed = allAllowed() } = {}): string | undefined {
  const always = allowed.filter(({ roots, scope, rule }) => roots && rule.kind === "command" && !rule.with && scope === fs.realpathSync(program)).map(({ rule }) => `- ${rule.value}`);
  const lines = [
    onlyNo ? "On this computer nobody can allow what you ask leave to do, only refuse it. Do what you can without it, and say in a post what you could not do." : undefined,
    always.length ? `Always allowed here, only when run exactly so, each by itself and with nothing before or after it:\n${always.join("\n")}` : undefined,
  ].filter(Boolean);
  return lines.length ? lines.join("\n\n") : undefined;
}

async function deliver(program: string, task: string, entry: NonNullable<Work["entry"]>): Promise<void> {
  if (entry.kind === "answer") {
    // What its agent asked leave to do: its host reads the answer in the record.
    if (readRecord(recordDir(program, task)).some((each) => each.kind === "card" && each.ask === "permission" && each.card === entry.card)) { addEntries(recordDir(program, task), [entry]); return; }
    const open = openCard(liveEntries(readRecord(recordDir(program, task))));
    // What was picked on a card that is gone here (its agent went on without it) answers nothing more.
    if (entry.choice !== undefined && open?.card !== entry.card) { addEntries(recordDir(program, task), [entry]); return; }
    await deliverToRecord(program, task, entry.choice ?? entry.text ?? "", { entry, by: "project", sentFrom: entry.sentFrom, files: entry.files ?? [], steer: entry.steer });
    return;
  }
  // The coordinator answers a question of the thread's: an `agents ask` that still waits for it gets
  // it itself, in the turn that asked (send.ts does the same where both run on one computer).
  const asked = entry.from === "coordinator" ? (questionsByTask(program).get(task) ?? []).filter((question) => question.state === "open" && !isUserQuestion(question)) : [];
  const question = asked.length === 1 ? asked[0] : undefined;
  const answer = { messageId: entry.id, from: entry.who ?? "coordinator", text: entry.text, at: new Date().toISOString() };
  if (question?.blocking && claimWaitingAsk(program, question.id)) {
    addEntries(recordDir(program, task), [entry]);
    writeQuestion(program, { ...question, state: "answered", answer: { ...answer, via: "ask" } });
    return;
  }
  // Another agent's words, as `agents send` signs them on one computer.
  const who = entry.who ?? "another agent";
  const peer = entry.from === "agent" ? { id: entry.id, line: `From ${who}:\n${entry.text}`, summary: `Message from ${who}`, event: { kind: "message", from: "agent", thread: task }, entry: {}, why: `${who} wrote` } : undefined;
  await deliverToRecord(program, task, entry.text, { entry, by: "project", ...(peer ? { peer } : {}), sentFrom: entry.sentFrom, via: entry.via, from: entry.from, who: entry.who, files: entry.files ?? [], forwarded: entry.forwarded ?? [], steer: entry.steer });
  if (question) writeQuestion(program, { ...question, state: "answered", answer: { ...answer, via: "prompt" } });
}
