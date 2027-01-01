// The session as turns, the way the view shows them: what you asked, the agent's work as quiet
// steps (thinking, tools, remarks along the way), what it answered at the end, and what it changed.
import { diffLines } from "diff";
import type { Item, SessionState, ToolCall } from "./session-state";
import { tokenText } from "./usage";

export type Step =
  /** Thinking, with when it started and when the next thing the agent did started (a session
   *  replayed from its history has no times). */
  | { type: "thought"; id: string; text: string; startedAt?: number; endedAt?: number }
  | { type: "remark"; id: string; text: string }
  | { type: "tool"; id: string; call: ToolCall };

export interface FileChange {
  path: string;
  added: number;
  removed: number;
  /** Each change the agent made to the file, in order. An agent may report only the changed
   *  part of the file (Codex does), so they are shown one after another, not merged. */
  edits: Array<{ oldText: string | null; newText: string }>;
  /** For a change git saw (a shell edit, or the whole turn's count): the trees before and after
   *  the turn, which its hunks and its review are read from. */
  snapshot?: { from: string; to: string };
}

/** A file the turn changed, as git counts it between the snapshots taken at its start and end. */
export interface GitChange { path: string; added: number; removed: number; binary?: boolean }

/** The turn's changes: what the agent's diffs say, with git's counts where git saw the file
 *  (they include shell edits and count the turn once), and the files only git saw. */
export function mergeChanges(fromAgent: FileChange[], fromGit: GitChange[] | undefined, snapshot?: { from: string; to: string }): FileChange[] {
  if (!fromGit) return fromAgent;
  const merged = fromAgent.map((change) => ({ ...change }));
  for (const file of fromGit) {
    const existing = merged.find((change) => change.path === file.path);
    if (existing) {
      existing.added = file.added;
      existing.removed = file.removed;
      existing.snapshot = snapshot;
    } else {
      merged.push({ path: file.path, added: file.added, removed: file.removed, edits: [], snapshot });
    }
  }
  return merged;
}

/** Every file the conversation changed, for one review of it all: a file changed in several
 *  turns spans git's snapshots from the first of them to the last when both have one (the span
 *  holds every edit between), else shows the agent's edits one after another. */
export function conversationChanges(turns: Array<Pick<Turn, "changes">>): FileChange[] {
  const byPath = new Map<string, FileChange[]>();
  for (const turn of turns) {
    for (const change of turn.changes) byPath.set(change.path, [...(byPath.get(change.path) ?? []), change]);
  }
  return [...byPath.values()].map((changes) => {
    if (changes.length === 1) return changes[0];
    const first = changes[0];
    const last = changes[changes.length - 1];
    const added = changes.reduce((sum, change) => sum + change.added, 0);
    const removed = changes.reduce((sum, change) => sum + change.removed, 0);
    if (first.snapshot && last.snapshot) {
      return { path: first.path, added, removed, edits: [], snapshot: { from: first.snapshot.from, to: last.snapshot.to } };
    }
    return { path: first.path, added, removed, edits: changes.flatMap((change) => change.edits) };
  });
}

export interface Turn {
  id: string;
  user?: Extract<Item, { type: "user" }>;
  steps: Step[];
  /** The agent's text after its last tool call: its answer. */
  answer: Array<Extract<Item, { type: "agent" }>>;
  changes: FileChange[];
  startedAt?: number;
  endedAt?: number;
}

export function countLines(oldText: string | null | undefined, newText: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  // A line added after a last line without its newline adds one line and changes none.
  const withEnd = (text: string) => (text && !text.endsWith("\n") ? `${text}\n` : text);
  for (const part of diffLines(withEnd(oldText ?? ""), withEnd(newText))) {
    if (part.added) added += part.count ?? 0;
    else if (part.removed) removed += part.count ?? 0;
  }
  return { added, removed };
}

export function changesOf(calls: ToolCall[]): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const call of calls) {
    for (const entry of call.content) {
      if (entry.type !== "diff") continue;
      const change = byPath.get(entry.path) ?? { path: entry.path, added: 0, removed: 0, edits: [] };
      const { added, removed } = countLines(entry.oldText, entry.newText);
      change.added += added;
      change.removed += removed;
      change.edits.push({ oldText: entry.oldText ?? null, newText: entry.newText });
      byPath.set(entry.path, change);
    }
  }
  return [...byPath.values()];
}

