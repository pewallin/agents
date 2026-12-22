// Coordinators and workers in the ACP view: what the app says of the pane's role and its
// workers (pushed into the page like the look), and the lines the coordination protocol puts into
// a conversation, recognised so the view shows them as what they are rather than as your words:
//   <agents-event kind … from … words …><summary> · read <file></agents-event>   a wake-up or message (agents-app-control)
//   ROLE: worker. You were started by a coordinator for task "<task>". Read your brief at <file>…
//   <cli> spawn|send|report|close …                     the agent's own coordination commands
import { create } from "zustand";
import { definePageEntry, PAGE_ENTRIES } from "./bridge";

export interface CoordinationPane {
  /** tmux pane id, %N. */
  pane: string;
  task?: string;
  title?: string;
  /** The agent's state as the app shows it (working, idle, attention, question, …). */
  status?: string;
  /** started, progress, done, blocked, ask-coordinator, ask-user, closed. */
  report?: string;
  reportLine?: string;
  /** The agent it runs (codex, claude, …). */
  agent?: string;
  /** The thread's title in the user's words (agent spawn --title); its task names it otherwise. */
  threadTitle?: string;
  /** Where its thread stands, as the app decides it for every view: needs-you, done, working,
   *  stopped or resolved. */
  threadState?: string;
  /** Why its session is dead, or what it waits on by itself: the line of its row. */
  threadNote?: string;
  /** What it waits on while it needs the user: its question for them, its blocker, or the
   *  permission in its pane ("Waiting for permission: git push origin main"). */
  threadWaiting?: string;
  /** While it works, its agent's plan: "Step 3 of 5 · Write the tests" and every step. */
  threadStep?: string;
  threadPlan?: { text: string; status: string }[];
}

/** A thread of the program, with a pane or without (closed, resolved): its title names it where
 *  the conversation mentions its task. */
export interface CoordinationThread {
  task: string;
  title: string;
  threadState?: string;
  /** Its pane while it has one open. */
  pane?: string;
}

export interface Coordination {
  role?: "coordinator" | "worker";
  task?: string;
  /** The pane's own thread title, for a worker. */
  threadTitle?: string;
  /** The coordinator's program by the name users see, and its colour now (#rrggbb): the colour
   *  is decoration only, never used to decide anything. */
  programName?: string;
  programColor?: string;
  /** New Project's goal, until it is the conversation's first message: it shows at once. */
  firstMessage?: string;
  /** Where the pane's own thread stands, for a worker, and why its session is dead. */
  threadState?: string;
  threadNote?: string;
  /** The pane's own latest report, for a worker. */
  report?: string;
  reportLine?: string;
  coordinator?: CoordinationPane;
  workers: CoordinationPane[];
  /** Every thread of the program, as the app last read them. */
  threads?: CoordinationThread[];
}

export const useCoordination = create<Coordination>(() => ({ workers: [] }));

// The app hands the page the pane's coordination whenever it changes (WorkspaceACPViewCoordination).
if (typeof window !== "undefined") {
  definePageEntry(PAGE_ENTRIES.applyCoordination, (value: Coordination) => {
    useCoordination.setState({ ...value, workers: value.workers ?? [] }, true);
  });
}

/** A worker waits on the user: a permission or question in its pane, or a report asking them. */
export function needsUser(worker: CoordinationPane): boolean {
  return worker.status === "attention" || worker.status === "question" || worker.status === "approval" || worker.report === "ask-user";
}

/** Where a worker stands, in one word: from its agent's state and its latest report. */
export type WorkerState = "needs-you" | "blocked" | "done" | "working" | "idle" | "dead" | "watches";

/** A thread's state mark from the state the app gives every view. */
export function threadMark(state: string | undefined): WorkerState | "resolved" {
  return state === "needs-you" ? "needs-you" : state === "blocked" ? "blocked" : state === "done" ? "done" : state === "working" ? "working" : state === "resolved" ? "resolved" : state === "dead" ? "dead" : state === "watches" ? "watches" : "idle";
}

