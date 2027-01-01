// agents post (`agents post`, the MCP tool post): what the user reads, short and in their language,
// on the page of the thread or coordinator that posts it (threads rework, M2). A turn that posts
// nothing shows only its work line. `--notify waiting|done|failed` asks the app to notify the user
// of the post (a coordinator's choice; a thread's post notifies only through its coordinator).
// `--status "<short status>"` is where the thread stands after the post, a few plain words: its row
// in Threads, Needs you and ⌘K shows it under the title, never the post itself.
//
// Anything the user must decide on, or that changes what they get, goes in a post, never only in a
// report (`agents report`, for the coordinator).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { requestID } from "./app-socket.js";
import { fail } from "./output.js";
import { ownCoordinationRecord } from "./program.js";
import { ownRecordDir } from "./own-record.js";
import { taskRows } from "./briefs.js";
import { appendEntry, asksInWords, liveEntries, openCard, plainLine, readRecord, type NotifyReason } from "./record.js";
import { enqueueThreadNote } from "./messages.js";
import { COORDINATOR_ADDRESS } from "./home.js";
import { ensureSupervisor } from "./supervisor-control.js";
import type { CommandOf } from "./types.js";

export const POST_NOTIFY = ["waiting", "done", "failed"];

/** A post's text as the agent meant it: an agent that escapes its line breaks for the shell
 *  (Kiro writes `agents post "A\n\nB"`) gets paragraphs, not a literal "\n". Only a text with no
 *  line break of its own is taken so. */
export function postText(value: unknown) {
  const text = String(value || "").trim();
  return !text.includes("\n") && /\\n/.test(text) ? text.replace(/(?:\\r)?\\n/g, "\n").replace(/\\t/g, "\t").trim() : text;
}

/** The most an attachment may be: a plan or report, not a build artifact. */
export const ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024;

const attachedNames = (files: unknown) => ([] as unknown[]).concat(files || []).filter((file) => file !== undefined && file !== true).map(String);

/** What a post's or a question's entry keeps of the files its agent attached: the copies, and the
 *  file each was copied from. The copies of one file attached again and again have paths of their
 *  own; the page tells by the source that they are one file, and shows it once (filesOnce). */
export function attachedFiles(dir: string, files: unknown): { files?: string[]; sources?: string[] } {
  const copies = attachFiles(dir, files);
  if (copies.length === 0) return {};
  return { files: copies, sources: attachedNames(files).map((file) => fs.realpathSync(path.resolve(file))) };
}

/** Files a post carries (a plan, a report the user decides on, Peter 2026-12-04), or the user's
 *  message (a pasted screenshot): copied into the record as they are now, so it keeps what was
 *  shown when the files change later. Answers their paths in the record. */
