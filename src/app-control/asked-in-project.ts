// A thread's question to the user stands in the project's chat too (Peter, 2027-01-01, D2), with the
// answers to press and the thread's name over it. The thread's record decides what it says and
// whether it is open; the project's has an `asked` entry for each time that changed, the last of
// which counts. Its page needs no other record than its own, whichever computer draws it.
import fs from "node:fs";
import path from "node:path";
import { liveEntries } from "../record-entries.js";
import type { AskedInProject, RecordEntry } from "../record-entries.js";

/** What a thread's entry may change of its questions. */
const CHANGES = new Set<RecordEntry["kind"]>(["card", "answer", "edit", "deleted", "restored"]);

interface Records {
  read: (dir: string) => RecordEntry[];
  append: (dir: string, entry: { kind: "asked" } & AskedInProject) => unknown;
  file: string;
}

/** The project's folder, when `dir` is one of its threads' and it has a chat to show it in. */
function projectOf(dir: string, file: string): { program: string; task: string } | undefined {
  const tasks = path.dirname(dir);
  if (path.basename(tasks) !== "tasks") return undefined;
  const program = path.dirname(tasks);
  return fs.existsSync(path.join(program, file)) ? { program, task: path.basename(dir) } : undefined;
}

function titleOf(dir: string): string | undefined {
  try { return (JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8")) as { title?: string }).title || undefined; } catch { return undefined; }
}

/** What the project's chat says of a thread's question, as the thread's record has it now. */
function standing(entries: RecordEntry[], card: string): Omit<AskedInProject, "task" | "title"> | undefined {
  const asked = entries.find((entry) => entry.kind === "card" && entry.card === card);
  if (asked?.kind !== "card") return undefined;
  const edit = entries.findLast((entry) => entry.kind === "edit" && entry.post === asked.id);
  const answer = entries.find((entry) => entry.kind === "answer" && entry.card === card);
  return {
    card, text: edit?.kind === "edit" ? edit.text : asked.text, ...(asked.questions ? { questions: asked.questions } : {}), ...(asked.final ? { final: true } : {}),
    ...(answer?.kind === "answer" ? { answer: { at: answer.at, ...(answer.text ? { text: answer.text } : {}), ...(answer.pressed ? { pressed: true } : {}), ...(answer.closed ? { closed: answer.closed } : {}) } } : {}),
  };
}

/** Brings the project's chat up to date with what was written in a thread's record (record.ts). */
export function showInProject(dir: string, written: RecordEntry[], { read, append, file }: Records): void {
  const asks = written.flatMap((entry) => (entry.kind === "card" && entry.ask === "question" && !entry.terminal ? [entry.card] : []));
  if (!asks.length && !written.some((entry) => CHANGES.has(entry.kind))) return;
  const project = projectOf(dir, file);
  if (!project) return;
  const shown = new Map<string, { kind: "asked" } & AskedInProject>();
  for (const entry of read(project.program)) if (entry.kind === "asked" && entry.task === project.task) shown.set(entry.card, entry);
  if (!asks.length && !shown.size) return;
  const entries = liveEntries(read(dir));
  const title = titleOf(dir);
  for (const card of new Set([...asks, ...shown.keys()])) {
    const before = shown.get(card);
    const now = standing(entries, card);
    // Deleted from its thread: it needs no answer there.
    if (!now && (!before || before.answer)) continue;
    const next = { task: project.task, ...(title ? { title } : {}), ...(now ?? { card, text: before!.text, ...(before!.questions ? { questions: before!.questions } : {}), answer: { at: new Date().toISOString(), closed: "Deleted in the thread" } }) };
    const same = before && before.text === next.text && JSON.stringify(before.answer) === JSON.stringify(next.answer);
    if (!same) append(project.program, { kind: "asked", ...next });
  }
}
