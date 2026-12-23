// What this computer's agents ask leave to do for a project kept on another one (docs/runner.md). A
// yes has the agent act here as this computer's user, so it is given here: at a terminal of this
// computer, also one signed in to over SSH, and never by the project's pages, its coordinator or the
// hub, which may only refuse (allowedFromHub).
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { appendEntry, readRecord, readRuns, recordDir, type RecordEntry } from "../app-control/record.js";
import { refusesCard } from "../app-control/runner-threads.js";
import { threadTitle } from "../app-control/messages.js";
import { askWords } from "../permission-ask.js";

type Card = Extract<RecordEntry, { kind: "card" }>;
export interface Waiting { task: string; title: string; dir: string; card: Card; options: string[]; question: string; detail: string }

/** Whether an entry the hub sent may be written here. Everything but a yes to what an agent here
 *  asked, however it is put, and a card of the hub's own making, which would ask in the agent's name. */
export function allowedFromHub(entry: RecordEntry, record: RecordEntry[]): boolean {
  if (entry.kind === "card") return entry.ask !== "permission";
  if (entry.kind !== "answer") return true;
  const asked = record.filter((each): each is Card => each.kind === "card" && each.ask === "permission" && each.card === entry.card);
  const said = [entry.choice, entry.text].filter((each) => each !== undefined);
  return !asked.length || said.every((each) => asked.every((card) => refusesCard(card, each)));
}

/** What the agents of a project's threads here wait to be allowed, the oldest first. */
export function waitingApprovals(program: string): Waiting[] {
  let tasks: string[] = [];
  try { tasks = fs.readdirSync(path.join(program, "tasks")); } catch { return []; }
  return tasks.flatMap((task) => {
    const dir = recordDir(program, task);
    const record = readRecord(dir);
    const answered = new Set(record.flatMap((entry) => (entry.kind === "answer" ? [entry.card] : [])));
    const ended = new Set(readRuns(dir).filter((run) => run.endedAt).map((run) => run.id));
    return record.flatMap((entry): Waiting[] => {
      if (entry.kind !== "card" || entry.ask !== "permission" || entry.terminal || !entry.options?.length || answered.has(entry.card) || (entry.run && ended.has(entry.run))) return [];
      const words = entry.tool ? askWords(entry.tool, "its agent") : undefined;
      return [{ task, title: line(threadTitle(program, task) ?? task), dir, card: entry, options: entry.options, question: line(words?.question ?? entry.text), detail: shown(entry.tool ? wholeAsk(entry.tool, words?.command) ?? words?.detail ?? "" : "") }];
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

const line = (text: string) => shown(text).replace(/\s+/g, " ").trim();

/** Gives the answer, unless it was given or fell away meanwhile. */
export function approve(program: string, waiting: Waiting, option: string): boolean {
  if (!waitingApprovals(program).some((each) => each.task === waiting.task && each.card.id === waiting.card.id)) return false;
  appendEntry(waiting.dir, { kind: "answer", card: waiting.card.card, choice: option });
  return true;
}

/** `agents runner approve`: asks for each that waits, at this terminal. */
export async function runApprove(projects: Array<{ project: string; program: string }>): Promise<void> {
  const all = projects.flatMap(({ project, program }) => waitingApprovals(program).map((waiting) => ({ project, program, waiting })));
  if (!all.length) { console.log("Nothing waits for your approval here."); return; }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const { project, program, waiting } of all) {
      const options = waiting.options.map((option, index) => `  ${index + 1}  ${line(option)}`).join("\n");
      console.log(`\n${line(project)}: ${waiting.title}\n${waiting.question}\n${waiting.detail ? `\n${waiting.detail.replace(/^/gm, "    ")}\n` : ""}\n${options}`);
      const said = (await terminal.question(`1-${waiting.options.length}, or Enter to leave it waiting: `)).trim();
      const option = /^\d+$/.test(said) ? waiting.options[Number(said) - 1] : undefined;
      if (option === undefined) console.log("Left waiting.");
      else console.log(approve(program, waiting, option) ? `${line(option)}: told its agent.` : "It no longer waits.");
    }
  } finally {
    terminal.close();
  }
}