// Kiro ends its text with a note of how it handled a message it was steered with: "[STEERING
// steer-<id>: what it did]", and "[STEERING notify-<id>: …]" for a notice of its own. Its TUI shows
// what a steer note says without the brackets and drops a notice's; so does the view, and it hides
// a note still coming in.
const STEERING_NOTE = /(\s*)\[STEERING ((?:steer|notify)-[^\s:\]]+): (.+?)\](\s*)/gs;
const STEERING_NOTE_COMING = /\[STEERING(?: (?:(?:steer|notify)-[^\s:\]]*(?::[^\]]*)?)?)?$/s;

export function withoutSteeringNotes(text: string): string {
  if (!text.includes("[STEERING")) return text;
  return text
    .replace(STEERING_NOTE, (whole, before: string, id: string, note: string, after: string, at: number) => {
      if (id.startsWith("steer-")) return `${before}${note}${after}`;
      if (at === 0 || at + whole.length === text.length) return "";
      return /\n[ \t\r]*\n/.test(before) || /\n[ \t\r]*\n/.test(after) ? "\n\n" : before.includes("\n") || after.includes("\n") ? "\n" : " ";
    })
    .replace(STEERING_NOTE_COMING, "");
}

export function buildTurns(state: Pick<SessionState, "items" | "toolCalls">): Turn[] {
  const turns: Turn[] = [];
  let open: { turn: Turn; tail: Array<Extract<Item, { type: "agent" }>> } | undefined;
  const close = () => {
    if (!open) return;
    open.turn.answer = open.tail;
    const calls = open.turn.steps.flatMap((step) => (step.type === "tool" ? [step.call] : []));
    open.turn.changes = changesOf(calls);
    turns.push(open.turn);
    open = undefined;
  };
  const begin = (user?: Extract<Item, { type: "user" }>) => {
    open = { turn: { id: user?.id ?? `turn-${turns.length}`, user, steps: [], answer: [], changes: [], startedAt: user?.at }, tail: [] };
  };
  // The thinking last written: it ends when the agent does the next thing.
  let thinking: Extract<Step, { type: "thought" }> | undefined;
  const touch = (at: number | undefined) => {
    if (!open || at === undefined) return;
    if (thinking && thinking.startedAt !== undefined && at > thinking.startedAt) {
      thinking.endedAt = at;
      thinking = undefined;
    }
    open.turn.startedAt ??= at;
    open.turn.endedAt = Math.max(open.turn.endedAt ?? at, at);
  };

  for (const item of state.items) {
    if (item.type === "user") {
      thinking = undefined;
      close();
      begin(item);
      continue;
    }
    if (!open) { begin(); thinking = undefined; }
    const current = open!;
    if (item.type === "agent") {
      const text = withoutSteeringNotes(item.text);
      current.tail.push(text === item.text ? item : { ...item, text });
      touch(item.at);
      continue;
    }
    // Text before more work was said along the way: it joins the steps. A note to the project (a
    // report, a proposed close, a reminder) is no more work: agents write their answer and report
    // it after, and it stays the answer.
    // Blank text (a thinking chunk of whitespace, a stray empty paragraph) makes no step.
    const noted = item.type === "tool" ? state.toolCalls[item.id] : undefined;
    if (noted && isProjectNote(noted)) {
      thinking = undefined;
      current.turn.steps.push({ type: "tool", id: item.id, call: noted });
      touch(noted.startedAt);
      touch(noted.endedAt);
      continue;
    }
    for (const remark of current.tail) if (remark.text.trim()) current.turn.steps.push({ type: "remark", id: remark.id, text: remark.text.trim() });
    current.tail = [];
    if (item.type === "thought") {
      touch(item.at);
      if (item.text.trim()) {
        thinking = { type: "thought", id: item.id, text: item.text.trim().replace(/\n{3,}/g, "\n\n"), startedAt: item.at };
        current.turn.steps.push(thinking);
      }
    } else {
      const call = state.toolCalls[item.id];
      if (call) {
        current.turn.steps.push({ type: "tool", id: item.id, call });
        touch(call.startedAt);
        touch(call.endedAt);
      }
    }
  }
  close();
  return turns;
}

