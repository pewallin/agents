// `agents send --forward <id>`: a coordinator passes the user's own message from the project chat on
// to a thread (Peter, 2026-12-06: "Peter (ordagrant): …" bubbles read as the coordinator retelling
// him). The CLI copies the words from the coordinator's record by the message's id, never from what
// the coordinator types, so the thread's page can show them as the user's, by name, and the agent
// reads them word for word with whatever the coordinator adds. What the agent got stays one click
// away on the page.
import { spawnSync } from "node:child_process";
import os from "node:os";
import { fail } from "./output.js";
import { sentFromText } from "./sent-from.js";
import { liveEntries, readRecord, recordDir, type ForwardedMessage, type RecordEntry } from "./record.js";

let cachedName: string | undefined;

/** The user's first name as the Mac knows it (`id -F`: "Peter Wallin" → "Peter"), else none. */
export function userFirstName() {
  if (cachedName !== undefined) return cachedName || undefined;
  let full = "";
  try {
    if (process.platform === "darwin") full = spawnSync("id", ["-F"], { encoding: "utf8", timeout: 2000 }).stdout?.trim() || "";
  } catch { /* none */ }
  if (!full) {
    try { full = os.userInfo().username || ""; } catch { /* none */ }
    full = full ? full[0].toUpperCase() + full.slice(1) : "";
  }
  cachedName = full.split(/\s+/)[0] || "";
  return cachedName || undefined;
}

/** An entry that may hold the user's own words. */
type UsersEntry = Extract<RecordEntry, { kind: "message" | "answer" }>;

/** The user's message in the project chat (the coordinator's record), or on the page of `task`, with
 *  id `id` ("last": their latest): a message they wrote, or their answer to a question there. */
export function forwardedMessage(program: string, id: string, name = userFirstName(), task?: string): ForwardedMessage {
  if (!program) fail(2, "noProgram", "agents send --forward passes on a message of the project's chat; this pane belongs to no project. Nothing was sent.");
  const theirs = (candidate: RecordEntry | undefined): candidate is UsersEntry => Boolean(candidate && ((candidate.kind === "message" && candidate.from === "user") || candidate.kind === "answer") && (candidate.text || candidate.files?.length));
  const find = (of: string | undefined) => {
    const entries = liveEntries(readRecord(recordDir(program, of)));
    return id === "last" ? entries.filter(theirs).at(-1) : entries.find((candidate) => theirs(candidate) && (candidate.id === id || candidate.cid === id));
  };
  // A thread passes on what they wrote on its own page, or a message of the chat it was given by id.
  const entry = find(task) ?? (task && id !== "last" ? find(undefined) : undefined);
  if (!theirs(entry)) fail(2, "messageUnavailable", `No message of the user's ${task ? "on your page or " : ""}in the project chat has id ${id}; nothing was sent. --forward takes the id="m-…" of the line that brought their message, or last.`, { messageId: id });
  return {
    id: entry.id,
    at: entry.at,
    text: entry.text ?? "",
    ...(name ? { name } : {}),
    ...(entry.files?.length ? { files: entry.files } : {}),
    ...(entry.sentFrom ? { sentFrom: entry.sentFrom } : {}),
  };
}

/** What the agent gets: the user's words as they wrote them (their files as `@<path>` lines), each
 *  message in turn, then what the coordinator adds. */
export function forwardText(forwarded: ForwardedMessage | ForwardedMessage[], added: string | undefined, { from = "the project chat", adds = "Your coordinator adds" } = {}) {
  const words = ([] as ForwardedMessage[]).concat(forwarded).map((message) => {
    const who = message.name ? `${message.name} (the user)` : "the user";
    const place = sentFromText(message.sentFrom);
    return [
      `Forwarded from ${from}${place ? ` (sent-from="${place}")` : ""}: ${who} wrote this, word for word:`,
      message.text,
      ...(message.files ?? []).map((file) => `@${file}`),
    ].filter(Boolean).join("\n");
  }).join("\n\n");
  const more = String(added || "").trim();
  return more ? `${words}\n\n${adds}:\n${more}` : words;
}
