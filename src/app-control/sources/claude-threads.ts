// The threads of a project at Claude, from the copy its nightly job makes (Peter 2026-12-31): each
// stands here as a resolved thread. What a thread says at Claude after that is added to it, as long
// as nobody went on with it here.
//
//   <folder>/threads/manifest.json   { format: 1, copiedAt, threads: [{ id, title, createdAt?, lastActivity?, resolvedAt?, sha256 }] }
//   <folder>/threads/<id>.txt        its messages, oldest first: `=== <message id> | <time> | user|claude`, then the text
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redact } from "../../diagnostics.js";
import { locked } from "../memory.js";
import { changeJSON, slug, writeFileAtomic } from "../program.js";
import { derivedTitle } from "../threads.js";
import { ledgerFile, ledgerOf, type Ledger } from "./sources.js";

export interface CopiedThread { id: string; title?: string; createdAt?: string; resolvedAt?: string; sha256: string; text: string | undefined }
export interface TakenThreads { added: string[]; updated: string[];
  /** New messages at Claude in threads that went on here: those are left as they are. */
  continuedHere: string[];
  unreadable: string[] }

interface Said { from: "user" | "claude"; at: string; text: string }
type Line = { kind: string; at: string; text?: string; [field: string]: unknown };

const iso = (time: string) => new Date(time).toISOString();
const entryID = (prefix: string, at: string) => `${prefix}-${Date.parse(at).toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
const second = (at: string) => Math.floor(Date.parse(at) / 1000);

interface Decision { question?: string; reason?: string; recommended?: number; options?: Array<{ label?: string; consequence?: string }> }

/** A line the project's tools wrote: a question with its options, or the option the user chose. */
function decisionLine(text: string): { asked?: Decision; chose?: { id: string; index: number } } | undefined {
  if (!text.startsWith("{")) return undefined;
  try {
    const line = JSON.parse(text) as { kind?: string; tool?: string; decision?: Decision; decision_id?: string; option_index?: number };
    // Its status, its sessions and what else the tools note: none of it was said to anybody.
    if (typeof line.kind !== "string") return undefined;
    if (line.tool === "ask_decision" && line.decision?.question) return { asked: line.decision };
    if (line.tool === "decide" && typeof line.option_index === "number") return { chose: { id: String(line.decision_id), index: line.option_index } };
    return {};
  } catch { return undefined; }
}

/** The messages of a copied thread; undefined when the file is not one. */
export function messagesOf(text: string): Said[] | undefined {
  const parts = text.replace(/\r\n?/g, "\n").split(/^=== (\w+) \| ([^|\n]+) \| (user|claude)$/m);
  if (parts.length < 5 || parts[0].trim()) return undefined;
  const asked = new Map<string, Decision>();
  const said: Said[] = [];
  for (let at = 1; at + 3 < parts.length; at += 4) {
    const body = parts[at + 3].trim();
    const time = parts[at + 1].trim();
    if (Number.isNaN(Date.parse(time))) return undefined;
    const decision = parts[at + 2] === "claude" || body.includes("\"decide\"") ? decisionLine(body) : undefined;
    if (decision?.asked) {
      asked.set(parts[at], decision.asked);
      const options = (decision.asked.options ?? []).map((option, index) => `- **${option.label ?? ""}**${index === decision.asked!.recommended ? " (recommended)" : ""}${option.consequence ? `: ${option.consequence}` : ""}`);
      said.push({ from: "claude", at: iso(time), text: [decision.asked.question, options.join("\n"), decision.asked.reason].filter(Boolean).join("\n\n") });
    } else if (decision?.chose) {
      said.push({ from: "user", at: iso(time), text: asked.get(decision.chose.id)?.options?.[decision.chose.index]?.label ?? `Option ${decision.chose.index + 1}` });
    } else if (body && !decision) said.push({ from: parts[at + 2] as Said["from"], at: iso(time), text: body });
  }
  return said;
}

/** As a record has them. It groups what is said by its turns: one begins with the first answer to
 *  what the user wrote, and says nothing of how long the agent worked, which the copy does not tell. */
function entriesOf(said: Said[], before: string | undefined): Line[] {
  const lines: Line[] = [];
  let last = before;
  for (const { from, at, text } of said) {
    if (from === "claude" && last !== "post") {
      const run = entryID("run", at);
      lines.push({ kind: "turn", run, phase: "start", id: entryID("t", at), at }, { kind: "turn", run, phase: "end", outcome: "quiet", id: entryID("t", at), at });
    }
    last = from === "claude" ? "post" : "message";
    lines.push(from === "claude" ? { kind: "post", text: redact(text), id: entryID("p", at), at } : { kind: "message", from: "user", text: redact(text), id: entryID("m", at), at });
  }
  return lines;
}

const linesText = (lines: Line[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");
const resolvedLine = (at: string): Line => ({ kind: "resolved", who: "user", id: entryID("s", at), at });

/** The threads here that came from Claude, by their id there: also those of the first import. */
function threadsHere(program: string, ledger: Ledger): Map<string, string> {
  const tasks = path.join(program, "tasks");
  const found = new Map<string, string>();
  for (const task of (() => { try { return fs.readdirSync(tasks); } catch { return []; } })()) {
    const brief = (() => { try { return fs.readFileSync(path.join(tasks, task, "brief.md"), "utf8"); } catch { return ""; } })();
    const id = /^This thread comes from the project at Claude, .*?\((cmsg_\w+)\)/m.exec(brief)?.[1];
    if (id) found.set(id, task);
  }
  for (const [id, { task }] of Object.entries(ledger.threads ?? {})) found.set(id, task);
  return found;
}

export function takeThreads(program: string, threads: CopiedThread[]): TakenThreads {
  const result: TakenThreads = { added: [], updated: [], continuedHere: [], unreadable: [] };
  const tasks = path.join(program, "tasks");
  locked(program, () => {
    const was = ledgerOf(program);
    const news = threads.filter((thread) => was.threads?.[thread.id]?.sha256 !== thread.sha256);
    if (!news.length) return;
    const here = threadsHere(program, was);
    const taken = new Set((() => { try { return fs.readdirSync(tasks); } catch { return []; } })());
    const done: NonNullable<Ledger["threads"]> = {};
    for (const thread of news) {
      const said = thread.text === undefined ? undefined : messagesOf(thread.text);
      if (!said) { result.unreadable.push(thread.id); continue; }
      if (!said.length) continue;
      const known = here.get(thread.id);
      if (known !== undefined) {
        const dir = path.join(tasks, known);
        // The user took it away here: it stays away.
        if (!fs.existsSync(dir)) { done[thread.id] = { task: known, sha256: thread.sha256 }; continue; }
        const file = path.join(dir, "conversation.jsonl");
        const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Line);
        const spoken = lines.filter((line) => line.kind === "message" || line.kind === "post");
        const end = second(spoken.at(-1)?.at ?? "1970-01-01T00:00:00Z");
        // The copy has whole seconds, the export had parts of them.
        const more = said.filter((each) => second(each.at) > end || (second(each.at) === end && !spoken.some((line) => second(line.at) === end && line.text === redact(each.text))));
        if (more.length && (lines.at(-1)?.kind !== "resolved" || fs.existsSync(path.join(dir, "runs.jsonl")))) { result.continuedHere.push(known); continue; }
        if (more.length) {
          const resolved = latest(more.at(-1)!.at, thread.resolvedAt);
          writeFileAtomic(file, linesText([...lines.slice(0, -1), ...entriesOf(more, spoken.at(-1)?.kind), resolvedLine(resolved)]));
          changeJSON<Record<string, unknown>>(path.join(dir, "task.json"), (task) => ({ ...task, resolved }));
          result.updated.push(known);
        }
        done[thread.id] = { task: known, sha256: thread.sha256 };
        continue;
      }
      const title = (thread.title ?? "").replace(/\s+/g, " ").trim() || derivedTitle(said[0].text) || "Thread";
      const base = slug(title) || "thread";
      let task = base;
      for (let suffix = 2; taken.has(task); suffix += 1) task = `${base}-${suffix}`;
      taken.add(task);
      const start = said[0].at, last = said.at(-1)!.at, resolved = latest(last, thread.resolvedAt);
      // Whole or not at all: made beside the threads and moved in.
      const made = path.join(program, ".run", `thread-${crypto.randomBytes(6).toString("hex")}`);
      fs.mkdirSync(made, { recursive: true, mode: 0o700 });
      try {
        const write = (name: string, text: string) => fs.writeFileSync(path.join(made, name), text, { mode: 0o600 });
        write("conversation.jsonl", linesText([...entriesOf(said, undefined), resolvedLine(resolved)]));
        write("brief.md", `# ${task}\n\n## Brief\n\nThis thread comes from the project at Claude, where it ran from ${start.slice(0, 10)} to ${last.slice(0, 10)} (${thread.id}). What was said there is in conversation.jsonl beside this file. It is history: check the code and the project's memory before you build on it.\n`);
        write("task.json", `${JSON.stringify({ task, createdAt: start, title, resolved }, null, 2)}\n`);
        fs.mkdirSync(tasks, { recursive: true });
        fs.renameSync(made, path.join(tasks, task));
      } finally {
        fs.rmSync(made, { recursive: true, force: true });
      }
      done[thread.id] = { task, sha256: thread.sha256 };
      result.added.push(task);
    }
    if (Object.keys(done).length) changeJSON<Ledger>(ledgerFile(program), (ledger) => ({ ...ledger, sources: ledger?.sources ?? {}, threads: { ...ledger?.threads, ...done } }));
  });
  return result;
}

const latest = (last: string, resolvedAt: string | undefined) => resolvedAt && Date.parse(resolvedAt) > Date.parse(last) ? iso(resolvedAt) : last;