/** The commands of the agents CLI that tell the project something and are no work of their own
 *  (`agents report`, also by the launcher's path or a variable; in a transcript from before,
 *  `agents-app-control agent report`). */
const NOTE_VERBS = "report|resolve|notify|steps|edit|title|remind|watch|quiet|language";
const NOTE_COMMAND = new RegExp(`^(?:[A-Za-z_]\\w*=\\S*\\s+)*["']?(?:(?:\\$\\{?\\w+\\}?|\\S*agents-app-control|(?:\\S*/)?agents["']?\\s+app(?:-control)?)["']?\\s+agent|\\$\\{?\\w+\\}?|(?:\\S*/)?agents)["']?\\s+(?:${NOTE_VERBS})\\b`);
const ASSIGNMENT = /^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s*)+$/;
const NOTE_TOOL = /(?:^|[^A-Za-z0-9])agents(?:__|[.:/ ]|\W+)(?:report|edit|steps|notify|quiet)\b/i;

/** Whether a call only tells the project something: a command of the agents CLI (nothing else in
 *  it), or a tool of its MCP server. */
export function isProjectNote(call: ToolCall): boolean {
  const input = call.rawInput as { command?: unknown } | null | undefined;
  const command = Array.isArray(input?.command) ? input.command.join(" ") : typeof input?.command === "string" ? input.command : undefined;
  if (command === undefined) return call.kind !== "execute" && NOTE_TOOL.test(call.title ?? "");
  const parts = commandParts(command);
  return parts.some((part) => NOTE_COMMAND.test(part)) && parts.every((part) => NOTE_COMMAND.test(part) || ASSIGNMENT.test(part));
}

const QUIET_COMMAND = /(?:agents-app-control["']?\s+agent|(?:^|[\s/"'])agents["']?\s+(?:app(?:-control)?\s+agent\s+)?)\s*quiet\b/;
const QUIET_TOOL = /(?:^|[^A-Za-z0-9])agents(?:__|[.:/ ]|\W+)quiet\b/i;

/** Whether a call ended the coordinator's turn quiet (`agents quiet`, `agents-app-control agent
 *  quiet`, the MCP tool quiet): nothing of that turn shows, whatever its answer says. */
export function isQuietCall(call: ToolCall): boolean {
  if (call.status === "failed") return false;
  const input = call.rawInput as { command?: unknown } | null | undefined;
  const command = Array.isArray(input?.command) ? input.command.join(" ") : typeof input?.command === "string" ? input.command : undefined;
  if (command === undefined) return call.kind !== "execute" && QUIET_TOOL.test(call.title ?? "");
  return commandParts(command).some((part) => QUIET_COMMAND.test(part));
}

/** Whether the coordinator ended this turn with `agents quiet`. */
export function ranQuiet(turn: Pick<Turn, "steps">): boolean {
  return turn.steps.some((step) => step.type === "tool" && isQuietCall(step.call));
}

/** The mark a turn in a project ends on when it needs nothing from the user: "·" as the last line of
 *  its text (src/app-control/conversation.ts QUIET_MARK, endsOnQuietMark). */
const QUIET_MARK_END = /(?:^|\n)[ \t]*·\s*$/;

/** What a turn's answer shows as its text, below its steps. While the agent works after a step, what
 *  it writes is among the steps until the turn ends; on a phone it is below them from its first word,
 *  in the ground it stays in, and at Results with what the agent said before it, as one text. */
export function saidBelow(turn: Pick<Turn, "steps" | "answer">, { working, phone, results }: { working: boolean; phone: boolean; results: boolean }): Turn["answer"] {
  if (working && turn.steps.length > 0 && !phone) return [];
  const before = working && phone && results ? turn.steps.flatMap((step) => (step.type === "remark" ? [{ type: "agent" as const, id: step.id, text: step.text }] : [])) : [];
  const said: Turn["answer"] = [...before, ...turn.answer];
  return said.some((item) => item.text.trim() || item.images?.length) ? said : [];
}

/** The answer without the quiet mark it ends on: the mark is for the CLI, not for the reader. An
 *  answer of only the mark is none at all. The same array when it ends on no mark. */
