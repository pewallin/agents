// The user's reaction to a post: an emoji under it, one for each post, pressed again to take it
// back (`agents project react <task|coordinator> <post> <emoji>|--off --from user --program <dir>`,
// the app's alone). Its agent is told which post and which emoji:
// - 👍 or 👎 on a post that asks the user something in words is their answer, and starts its agent;
//   it waits a few seconds first, so a change of mind costs nothing.
// - Any other rides with the next line its agent gets, and never starts a turn.
// A question with choices is answered by its choices: 👍 there is a press on the page (asked.ts).
import path from "node:path";
import fs from "node:fs";
import { requestID } from "./app-socket.js";
import { recordAddress, runningSubagent } from "./home.js";
import { enqueueRider, takeBack } from "./messages.js";
import { fail } from "./output.js";
import { runTMux } from "./panes.js";
import { readJSON, taskPaths } from "./program.js";
import { appendEntry, asksInWords, liveEntries, plainLine, reactionsOf, readRecord, recordDir, shownPosts } from "./record.js";
import { runnerOf } from "./runner-threads.js";
import { parseSentFrom, sentFromText, type SentFrom } from "./sent-from.js";
import { ensureSupervisor } from "./supervisor-control.js";
import { markUnresolved } from "./threads.js";
import type { TaskMeta } from "./types.js";
import { requireUserAct } from "./user-act.js";
import { TMuxUnanswered } from "../tmux-server.js";

/** How long an answer given with a reaction waits before it goes to its agent. */
export const REACTION_HOLD_MS = 4000;
/** How much of the post its agent is told, to know which it is. */
const EXCERPT = 200;

/** One emoji: what the user's keyboard or picker gives as one sign, never words. */
export function isEmoji(text: string): boolean {
  return [...new Intl.Segmenter().segment(text)].length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(text);
}

interface Reacts { cid?: string; sentFrom?: SentFrom; supervise?: (program: string) => unknown; address?: (program: string, task: string | undefined) => string; now?: number }

/** Where a line for a record's agent waits: for the one that runs, else for the next. */
function addressFor(program: string, task: string | undefined): string {
  try {
    const running = runningSubagent(program, task);
    return (running && runTMux(["show-options", "-p", "-v", "-t", running.pane, "@agents_uuid"])) || recordAddress(task);
  } catch (error) {
    if (error instanceof TMuxUnanswered) return recordAddress(task);
    throw error;
  }
}

export function react(program: string, task: string | undefined, postID: string, emoji: string | undefined, { cid, sentFrom, supervise = ensureSupervisor, address = addressFor, now = Date.now() }: Reacts = {}) {
  const dir = recordDir(program, task);
  if (task && !fs.existsSync(dir)) fail(2, "unknownThread", `No thread '${task}' in ${program}.`);
  if (runnerOf(program, task)) fail(2, "onRunner", "A thread on another computer takes no reactions yet: write to it instead.");
  const entries = readRecord(dir);
  if (cid && entries.some((entry) => "cid" in entry && entry.cid === cid)) return { already: true };
  const live = liveEntries(entries);
  const post = shownPosts(live).find((entry) => entry.id === postID);
  if (!post) fail(2, "unknownPost", "That message is not there any more.");
  const before = reactionsOf(live).get(postID);
  if (before?.emoji === emoji) return { already: true };
  // Before the reaction is written: what it asked as the user saw it.
  const asks = (each: string | undefined) => (each === "👍" || each === "👎") && asksInWords(live.filter((entry) => entry.kind !== "reaction" || entry.post !== postID)) !== undefined
    && asksInWords([post]) !== undefined && !live.slice(live.findIndex((entry) => entry.id === postID) + 1).some((entry) => (entry.kind === "message" && entry.from === "user") || entry.kind === "answer");
  const entry = appendEntry(dir, { kind: "reaction", post: postID, ...(emoji ? { emoji } : {}), ...(cid ? { cid } : {}), ...(sentFrom ? { sentFrom } : {}) });
  // What its agent has not got yet is as if it never was.
  const to = address(program, task);
  const heard = before?.emoji !== undefined && ![to, recordAddress(task)].some((uuid) => takeBack(program, uuid, before.id));
  const said = post.text.length > EXCERPT * 4 ? post.text.slice(0, EXCERPT * 4) : post.text;
  const on = `on "${plainLine(said).replace(/\s+/g, " ").trim().slice(0, EXCERPT)}"`;
  const line = emoji ? `${emoji} ${heard ? `(was ${before!.emoji}) ` : ""}${on}` : heard ? `The user took back ${before!.emoji} ${on}` : undefined;
  // Its agent acts on an answer: it hears at once that it was one, or no longer is.
  const wakes = asks(emoji) || (heard && asks(before!.emoji));
  // An answer opens a resolved thread, as the user's words do (record-send.ts).
  if (wakes && task && readJSON<TaskMeta>(taskPaths(program, task).meta, {}).resolved) markUnresolved(program, task);
  if (line) {
    enqueueRider(program, to, line, line, entry.id, { kind: "reaction", from: "user", thread: task, replyTo: postID, sentFrom: sentFromText(sentFrom) }, wakes ? { due: now + REACTION_HOLD_MS } : {});
    if (wakes) supervise(program);
  }
  return { reaction: entry.id, ...(line ? { told: wakes ? "soon" : "next" } : {}) };
}

export async function runRecordReact(args: string[]) {
  const words = [...args];
  const flag = (name: string) => { const at = words.indexOf(`--${name}`); if (at < 0) return undefined; const value = words[at + 1]; words.splice(at, 2); return value; };
  const program = flag("program"), from = flag("from"), cid = flag("cid"), sentFrom = parseSentFrom(flag("sent-from"));
  const off = words.includes("--off");
  const [task, post, emoji] = words.filter((word) => word !== "--json" && word !== "--off");
  const usage = "agents project react <task|coordinator> <post> <emoji>|--off --from user --program <dir>";
  if (!program || from !== "user" || !task || !post || Boolean(emoji) === off) fail(64, "usage", usage);
  if (emoji && !isEmoji(emoji)) fail(64, "usage", "A reaction is one emoji.");
  await requireUserAct();
  return { id: requestID("cli"), ok: true, result: react(path.resolve(program!), task === "coordinator" ? undefined : task, post, off ? undefined : emoji, { ...(cid ? { cid } : {}), ...(sentFrom ? { sentFrom } : {}) }) };
}
