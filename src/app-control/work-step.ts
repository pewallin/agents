// What a page's work line says a subagent does right now (acp-host.ts writes it to now.json):
// plain words by the kind of tool it runs, never the tool's own title or command (Peter,
// 2026-12-06: "B=/Users/peter/.agents/agents-app/bin/agents-ap…" was too much). Steps of one kind
// in a row are one step with a count ("Reading 3 files"); the whole command is in the fold.

type Update = Record<string, unknown>;

/** What the line says while the agent waits for the user to allow a step. */
export const WAITING_FOR_YOU = "Waiting for you to allow a step";

/** The words for steps of a kind, one or several. */
const WORDS: Record<string, (count: number) => string> = {
  read: (n) => (n > 1 ? `Reading ${n} files` : "Reading a file"),
  edit: (n) => (n > 1 ? `Editing ${n} files` : "Editing a file"),
  delete: (n) => (n > 1 ? `Deleting ${n} files` : "Deleting a file"),
  move: (n) => (n > 1 ? `Moving ${n} files` : "Moving a file"),
  search: (n) => (n > 1 ? `Searching (${n})` : "Searching"),
  execute: (n) => (n > 1 ? `Running ${n} commands` : "Running a command"),
  fetch: (n) => (n > 1 ? `Fetching ${n} pages` : "Fetching a page"),
  think: () => "Thinking",
  switch_mode: () => "Switching mode",
  other: (n) => (n > 1 ? `Using ${n} tools` : "Using a tool"),
  "agents:post": (n) => (n > 1 ? `Posting (${n})` : "Posting"),
  "agents:ask": () => "Asking",
  "agents:report": () => "Reporting to the coordinator",
  "agents:send": (n) => (n > 1 ? `Messaging threads (${n})` : "Messaging a thread"),
  "agents:spawn": (n) => (n > 1 ? `Starting ${n} threads` : "Starting a thread"),
  "agents:edit": () => "Editing a post",
  "agents:close": (n) => (n > 1 ? `Closing ${n} threads` : "Closing a thread"),
  "agents:other": () => "Running agents",
};

const AGENT_VERBS: Record<string, string> = {
  post: "post", ask: "ask", report: "report", send: "send", steer: "send", spawn: "spawn", new: "spawn",
  edit: "edit", close: "close", resolve: "close",
};

/** A command an execute step runs, from its input or its title. */
function commandOf(update: Update): string {
  const raw = update.rawInput as { command?: unknown; cmd?: unknown } | undefined;
  const command = raw?.command ?? raw?.cmd;
  if (Array.isArray(command)) return command.map(String).join(" ");
  if (typeof command === "string") return command;
  return typeof update.title === "string" ? update.title : "";
}

/** An agents CLI command's kind ("agents:post"), or none for another command. */
export function agentsCommandKind(command: string): string | undefined {
  if (!/agents-app-control|(^|[\s/;&|"'])agents["']?(\s|$)/.test(command)) return undefined;
  // `agents post …` (also through a variable, `$B post`), or `send …` right after the CLI.
  const verb = /(?:^|\s)agent\s+([a-z-]+)/.exec(command)?.[1]
    ?? /(?:agents-app-control|agents)["']?\s+([a-z-]+)/.exec(command)?.[1];
  const kind = verb ? AGENT_VERBS[verb] : undefined;
  return `agents:${kind ?? "other"}`;
}

/** Follows one session's steps and says each in plain words; a new turn starts it afresh. */
export class WorkSteps {
  private kinds = new Map<string, string>();
  private group?: { kind: string; ids: Set<string> };

  /** The line for this update, or none when it changes nothing. */
  next(update: Update): string | undefined {
    const what = update.sessionUpdate;
    if (what === "agent_thought_chunk") return "Thinking";
    if (what === "agent_message_chunk") return "Writing";
    if (what !== "tool_call" && what !== "tool_call_update") return undefined;
    const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
    let kind = this.kinds.get(id);
    if (!kind || (kind === "execute" && update.rawInput)) {
      const toolKind = typeof update.kind === "string" && WORDS[update.kind] ? update.kind : kind ?? "other";
      kind = toolKind === "execute" ? agentsCommandKind(commandOf(update)) ?? "execute" : toolKind;
      if (id) this.kinds.set(id, kind);
    }
    if (update.status === "completed" || update.status === "failed") return undefined;
    if (!this.group || this.group.kind !== kind) this.group = { kind, ids: new Set() };
    this.group.ids.add(id || String(this.group.ids.size));
    return WORDS[kind](this.group.ids.size);
  }

  /** The line while a permission waits on the user's answer (Peter, 2026-12-08: "Running 2
   *  commands" stood while it waited on him). */
  waiting(): string {
    return WAITING_FOR_YOU;
  }

  /** The line once the user answered: the step it was on, if it was on one. */
  resumed(): string | undefined {
    return this.group ? WORDS[this.group.kind](this.group.ids.size) : undefined;
  }

  /** A turn's end: its steps are done, the next turn counts from none. */
  reset(): void {
    this.group = undefined;
    this.kinds.clear();
  }
}