export function workerState(worker: CoordinationPane): WorkerState {
  // The app's word wins: the tabs column, its thread list and these chips then never disagree.
  switch (worker.threadState) {
    case "needs-you": return "needs-you";
    case "done": case "resolved": return "done";
    case "working": return "working";
    case "stopped": return "idle";
    case "dead": return "dead";
    case "watches": return "watches";
  }
  if (needsUser(worker)) return "needs-you";
  if (worker.report === "blocked") return "blocked";
  if (worker.status === "working" || worker.status === "compacting" || worker.status === "pending") return "working";
  if (worker.report === "done" || worker.report === "closed" || worker.status === "done") return "done";
  return "idle";
}

/** The worker whose pane is `pane` (%N). */
export function workerInPane(coordination: Coordination, pane: string): CoordinationPane | undefined {
  return coordination.workers.find((worker) => worker.pane === pane);
}

/** The thread whose pane `pane` is, when it is one of the program's: a pane chip for it shows the
 *  thread, never the pane's id (C4). */
export function threadInPane(coordination: Coordination, pane: string): CoordinationThread | undefined {
  return coordination.threads?.find((thread) => thread.pane === pane);
}

export function workerNamed(coordination: Coordination, name: string): CoordinationPane | undefined {
  return coordination.workers.find((worker) => worker.task === name)
    ?? (coordination.coordinator?.task === name ? coordination.coordinator : undefined);
}

/** A thread of the program by its task, with a pane or without. */
export function threadNamed(coordination: Coordination, task: string): CoordinationThread | undefined {
  return coordination.threads?.find((thread) => thread.task === task);
}

/** The task of the thread a text names by its title (as Threads shows it), case aside. */
export function threadTitled(coordination: Coordination, title: string): string | undefined {
  const wanted = title.trim().toLowerCase();
  if (!wanted) return undefined;
  return coordination.workers.find((worker) => worker.task && worker.threadTitle?.trim().toLowerCase() === wanted)?.task
    ?? coordination.threads?.find((thread) => thread.title.trim().toLowerCase() === wanted)?.task;
}

/** What the view calls a worker the conversation names by its task: its thread's title, as the
 *  app's lists show it; the task only while it has none. The task stays what commands use. */
export function workerTitle(coordination: Coordination, task: string): string {
  return workerNamed(coordination, task)?.threadTitle ?? threadNamed(coordination, task)?.title ?? task;
}

const OPEN = "<agents-event ";
const EARLIER_MARKER = "⟢ agents · ";
const CLOSE = "</agents-event>";
const READ = " · read ";
/** Where a line that carries an agent's start (`role`) turns from its ROLE lead to the user's words. */
const USER_WROTE = " · the user wrote: ";

/** A wake-up or message line in its envelope (the agents CLI's agent-envelope.ts): its summary,
 *  the file with the whole of it, who it is from and whether it holds the user's own words. */
export function parseDelivery(text: string): { summary: string; file?: string; kind?: string; from?: string; words?: string; thread?: string; lead?: string } | null {
  const trimmed = text.trim();
  // The line before the envelope (until 2026-11-26), as conversations from before keep it: shown
  // as what it is, a quiet row, never as the user's words.
  if (trimmed.startsWith(EARLIER_MARKER)) {
    const rest = trimmed.slice(EARLIER_MARKER.length);
    const at = rest.lastIndexOf(READ);
    return at < 0 ? { summary: rest.split("\n")[0], kind: "wake", from: "agents", words: "data" }
      : { summary: rest.slice(0, at).trim(), file: rest.slice(at + READ.length).split(/\s/)[0], kind: "wake", from: "agents", words: "data" };
  }
  if (!trimmed.startsWith(OPEN)) return null;
  const opening = trimmed.indexOf(">");
  if (opening < 0) return null;
  const attributes: Record<string, string> = {};
  for (const match of trimmed.slice(OPEN.length, opening).matchAll(/([a-z-]+)="([^"]*)"/g)) attributes[match[1]] = match[2];
  if (!attributes.kind) return null;
  const end = trimmed.indexOf(CLOSE, opening);
  const body = trimmed.slice(opening + 1, end < 0 ? undefined : end).split("\n")[0];
  const at = body.lastIndexOf(READ);
  const said = { kind: attributes.kind, ...(attributes.from ? { from: attributes.from } : {}), ...(attributes.words ? { words: attributes.words } : {}), ...(attributes.thread ? { thread: attributes.thread } : {}) };
  // A line that carries the agent's start leads with its ROLE sentence: the user's bubble shows
  // only their words.
  const summary = (at < 0 ? body : body.slice(0, at)).trim();
  const split = attributes.role ? summary.indexOf(USER_WROTE) : -1;
  const words = split < 0 ? { summary } : { summary: summary.slice(split + USER_WROTE.length).trim(), lead: summary.slice(0, split).trim() };
  if (at < 0) return { ...words, ...said };
  return { ...words, file: body.slice(at + READ.length).split(/\s/)[0], ...said };
}

