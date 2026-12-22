// agents language <name> (`agents language <name>`): the coordinator sets the language the
// user writes in, the first time they write and whenever they change it. The project keeps it
// (program.json `language`); every envelope's reminder repeats it and spawns default to it.

import { requestID } from "./app-socket.js";
import { fail } from "./output.js";
import { oneLine } from "./processes.js";
import { ownCoordinationRecord, recordedCoordinatorProgram, setProgramLanguage } from "./program.js";
import type { CommandOf } from "./types.js";

export async function runAgentLanguage(command: CommandOf<"agent-language">) {
  const record = ownCoordinationRecord(command.params, "agents language");
  if (record.role !== "coordinator") {
    fail(2, "notCoordinator", "Only the coordinator sets the project's language; a thread talks to the user in the language its brief names.");
  }
  const program = recordedCoordinatorProgram(record);
  if (!program) fail(2, "noProgram", "This coordinator has no project yet.");
  const language = oneLine(command.language, 40);
  if (!language) fail(64, "usage", "agents language needs the user's language, e.g. agent language Swedish.");
  setProgramLanguage(program, language);
  return {
    id: requestID("cli"),
    ok: true,
    result: { program, language, next: `Write to the user in ${language}; new threads get it as their language.` },
  };
}
