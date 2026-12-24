// What this computer's agents ask leave to do, as their records have it.
import fs from "node:fs";
import path from "node:path";
import { appendEntry, readRecord, readRuns, recordDir, type RecordEntry } from "../app-control/record.js";
import { threadTitle } from "../app-control/messages.js";
import { askWords } from "../permission-ask.js";

type Card = Extract<RecordEntry, { kind: "card" }>;
export interface Waiting { /** None for the coordinator. */ task?: string; title: string; dir: string; card: Card; options: string[]; question: string; detail: string }

/** What the agents of a project here wait to be allowed, the oldest first. */
export function waitingApprovals(program: string): Waiting[] {
  let tasks: string[] = [];
  try { tasks = fs.readdirSync(path.join(program, "tasks")); } catch { /* no threads yet */ }
  return [undefined, ...tasks].flatMap((task) => {
    const dir = recordDir(program, task);
    const record = readRecord(dir);
    const answered = new Set(record.flatMap((entry) => (entry.kind === "answer" ? [entry.card] : [])));
    const ended = new Set(readRuns(dir).filter((run) => run.endedAt).map((run) => run.id));
    return record.flatMap((entry): Waiting[] => {
      if (entry.kind !== "card" || entry.ask !== "permission" || entry.terminal || !entry.options?.length || answered.has(entry.card) || (entry.run && ended.has(entry.run))) return [];
      const words = entry.tool ? askWords(entry.tool, "its agent") : undefined;
      return [{ ...(task ? { task } : {}), title: line(task ? threadTitle(program, task) ?? task : "Coordinator"), dir, card: entry, options: entry.options, question: line(words?.question ?? entry.text), detail: shown(entry.tool ? wholeAsk(entry.tool, words?.command) ?? words?.detail ?? "" : "") }];
    });
  }).sort((a, b) => a.card.at.localeCompare(b.card.at));
}

/** All a call would do, the command first: not only what the question says of it. */
function wholeAsk({ rawInput }: NonNullable<Card["tool"]>, command: string | undefined): string | undefined {
  if (!rawInput || typeof rawInput !== "object") return command;
  const { command: _command, ...others } = rawInput as Record<string, unknown>;
  const rest = command === undefined ? rawInput : others;
  return [command, Object.keys(rest).length ? JSON.stringify(rest, null, 2) : undefined].filter((part) => part !== undefined).join("\n") || undefined;
}

/** An agent's text on a terminal: what would move the cursor, or hide or turn round what stands there, is shown
 *  as its code. */
export function shown(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (each) => (each === "\n" || each === "\t" ? each : `\\u{${each.codePointAt(0)!.toString(16)}}`));
}

export const line = (text: string) => shown(text).replace(/\s+/g, " ").trim();

/** Whether it waits still: not answered, and its agent runs. */
export const stillWaits = (program: string, waiting: Waiting): boolean =>
  waitingApprovals(program).some((each) => each.task === waiting.task && each.card.id === waiting.card.id);

/** Gives the answer, unless it was given or fell away meanwhile. */
export function answer(program: string, waiting: Waiting, option: string, cid?: string): boolean {
  if (!stillWaits(program, waiting)) return false;
  appendEntry(waiting.dir, { kind: "answer", card: waiting.card.card, choice: option, ...(cid ? { cid } : {}) });
  return true;
}
