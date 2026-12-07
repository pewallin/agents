// @ts-nocheck
// agents quiet (`agents quiet`, the MCP tool quiet): the coordinator ends the turn it is in without a
// word to the user. Every turn of a coordinator ends with its answer or this. A quiet turn is
// never shown on its page and never notifies, whatever its last message says, and the wake that
// began it is not shown either.
//
// The mark waits in <program>/.run/quiet.json until the turn ends; the coordinator's ACP view host
// takes it with the turn (thread.jsonl `quiet: true`). A notify mark of the same turn goes.

import { requestID } from "./app-socket.js";
import { markTurnQuiet } from "./conversation.js";
import { fail } from "./output.js";
import { ownCoordinationRecord, recordedCoordinatorProgram } from "./program.js";

export async function runAgentQuiet(command) {
  const record = ownCoordinationRecord(command.params, "agents quiet");
  if (record.role !== "coordinator") {
    fail(2, "notCoordinator", "Only a coordinator ends a turn quiet. A thread ends its turn with its answer to the user.");
  }
  const program = recordedCoordinatorProgram(record);
  if (!program) fail(2, "noProgram", "This coordinator has no project yet.");
  const mark = markTurnQuiet(program);
  return {
    id: requestID("cli"),
    ok: true,
    result: {
      program,
      quiet: mark,
      next: "This turn a wake began ends without a word to the user: nothing of it shows and nobody is notified. End it now, with no text. A turn the user's own message began always shows its answer.",
    },
  };
}
