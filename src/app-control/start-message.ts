// A new project's start message: the coordinator's first post, which says what it does (Peter,
// 2026-12-23). The text is fixed, so it is there at once, costs nothing and needs no agent that is
// logged in; it is a post in the record like any other, so every client shows it, once.
import fs from "node:fs";
import path from "node:path";
import { programMeta } from "./program.js";
import { appendEntry, CONVERSATION_FILE, recordDir, withRecordLock } from "./record.js";

const WHAT = "Tell me what you want done, and I split it into threads where agents do the work, several at once when possible. I follow them, check the results and tell you when something is done or needs your decision. You can also write directly in a thread.";
const ASK = "What do you want to start with?";

/** What program.json's `startMessage` says: the project was made without a goal, so the message
 *  asks for one, or with one, which stands right under it. A project without it gets none. */
export type StartMessage = "ask" | "goal";

export function startMessageText(kind: StartMessage): string {
  return kind === "goal" ? WHAT : `${WHAT}\n\n${ASK}`;
}

/** Puts the start message first in the record of a project made with one. Whoever opens the record
 *  first does it (its page, or the goal on its way in); a record that has begun is left alone. */
export function ensureStartMessage(program: string): void {
  const dir = recordDir(program);
  const begun = () => fs.existsSync(path.join(dir, CONVERSATION_FILE));
  if (begun()) return;
  const kind = programMeta(program)?.startMessage;
  if (kind !== "ask" && kind !== "goal") return;
  // A lock of its own: appendEntry takes the record's.
  withRecordLock(dir, () => { if (!begun()) appendEntry(dir, { kind: "post", text: startMessageText(kind) }); }, { name: "start-message.lock" });
}