export function withoutQuietMark(answer: Turn["answer"]): Turn["answer"] {
  let end = answer.length - 1;
  while (end >= 0 && !answer[end].text.trim() && !answer[end].images?.length) end--;
  const last = answer[end];
  if (!last || !QUIET_MARK_END.test(last.text)) return answer;
  const text = last.text.replace(QUIET_MARK_END, "").trimEnd();
  return [...answer.slice(0, end), ...(text || last.images?.length ? [{ ...last, text }] : [])];
}

/** A shell command's parts, split where one command ends and the next begins, outside quotes. */
function commandParts(command: string): string[] {
  const parts: string[] = [];
  let part = "";
  let quote: string | null = null;
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (char === "\\" && quote !== "'") { part += char + (command[++index] ?? ""); continue; }
    if (quote) { if (char === quote) quote = null; part += char; continue; }
    if (char === '"' || char === "'") { quote = char; part += char; continue; }
    // `2>&1` is no end of a command.
    if (char === ";" || char === "|" || char === "\n" || (char === "&" && command[index - 1] !== ">")) { parts.push(part.trim()); part = ""; continue; }
    part += char;
  }
  parts.push(part.trim());
  return parts.filter(Boolean);
}

/** The turns, each one whose content is as before replaced by the object it was before: the
 *  view draws again only the turns that changed (a streamed chunk changes the last one), not the
 *  whole conversation. A turn is the same when its user message, its steps (a tool call by the
 *  call itself, which an update replaces), its answer and its times are; its changes come from
 *  its calls. */
export function keepUnchanged(previous: readonly Turn[], next: Turn[]): Turn[] {
  if (previous.length === 0) return next;
  const before = new Map(previous.map((turn) => [turn.id, turn]));
  let kept = false;
  const turns = next.map((turn) => {
    const old = before.get(turn.id);
    if (!old || !sameTurn(old, turn)) return turn;
    kept = true;
    return old;
  });
  return kept ? turns : next;
}

function sameTurn(a: Turn, b: Turn): boolean {
  return a.startedAt === b.startedAt && a.endedAt === b.endedAt && shallowEqual(a.user, b.user)
    && sameItems(a.steps, b.steps) && sameItems(a.answer, b.answer);
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, index) => shallowEqual(item, b[index]));
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

/** A run of tool calls in a row, shown as one line ("Ran 12 commands · read 3 files"); the
 *  thinking between them goes into the run too, and shows when it is opened. */
export type StepGroup = { type: "group"; id: string; calls: ToolCall[]; steps: Step[] };

/** The steps as they show: three or more groupable tool calls in a row become one group (its id
 *  the first call's, so opening it holds while the run grows), with any thinking between them.
 *  Anything else (an edit, what the agent says) ends a run; thinking after its last call stays
 *  outside it once the turn is done. */
export function groupSteps(steps: Step[], groupable: (call: ToolCall) => boolean, live = false, least = 3): Array<Step | StepGroup> {
  const out: Array<Step | StepGroup> = [];
  let run: Step[] = [];
  let thinking: Step[] = [];
  const flush = () => {
    const calls = run.flatMap((step) => (step.type === "tool" ? [step.call] : []));
    if (calls.length >= least) out.push({ type: "group", id: `group-${run[0].id}`, calls, steps: run });
    else out.push(...run);
    out.push(...thinking);
    run = [];
    thinking = [];
  };
  for (const step of steps) {
    if (step.type === "tool" && groupable(step.call)) {
      run.push(...thinking, step);
      thinking = [];
      continue;
    }
    if (step.type === "thought" && run.length > 0) { thinking.push(step); continue; }
    flush();
    out.push(step);
  }
  // In a turn under way, thinking after the run's last call is most likely followed by another
  // call: it waits in the run, so the run does not grow a line and lose it again at every call.
  if (live) { run.push(...thinking); thinking = []; }
  flush();
  return out;
}