/** A wake that only says a thread ended a turn without a report ("Worker ui stopped without a
 *  report"): never an event line of the coordinator's page, even above its answer (Peter,
 *  2026-12-02). The agents CLI's conversation.ts isTurnLine says the same. */
export function isTurnLine(summary: string): boolean {
  return /\bstopped (again )?without (a (new )?report|reporting)\b/.test(summary);
}

/** Whether nobody has written to the coordinator yet: what the agents CLI delivers (its start, a
 *  wake) is no message of yours. */
export function isBeforeFirstMessage(turns: ReadonlyArray<{ user?: { text: string } | null }>): boolean {
  return !turns.some((turn) => turn.user && (parseDelivery(turn.user.text)?.from ?? "user") === "user");
}

/** A message file as the view shows it: each message's text, its envelope's lines left out. */
export function messageFileText(text: string): string {
  return text.split("\n").filter((line) => !/^<\/?agents-event\b[^>]*>$/.test(line.trim())).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** The user's own words of a message file: those of its verbatim envelopes, as they wrote them (a
 *  coordinator's start beside them is not theirs), without the CLI's lead. */
export function userWordsIn(text: string): string {
  const blocks = [...text.matchAll(/^<agents-event ([^>]*)>\n([\s\S]*?)\n<\/agents-event>$/gm)];
  const theirs = blocks.filter((block) => /words="verbatim"/.test(block[1])).map((block) => block[2].trim());
  return (theirs.length > 0 ? theirs : [messageFileText(text)])
    .map((words) => words.replace(/^From (the )?user(, [^:\n]*)?:\s*/i, "").trim())
    .filter(Boolean).join("\n\n");
}

/** The tasks a summary names ("Worker ios-tests is done; Worker ui is blocked"). */
export function tasksIn(summary: string): string[] {
  return threadsIn(summary).map((found) => found.task);
}

/** Where a summary names its threads ("Worker ui is done", "Thread ui has been quiet"): each
 *  name's words and task, for the event line to show the thread's chip in their place. */
export function threadsIn(summary: string): Array<{ words: string; task: string }> {
  return [...summary.matchAll(/\b(?:Worker|Thread) ([\w.-]+?)(?='s\b|[\s;,:]|$)/g)].map((match) => ({ words: match[0], task: match[1] }));
}

/** The first prompt a coordinator gives a worker: its task and brief. */
export function parseWorkerPrompt(text: string): { task: string; brief: string; respawn: boolean } | null {
  const match = text.trim().match(/^ROLE: worker\. You (were started by a coordinator for|take over) task "([^"]+)"[^]*?brief at (\S+?)(?: and|\.?\s)/);
  if (!match) return null;
  return { task: match[2], brief: match[3].replace(/[.,]$/, ""), respawn: match[1] === "take over" };
}

export type AgentEvent =
  | { kind: "spawn"; task?: string; pane?: string; agent?: string }
  | { kind: "send"; task?: string; steer: boolean }
  | { kind: "report"; state: string; line?: string }
  | { kind: "close"; tasks: string[] };

/** Splits a shell command into words, as far as the view needs: quotes and backslashes. */
export function shellWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: string | null = null;
  let has = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && index + 1 < command.length) word += command[++index];
      else word += char;
    } else if (char === "'" || char === '"') { quote = char; has = true; }
    else if (char === "\\" && index + 1 < command.length) { word += command[++index]; has = true; }
    else if (/\s/.test(char)) { if (has || word) words.push(word); word = ""; has = false; }
    else if (char === ";" || char === "|" || char === "&") { if (has || word) words.push(word); word = ""; has = false; words.push(char); }
    else { word += char; has = true; }
  }
  if (has || word) words.push(word);
  return words;
}

