// @ts-nocheck
// Which record an agent's own commands write to (threads rework, step 2): a coordinator's is its
// program's, a thread's agent's its task's. The CLI is the only writer of records.
import { recordedCoordinatorProgram } from "./program.js";
import { recordDir } from "./record.js";

export function ownRecordDir(record) {
  if (record.role === "coordinator") {
    const program = recordedCoordinatorProgram(record);
    return program ? recordDir(program) : undefined;
  }
  if (record.task && record.program) return recordDir(record.program, record.task);
  return undefined;
}

// A thread's record by its program and task, or the coordinator's without a task.
export function threadRecordDir(program, task) {
  return recordDir(program, task || undefined);
}