/** What a group did, in a few words: "Ran 12 commands · read 3 files · 2 searches". */
export function groupSummary(calls: ToolCall[]): string {
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const commands = calls.filter((call) => call.kind === "execute").length;
  const reads = calls.filter((call) => stepKind(call) === "read").length;
  const searches = calls.filter((call) => stepKind(call) === "search").length;
  const fetches = calls.filter((call) => stepKind(call) === "fetch").length;
  const other = calls.length - commands - reads - searches - fetches;
  const parts = [
    commands ? `ran ${count(commands, "command", "commands")}` : "",
    reads ? `read ${count(reads, "file", "files")}` : "",
    searches ? `searched ${count(searches, "time", "times")}` : "",
    fetches ? `fetched ${count(fetches, "page", "pages")}` : "",
    other ? count(other, "other step", "other steps") : "",
  ].filter(Boolean);
  const text = parts.join(" · ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Thinking as one line: Codex's own header (**Checking row counts**) when it starts with one,
 *  else its first line without markdown; and what opening it shows (the rest, after a header). */
export function thoughtSummary(text: string): { title: string; body: string } {
  const header = text.match(/^\*\*([^*\n]+)\*\*\s*(?:\n|$)/);
  if (header) return { title: header[1].trim(), body: text.slice(header[0].length).trim() };
  const first = text.split("\n").find((line) => line.trim()) ?? "";
  const title = first.replace(/^\s*(?:[#>*-]+|\d+\.)\s+/, "").replace(/[*_`]+/g, "").trim();
  return { title, body: text };
}

const VERBS: Record<string, string> = {
  read: "Read",
  edit: "Edited",
  delete: "Deleted",
  move: "Moved",
  search: "Searched",
  execute: "Ran",
  think: "Thought",
  fetch: "Fetched",
  switch_mode: "Switched mode",
};

/** The title Claude's and Codex's adapters give a compaction's step, as the host does for Kiro's
 *  and OpenCode's (src/acp-compaction.ts). */
const COMPACTION_TITLE = "Compact conversation";

/** Whether a step is the agent compacting the conversation (/compact, or on its own). */
export function isCompaction(call: ToolCall): boolean {
  return call.kind === "think" && call.title === COMPACTION_TITLE;
}

/** What a web step acted on: the page a fetch read, or what a web search looked for. Agents name
 *  them only in the call's input, not always in its title (Kiro titles every fetch "Fetching web
 *  content", Kiro 3 "Fetch URL"); Claude's web search comes as a fetch, Kiro's fetch as a read,
 *  and a Codex search item names what it did in its action (searched, opened a page). */
export type WebStep = { kind: "page"; url: string } | { kind: "search"; query?: string };

export function webStep(call: ToolCall): WebStep | null {
  if (call.kind === "execute" || call.kind === "edit" || call.kind === "delete" || call.kind === "move") return null;
  const input = (call.rawInput ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const action = input.action && typeof input.action === "object" ? input.action as Record<string, unknown> : undefined;
  if (call.kind === "search" && action && typeof action.type === "string") {
    if (action.type === "openPage") return webURL(action.url) ? { kind: "page", url: webURL(action.url)! } : null;
    if (action.type === "findInPage") return null;
    const queries = Array.isArray(action.queries) ? action.queries.flatMap((query) => text(query) ?? []) : [];
    return { kind: "search", query: text(action.query) ?? (queries.length > 0 ? queries.join(", ") : undefined) ?? text(input.query) };
  }
  if (/web[ _-]?search|searching the web/i.test(call.title) || (call.kind === "fetch" && /^search\b/i.test(call.title))) {
    return { kind: "search", query: text(input.query) };
  }
  const url = webURL(input.url);
  if (url && (call.kind === "fetch" || call.kind === "read" || /fetch/i.test(call.title))) return { kind: "page", url };
  return null;
}

function webURL(value: unknown): string | undefined {
  return typeof value === "string" && /^https?:\/\/\S+$/i.test(value.trim()) ? value.trim() : undefined;
}

/** What a step did, as its line and the summaries count it: a web page read is a fetch and a
 *  web search a search, whatever kind the agent gave them. */
export function stepKind(call: ToolCall): ToolCall["kind"] {
  const web = webStep(call);
  return web ? (web.kind === "page" ? "fetch" : "search") : call.kind;
}

/** A page's address in a step's line: its site and path without the scheme; where that is long
 *  the query goes and the path is cut in the middle, so the end that tells a site's pages apart
 *  stays. */
export function pageName(url: string, limit = 64): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const host = parsed.host.replace(/^www\./, "");
  const path = parsed.pathname === "/" ? "" : parsed.pathname;
  if (host.length + path.length + parsed.search.length <= limit) return `${host}${path}${parsed.search}`;
  const query = parsed.search ? "?…" : "";
  if (host.length + path.length + query.length <= limit) return `${host}${path}${query}`;
  const room = Math.max(12, limit - host.length - query.length - 2);
  let tail = "";
  for (const segment of path.split("/").filter(Boolean).reverse()) {
    if (tail.length + segment.length + 1 > room) break;
    tail = `/${segment}${tail}`;
  }
  return `${host}/…${tail || path.slice(-room)}${query}`;
}

/** A tool call as one line: a verb and what it acted on. */
export function describeCall(call: ToolCall, cwd?: string): { verb: string; target: string } {
  const web = webStep(call);
  if (web?.kind === "page") return { verb: "Fetched", target: web.url };
  if (web) return { verb: "Searched", target: web.query ? `the web for ${web.query}` : "the web" };
  if (isCompaction(call)) {
    // Claude says how far it got the context down.
    const output = (call.rawOutput ?? {}) as { preTokens?: unknown; postTokens?: unknown };
    const tokens = typeof output.preTokens === "number" && typeof output.postTokens === "number"
      ? ` · ${tokenText(output.preTokens)} → ${tokenText(output.postTokens)} tokens` : "";
    return { verb: "Compacted", target: `the conversation${tokens}` };
  }
  const input = (call.rawInput ?? {}) as Record<string, unknown>;
  const command = Array.isArray(input.command) ? input.command.join(" ") : typeof input.command === "string" ? input.command : undefined;
  const paths = call.locations.map((location) => location.path);
  const diffPaths = call.content.flatMap((entry) => (entry.type === "diff" ? [entry.path] : []));
  const verb = call.kind ? VERBS[call.kind] : undefined;
  if (call.kind === "execute" && command) return { verb: "Ran", target: command };
  const files = [...new Set([...diffPaths, ...paths])];
  if (verb && files.length > 0) return { verb, target: files.map((path) => shortPath(path, cwd)).join("  ") };
  if (verb) return { verb, target: stripVerb(call.title) };
  return { verb: "", target: call.title };
}

function stripVerb(title: string): string {
  return title.replace(/^(Read|Reading|Edit|Editing|Search|Searching|Run|Running|Fetch|Fetching)\s+/i, "");
}

/** A path as people read it in a line: relative where it is under the working directory. */
/** One line of a command or title for a tool's row: whitespace runs as one space, cut at a
 *  character (never inside one) with an ellipsis. */
export function oneLine(text: string, limit = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;
  const characters = segmenter ? [...segmenter.segment(flat)].map((part) => part.segment) : [...flat];
  return characters.length > limit ? `${characters.slice(0, limit).join("").trimEnd()}…` : flat;
}

export function shortPath(path: string, cwd?: string): string {
  if (cwd && path.startsWith(cwd.endsWith("/") ? cwd : `${cwd}/`)) return path.slice(cwd.length).replace(/^\//, "");
  const parts = path.split("/");
  return parts.length > 3 ? parts.slice(-3).join("/") : path;
}

/** Output an agent wrapped in one markdown fence (Claude's ```\n…\n```), without the fence. */
export function unfenced(text: string): string {
  const match = text.match(/^\s*(`{3,}|~{3,})[^\n`]*\n([\s\S]*?)\n?\1\s*$/);
  return match && !match[2].includes(match[1]) ? match[2] : text;
}

export function toolOutput(call: ToolCall): string {
  const text = call.content
    .map((entry) => (entry.type === "content" && entry.content.type === "text" ? unfenced(entry.content.text) : ""))
    .filter(Boolean)
    .join("\n");
  if (text) return text;
  const output = call.rawOutput as { stdout?: unknown; output?: unknown; formatted_output?: unknown } | string | undefined;
  if (typeof output === "string") return output;
  for (const key of ["formatted_output", "stdout", "output"] as const) {
    const value = output?.[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

/** A command's exit code, when the agent says it: Codex in its raw output, Claude in its text
 *  ("Exit code 1"). */
export function exitCode(call: ToolCall): number | null {
  const raw = call.rawOutput as { exit_code?: unknown; exitCode?: unknown; metadata?: { exit_code?: unknown } } | undefined;
  for (const value of [raw?.exit_code, raw?.exitCode, raw?.metadata?.exit_code]) {
    if (typeof value === "number") return value;
  }
  const match = toolOutput(call).match(/\bexit(?:ed with)?(?: code|\s+status)?:?\s+(\d{1,3})\b/i);
  return match ? Number(match[1]) : null;
}

/** "2m 14s", "12s". */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

/** When the session's log says each turn began and ended (the host's /api/turn-times), oldest
 *  first. */
export type TurnTimes = Array<{ startedAt: number; endedAt?: number; diffs?: Array<{ path: string; oldText: string | null; newText: string }> }>;

/** Turns replayed from a session's history have no times; the log has them (C5): a page opened
 *  again shows each turn's work line and time as it did live. The log and the replay are lined
 *  up from their ends (the log can begin later than the session), and only a turn the log saw
 *  end gets its times; a turn that has its own keeps them. The turn under way when the page opened
 *  began when the log says, not with the first thing the page saw of it. `since`: how many of the
 *  turns began after the log was read, which it does not have. */
export function withTurnTimes<T extends Pick<Turn, "startedAt" | "endedAt" | "changes" | "user">>(turns: T[], times: TurnTimes, since = 0): T[] {
  if (times.length === 0) return turns;
  const offset = turns.length - since - times.length;
  return turns.map((turn, index) => {
    const time = times[index - offset];
    if (time && time.endedAt === undefined && index === turns.length - 1 && turn.user && turn.user.at === undefined
      && (turn.startedAt === undefined || turn.startedAt > time.startedAt)) return { ...turn, startedAt: time.startedAt };
    if (!time || time.endedAt === undefined || turn.startedAt !== undefined || turn.endedAt !== undefined) return turn;
    // What it changed too, when the replay left its edits out (the log keeps each diff whole).
    const changes = turn.changes.length === 0 && time.diffs?.length
      ? changesOf([{ content: time.diffs.map((diff) => ({ type: "diff" as const, ...diff })) } as unknown as ToolCall])
      : turn.changes;
    return { ...turn, startedAt: time.startedAt, endedAt: time.endedAt, changes };
  });
}

/** Whether `turn` is the one a work row that started at `since` stands for: it began then or after
 *  (a little before, for clocks apart). A turn with no time of its start is never taken for it. */
export function liveTurnIsSince(turn: Pick<Turn, "startedAt">, since: string | undefined): boolean {
  if (!since) return true;
  const started = Date.parse(since);
  if (!Number.isFinite(started)) return true;
  return turn.startedAt !== undefined && turn.startedAt >= started - 5_000;
}

/** A turn's steps from `from` on (a record page's Working block that began at a post): those after
 *  the last step that began before it. A step without a time (a remark) goes with the one before
 *  it; without `from`, all of them. */
export function stepsSince(steps: Step[], from: string | undefined): Step[] {
  const at = from ? Date.parse(from) : NaN;
  if (!Number.isFinite(at)) return steps;
  const began = (step: Step) => (step.type === "tool" ? step.call.startedAt : step.type === "thought" ? step.startedAt : undefined);
  const before = steps.findLastIndex((step) => { const time = began(step); return time !== undefined && time < at; });
  return steps.slice(before + 1);
}

/** What an agent last wrote in the turn under way, for a project page to show under its Working
 *  line, outside the fold (Peter, 2026-12-04: a worker's result sat hidden in the fold while it
 *  kept watching a deploy): the text it is writing, else its latest remark, of the steps from
 *  `from` on (a Working block that began at a post). Only the latest, whatever its length, each
 *  in the place of the one before (Peter, 2026-12-19: the first stayed while newer ones came);
 *  `writing` while it is the answer being written. */
export function latestSaid(turn: Pick<Turn, "steps" | "answer">, from?: string): { id: string; text: string; writing: boolean } | undefined {
  // Read where agents of a project write, so the mark a quiet turn ends on is no text of it.
  const said = withoutQuietMark(turn.answer);
  const answer = said.map((item) => item.text).join("").trim();
  if (answer) return { id: said[0].id, text: answer, writing: true };
  const steps = stepsSince(turn.steps, from);
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index];
    if (step.type === "remark" && step.text.trim()) return { id: step.id, text: step.text.trim(), writing: false };
  }
  return undefined;
}