export function attachFiles(dir: string, files: unknown, { maxBytes = ATTACHMENT_MAX_BYTES } = {}) {
  const list = attachedNames(files);
  if (list.length === 0) return [];
  const sources = list.map((file) => {
    const source = path.resolve(file);
    let stat;
    try { stat = fs.statSync(source); } catch { fail(2, "fileUnavailable", `Could not read ${file}: attach a file you wrote.`); }
    if (!stat.isFile()) fail(64, "usage", `${file} is not a file: attach a file (a plan, a report), not a folder.`);
    if (stat.size > maxBytes) fail(64, "usage", `${file} is too large to attach (${Math.round(stat.size / 1024)} KB, at most ${maxBytes / 1024 / 1024} MB)${maxBytes === ATTACHMENT_MAX_BYTES ? ": attach the plan or report, and link the rest" : ""}.`);
    return source;
  });
  const folder = path.join(dir, "files", `${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const used = new Set();
  return sources.map((source) => {
    let name = path.basename(source);
    for (let n = 2; used.has(name); n += 1) name = `${path.parse(path.basename(source)).name}-${n}${path.extname(source)}`;
    used.add(name);
    const copy = path.join(folder, name);
    // A clone where the disk can make one: a big file is copied at once and takes no more room.
    fs.copyFileSync(source, copy, fs.constants.COPYFILE_FICLONE);
    return copy;
  });
}

/** Told with the post itself, so it costs no turn: in this project's first month 32 questions came
 *  so, with nothing to press and nothing in Needs you (Peter, 2026-12-31). */
const ASKS_IN_WORDS = "This post asks the user something, and they can only answer it by writing. If they are to decide, ask it as a question: agents ask --user \"<question>\" --choice \"<label>: <what it means>\" ... (the ask tool's questions), and take it out of the post with agents edit.";

/** The thread a coordinator's post is about: the one it says, else the only one its text names by
 *  its title or its task. */
export function aboutThread(program: string, text: string, given: unknown, threads = threadTitles(program)): { task: string; title?: string } | undefined {
  const entry = ({ task, title }: { task: string; title?: string }) => ({ task, ...(title ? { title } : {}) });
  if (given !== undefined) {
    const name = String(given).trim();
    if (name.toLowerCase() === "none") return undefined;
    const found = threads.find(({ task }) => task === name) ?? threads.find(({ title }) => title?.toLowerCase() === name.toLowerCase());
    if (!found) fail(2, "unknownThread", `No thread '${name}' in this project: give its task as agents status shows it, or none.`);
    return entry(found!);
  }
  const plain = ` ${text.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/\s+/g, " ").toLowerCase()} `;
  const named = (name: string | undefined) => {
    const words = name?.replace(/\s+/g, " ").trim().toLowerCase();
    if (!words || words.length < 4) return false;
    for (let at = plain.indexOf(words); at >= 0; at = plain.indexOf(words, at + 1)) {
      if (!/[\p{L}\p{N}_-]/u.test(plain[at - 1]) && !/[\p{L}\p{N}_-]/u.test(plain[at + words.length])) return true;
    }
    return false;
  };
  // A task of one word ("menu") is a word like any other in the prose.
  const about = threads.filter(({ task, title }) => named(title) || (task.includes("-") && named(task)));
  return about.length === 1 ? entry(about[0]) : undefined;
}

const threadTitles = (program: string) => taskRows(program).map(({ task, meta }) => ({ task, title: typeof meta.title === "string" ? meta.title : undefined }));

export function runAgentPost(command: CommandOf<"agent-post">) {
  const record = ownCoordinationRecord(command.params, "agents post");
  const dir = ownRecordDir(record);
  if (!dir) fail(2, "notInProject", "Only a project's coordinator and its threads post; this agent is neither.");
  const text = postText(command.text);
  if (!text) fail(64, "usage", "agents post needs what the user reads, in their language: agent post \"<text>\" [--notify waiting|done|failed].");
  const notify = command.params.notify === undefined ? undefined : String(command.params.notify).toLowerCase();
  if (notify !== undefined && !POST_NOTIFY.includes(notify)) fail(64, "usage", `agents post --notify is ${POST_NOTIFY.join(", ")}.`);
  if (command.params.status === true) fail(64, "usage", "agents post --status needs the status: --status \"<where the thread stands, a few words>\".");
  const status = command.params.status === undefined ? "" : plainLine(postText(command.params.status));
  const about = record.role === "coordinator" ? aboutThread(dir, text, command.params.about) : undefined;
  if (!about && command.params.about !== undefined && record.role !== "coordinator") fail(64, "usage", "agents post --about is the coordinator's: a thread's posts are about that thread.");
  const attached = attachedFiles(dir, command.params.attach);
  const entry = appendEntry(dir, { kind: "post", text, ...(about ? { about } : {}), ...(notify ? { notify: notify as NotifyReason } : {}), ...(status ? { status } : {}), ...attached });
  // A thread's post is news its coordinator should know of (Peter, 2026-12-08), as a note that
  // goes in with its next line, or by itself a little later: never a turn of its own at once.
  if (record.task && record.program) {
    enqueueThreadNote(record.program, record.parent || COORDINATOR_ADDRESS, record.task, "post", status ? `${status}. ${text}` : text);
    ensureSupervisor(record.program);
  }
  return { id: requestID("cli"), ok: true, result: { post: entry.id, at: entry.at, ...(about ? { about: about.task } : {}), ...(notify ? { notify } : {}), ...(status ? { status } : {}), ...(attached.files ? { files: attached.files } : {}), ...(asksInWords([entry]) && openCard(liveEntries(readRecord(dir)))?.ask !== "question" ? { hint: ASKS_IN_WORDS } : {}) } };
}
