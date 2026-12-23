// What threads and projects ask each other (peers.ts): each question is an exchange, kept with the
// project that was asked, <program>/.run/exchanges/<id>.json, under the id of the line that asks it.
// Its answers carry that id, so both pages draw one line for it, and `agents send --reply-to <id>`
// finds whoever asked, in whatever project. Not among the questions of questions.ts: those are a
// thread's to its coordinator or the user, and stand on its row; a thread that asks another waits
// on nobody the user sees.
// A blocking `agents ask` leaves <id>.wait beside it, claimed by the answer as questions.ts says.

import fs from "node:fs";
import path from "node:path";
import { pruneMessages } from "./messages.js";
import { readJSON, writeFileAtomic } from "./program.js";
import { liveEntries, readRecord, recordDir } from "./record.js";
import { processAlive } from "./supervisor-control.js";

/** A thread, or without a task the project's coordinator. */
export interface PeerEnd { program: string; task?: string }

export interface Exchange {
  id: string;
  at: string;
  from: PeerEnd;
  to: PeerEnd;
  text: string;
  answers?: Array<{ id: string; at: string; text: string; from: string; /** Handed to the ask that still waited. */ waited?: boolean }>;
}

/** How many questions two threads, or two projects, may ask each other without a word from the user. */
export const ASKS_WITHOUT_USER = 3;
/** How many answers to one question wake its asker; more ride along with its next turn. */
export const ANSWERS_THAT_WAKE = 3;

export function exchangesDirectory(program: string) {
  return path.join(program, ".run", "exchanges");
}

const exchangeFile = (program: string, id: string) => path.join(exchangesDirectory(program), `${id}.json`);
const waitFile = (program: string, id: string) => path.join(exchangesDirectory(program), `${id}.wait`);

/** An exchange, from the project that was asked. */
export function readExchange(program: string, id: string) {
  return readJSON<Exchange | undefined>(exchangeFile(program, id), undefined);
}

export function writeExchange(exchange: Exchange) {
  fs.mkdirSync(exchangesDirectory(exchange.to.program), { recursive: true });
  pruneMessages(exchangesDirectory(exchange.to.program));
  writeFileAtomic(exchangeFile(exchange.to.program, exchange.id), `${JSON.stringify(exchange, null, 2)}\n`);
  return exchange;
}

export function dropExchange(exchange: Exchange) {
  fs.rmSync(exchangeFile(exchange.to.program, exchange.id), { force: true });
  fs.rmSync(waitFile(exchange.to.program, exchange.id), { force: true });
}

/** The ask that waits on its answer in this process, until `until` (ms). */
export function waitOnExchange(exchange: Exchange, until: number) {
  writeFileAtomic(waitFile(exchange.to.program, exchange.id), `${JSON.stringify({ pid: process.pid, until })}\n`);
}

/** Takes the wait: by the ask that gives up, or the answer that comes. Only one of them gets it. */
export function takeWait(exchange: Exchange): { pid?: number; until?: number } | undefined {
  const file = waitFile(exchange.to.program, exchange.id);
  const taken = `${file}.taken`;
  try { fs.renameSync(file, taken); } catch { return undefined; }
  const wait = readJSON<{ pid?: number; until?: number }>(taken, {});
  fs.rmSync(taken, { force: true });
  return wait;
}

/** For an answer: whether it took the claim of an ask that still waits. */
export function claimWait(exchange: Exchange) {
  const wait = takeWait(exchange);
  return Boolean(wait && processAlive(wait.pid as number) && Number(wait.until) > Date.now());
}

function exchangesOf(program: string): Exchange[] {
  let names: string[] = [];
  try { names = fs.readdirSync(exchangesDirectory(program)).filter((name) => name.endsWith(".json")); } catch { return []; }
  return names.flatMap((name) => readJSON<Exchange | undefined>(path.join(exchangesDirectory(program), name), undefined) ?? []);
}

/** When the user last wrote or answered on a record: on its page, or in its agent's terminal. */
function userWroteAt(program: string, task: string | undefined) {
  return liveEntries(readRecord(recordDir(program, task))).findLast((entry) => (entry.kind === "message" && entry.from === "user")
    || (entry.kind === "answer" && entry.choice !== "closed") || (entry.kind === "turn" && entry.phase === "start" && entry.typedThere))?.at ?? "";
}

function tasksOf(program: string) {
  try { return fs.readdirSync(path.join(program, "tasks")); } catch { return []; }
}

/**
 * How many questions the two ends have asked each other since the user last wrote in either: two
 * projects count as wholes, two threads of one project as themselves. Agents that ask on without
 * them would spend for nothing, so asks stop at ASKS_WITHOUT_USER.
 */
export function asksWithoutUser(from: PeerEnd, to: PeerEnd) {
  const across = from.program !== to.program;
  const key = (a: PeerEnd, b: PeerEnd) => (across ? [a.program, b.program] : [a.task ?? "", b.task ?? ""]).sort().join("\n");
  const pair = key(from, to);
  const asked = (across ? [...exchangesOf(from.program), ...exchangesOf(to.program)] : exchangesOf(from.program))
    .filter((exchange) => (exchange.from.program !== exchange.to.program) === across && key(exchange.from, exchange.to) === pair);
  // Their records are read only once it matters.
  if (asked.length < ASKS_WITHOUT_USER) return asked.length;
  const wrote = across
    ? [from.program, to.program].flatMap((program) => [userWroteAt(program, undefined), ...tasksOf(program).map((task) => userWroteAt(program, task))])
    : [userWroteAt(from.program, from.task), userWroteAt(to.program, to.task)];
  const since = wrote.sort().at(-1) ?? "";
  return asked.filter((exchange) => exchange.at > since).length;
}