/** An agent's own coordination command (`agents spawn …`, also by the launcher's path; in a
 *  transcript from before, `agents-app-control agent …`), and what its output says. */
export function parseAgentCommand(command: string, output = ""): AgentEvent | null {
  const words = shellWords(command);
  const base = (word: string | undefined) => (word ?? "").split("/").pop() ?? "";
  const earlier = words.findIndex((word, index) => word === "agent" && /agents-app-control$|^agents$|^app(-control)?$/.test(base(words[index - 1])));
  const at = earlier >= 0 ? earlier : words.findIndex((word) => base(word) === "agents");
  if (at < 0) return null;
  const sub = words[at + 1];
  const rest = words.slice(at + 2);
  const end = rest.findIndex((word) => word === ";" || word === "|" || word === "&");
  const args = end < 0 ? rest : rest.slice(0, end);
  const flag = (name: string) => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : undefined; };
  const has = (name: string) => args.includes(`--${name}`);
  let result: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(output.trim().split("\n").filter((line) => line.startsWith("{")).pop() ?? "{}") as { result?: Record<string, unknown> };
    result = parsed.result ?? {};
  } catch { /* not JSON */ }
  const paneOf = (value: unknown) => (typeof value === "string" ? value.replace(/^[\w-]+:/, "") : undefined);
  switch (sub) {
    case "spawn":
    case "respawn":
      return { kind: "spawn", task: (result.task as string | undefined) ?? flag("task"), pane: paneOf(result.newPane ?? result.pane), agent: flag("agent") ?? flag("harness") };
    case "send":
      return { kind: "send", task: flag("to"), steer: flag("mode") === "steer" };
    case "report": {
      const state = has("done") ? "done" : has("blocked") ? "blocked" : flag("ask") ? `ask-${flag("ask")}` : "progress";
      const line = args.find((word, index) => !word.startsWith("--") && !(args[index - 1] ?? "").startsWith("--ask"));
      return { kind: "report", state, line };
    }
    case "close":
      return { kind: "close", tasks: args.filter((word) => !word.startsWith("--")) };
    default:
      return null;
  }
}

/** A coordination event as a sentence, with the task and pane it is about. */
export function describeAgentEvent(event: AgentEvent): string {
  switch (event.kind) {
    case "spawn": return `Started worker ${event.task ?? ""}`.trim();
    case "send": return `${event.steer ? "Steered" : "Sent a message to"} ${event.task ?? "a worker"}`;
    case "report":
      return event.state === "done" ? "Reported done to the coordinator"
        : event.state === "blocked" ? "Reported blocked to the coordinator"
          : event.state === "ask-coordinator" ? "Asked the coordinator"
            : event.state === "ask-user" ? "Asked you, through the coordinator"
              : "Reported progress to the coordinator";
    case "close": return `Closed ${event.tasks.length ? event.tasks.join(", ") : "its workers"}`;
  }
}

const CONTEXT_OPEN = "<agents-context ";
const CONTEXT_CLOSE = "</agents-context>";

/** What the view puts before your words to a coordinator while a thread of its is open beside it
 *  (Peter, 2026-11-27): the coordinator reads them in that thread's context. */
export function besideContext(thread: { task: string; title?: string }): string {
  const clean = (value: string) => value.replace(/["<>\n]/g, " ").trim();
  return `${CONTEXT_OPEN}thread="${clean(thread.task)}">The user has this thread open beside you${thread.title ? `: ${clean(thread.title)}` : ""}.${CONTEXT_CLOSE}\n`;
}

/** Your words without the context the view put before them. */
export function withoutContext(text: string): string {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(CONTEXT_OPEN)) return text;
  const end = trimmed.indexOf(CONTEXT_CLOSE);
  return end < 0 ? text : trimmed.slice(end + CONTEXT_CLOSE.length).replace(/^\s*\n/, "");
}

/** The brief itself out of a worker's brief file (briefs.ts): what follows "## Brief" up to the
 *  CLI's own "## How to work here"; a brief has headings of its own (Goal, Context, Done when). */
export function briefBody(text: string): string {
  const after = text.split(/^## Brief[ \t]*$/m)[1] ?? text;
  return after.split(/^## How to work here[ \t]*$/m)[0].replace(/^\s*ROLE:[^\n]*\n+/i, "").trim();
}
