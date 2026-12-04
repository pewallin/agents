// @ts-nocheck
// agent post (`agents post`, the MCP tool post): what the user reads, short and in their language,
// on the page of the thread or coordinator that posts it (threads rework, M2). A turn that posts
// nothing shows only its work line. `--notify waiting|done|failed` asks the app to notify the user
// of the post (a coordinator's choice; a thread's post notifies only through its coordinator).
// `--status "<short status>"` is where the thread stands after the post, a few plain words: its row
// in Threads, Needs you and ⌘K shows it under the title, never the post itself.
//
// Anything the user must decide on, or that changes what they get, goes in a post, never only in a
// report (`agents report`, for the coordinator).
import { requestID } from "./app-socket.js";
import { fail } from "./output.js";
import { ownCoordinationRecord } from "./program.js";
import { ownRecordDir } from "./own-record.js";
import { appendEntry, plainLine } from "./record.js";

export const POST_NOTIFY = ["waiting", "done", "failed"];

/** A post's text as the agent meant it: an agent that escapes its line breaks for the shell
 *  (Kiro writes `agent post "A\n\nB"`) gets paragraphs, not a literal "\n". Only a text with no
 *  line break of its own is taken so. */
export function postText(value) {
  const text = String(value || "").trim();
  return !text.includes("\n") && /\\n/.test(text) ? text.replace(/(?:\\r)?\\n/g, "\n").replace(/\\t/g, "\t").trim() : text;
}

export function runAgentPost(command) {
  const record = ownCoordinationRecord(command.params, "agent post");
  const dir = ownRecordDir(record);
  if (!dir) fail(2, "notInProject", "Only a project's coordinator and its threads post; this agent is neither.");
  const text = postText(command.text);
  if (!text) fail(64, "usage", "agent post needs what the user reads, in their language: agent post \"<text>\" [--notify waiting|done|failed].");
  const notify = command.params.notify === undefined ? undefined : String(command.params.notify).toLowerCase();
  if (notify !== undefined && !POST_NOTIFY.includes(notify)) fail(64, "usage", `agent post --notify is ${POST_NOTIFY.join(", ")}.`);
  if (command.params.status === true) fail(64, "usage", "agent post --status needs the status: --status \"<where the thread stands, a few words>\".");
  const status = command.params.status === undefined ? "" : plainLine(postText(command.params.status));
  const entry = appendEntry(dir, { kind: "post", text, ...(notify ? { notify } : {}), ...(status ? { status } : {}) });
  return { id: requestID("cli"), ok: true, result: { post: entry.id, at: entry.at, ...(notify ? { notify } : {}), ...(status ? { status } : {}) } };
}
