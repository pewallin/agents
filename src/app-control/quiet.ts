// agents quiet (`agents quiet`, the MCP tool quiet): the coordinator, or a thread, ends the turn it
// is in without a word to the user. Every turn of a coordinator ends with its answer or this. A quiet turn is
// never shown on its page and never notifies, whatever its last message says, and the wake that
// began it is not shown either.
//
// The mark waits in <program>/.run/quiet.json until the turn ends; the coordinator's ACP view host
// takes it with the turn (thread.jsonl `quiet: true`). A notify mark of the same turn goes.

import { requestID } from "./app-socket.js";
import { markTurnQuiet } from "./conversation.js";
import { fail } from "./output.js";
import { ownCoordinationRecord, recordedCoordinatorProgram } from "./program.js";
import { ownRecordDir } from "./own-record.js";
import type { CommandOf } from "./types.js";

// A thread ends a turn quiet too, when it has nothing for the user: one its coordinator's message
// began ("stop, post nothing") or a note from the CLI. Refused, it was asked to post after every
// such turn and posted against its coordinator's word (Peter's work Mac, 2026-12-08). As for the
// coordinator, a turn the user's own message began always shows its answer: its host keeps the
// mark only for a turn something else began, and asks for the post otherwise.
export async function runAgentQuiet(command: CommandOf<"agent-quiet">) {
  const record = ownCoordinationRecord(command.params, "agents quiet");
  if (record.role !== "coordinator") {
    const dir = ownRecordDir(record);
    if (!dir) fail(2, "notThread", "Only a project's coordinator or one of its threads ends a turn quiet.");
    const mark = markTurnQuiet(dir);
    return {
      id: requestID("cli"),
      ok: true,
      result: {
        task: record.task,
        quiet: mark,
        next: "This turn ends without a post: you are not asked to post after it. End it now with only \"·\" (hidden; an empty end makes some agents ask again for text). A turn the user's own message began still wants your answer to them: post it.",
      },
    };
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
      next: "This turn a wake began ends without a word to the user: nothing of it shows and nobody is notified. End it now with only \"·\" (hidden; an empty end makes some agents ask again for text). A turn the user's own message began always shows its answer.",
    },
  };
}
