// A thread's live list of steps (Projects and Threads; Peter, 2026-11-29): an agent whose harness
// keeps no todo list of its own sets it here, whole each time, and the thread's page shows it above
// its field and changes it in place. An agent with a list of its own keeps that one.
import { requestID } from "./app-socket.js";
import { fail } from "./output.js";
import { ownCoordinationRecord } from "./program.js";
import { threadPlan } from "./threads.js";
import { recordDir, writeSteps } from "./record.js";
import { readPlanFile, stepsFromList, threadStepsPath, writePlanFile } from "../acp-plan.js";
import type { CommandOf, CommandParams } from "./types.js";

const STEPS_USAGE = "agents steps needs the whole list, one argument per step: agents steps \"<step>\" \"<step>\" ... --done <how many are done>; --done <how many> alone for the list you set; or --clear.";

/** The steps to set: those given, or with only --done the list the thread set before (an agent
 *  that moved on wrote `agents steps --done 5` and was refused, Peter's work Mac 2026-12-18). */
export function listedSteps(file: string, given: string[], params: CommandParams) {
  if (params.clear) return [];
  if (given.length > 0) return given;
  const earlier = params.done !== undefined ? readPlanFile(file)?.steps.map((step) => step.text) ?? [] : [];
  if (earlier.length === 0) fail(64, "usage", STEPS_USAGE);
  return earlier;
}

/** How many of the steps are done: a whole number, at most all of them. */
export function stepsDone(value: unknown, total: number) {
  if (value === undefined) return 0;
  const done = Number(value);
  if (value === true || !Number.isInteger(done) || done < 0 || done > total) fail(64, "usage", `--done is how many of the ${total} steps are done: 0 to ${total}.`);
  return done;
}

export function runAgentSteps(command: CommandOf<"agent-steps">) {
  const record = ownCoordinationRecord(command.params, "agents steps");
  if (record.role !== "worker" || !record.task || !record.program) fail(2, "notThread", "Only a thread of a project has steps.");
  if (threadPlan(record.paneID)) fail(2, "ownList", "Your own todo list already shows in the thread; keep that one up to date instead.");
  const texts = listedSteps(threadStepsPath(record.program, record.task), command.steps, command.params);
  const steps = stepsFromList(texts, stepsDone(command.params.clear ? undefined : command.params.done, texts.length));
  writePlanFile(threadStepsPath(record.program, record.task), steps);
  writeSteps(recordDir(record.program, record.task), steps.map(({ text }) => text), steps.filter(({ status }) => status === "completed").length);
  return { id: requestID("cli"), ok: true, result: { task: record.task, steps: steps.map(({ text, status }) => ({ text, status })) } };
}
