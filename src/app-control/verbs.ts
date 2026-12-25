import { catalogCommands } from "./catalog.js";

// The words that start a command of the agents CLI, apart from `agents app ...`: an agent's own
// verbs (`agents post`, run by src/app-control) and the CLI's other commands an agent reaches for
// (`agents session-log`). One list, read by src/cli.ts to route a command line and by an
// `agents app ...` command line that names one of them, which answers with the form to run.
export const AGENT_VERBS: ReadonlySet<string> = new Set([
  "post", "report", "ask", "send", "steps", "edit", "quiet", "notify", "resolve", "status", "wait",
  "spawn", "respawn", "remind", "watch", "close", "reopen", "title", "name", "language", "memory", "delivery",
  "pane", "serve", "feedback", "mcp", "remove", "archive", "protocol", "supervise",
]);

/** What `agents memory` does (memory.ts). */
export const MEMORY_ACTIONS = ["add", "replace", "drop", "list", "check"] as const;
export type MemoryAction = (typeof MEMORY_ACTIONS)[number];
export const isMemoryAction = (word: string | undefined): word is MemoryAction => (MEMORY_ACTIONS as readonly (string | undefined)[]).includes(word);

export const CLI_COMMANDS: ReadonlySet<string> = new Set([
  "session-log", "threads", "history", "project", "diagnostics", "doctor", "setup",
]);

// How many letters one word needs changed to be another: the nearest command or task to a wrong one.
export function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const kept = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = kept;
    }
  }
  return row[b.length];
}

// A command line that names no command: one short line naming the nearest one and where the list
// is, not the whole usage text (agents got screens of it for one wrong word, and tried again).
export function unknownCommand(words: string[], nearest: string | undefined, list: string): string {
  return `No command '${words.filter(Boolean).join(" ")}'.${nearest ? ` Did you mean \`${nearest}\`?` : ""} ${list}`;
}

function nearest(wanted: string, candidates: string[], slack: number): string | undefined {
  const word = wanted.trim().toLowerCase();
  if (!word) return undefined;
  const best = candidates
    .map((candidate) => ({ candidate, distance: editDistance(word, candidate) }))
    .sort((a, b) => a.distance - b.distance)[0];
  return best && best.distance <= Math.max(slack, Math.floor(best.candidate.length / 3)) ? best.candidate : undefined;
}

// The verb or CLI command nearest to a wrong one (`agents sesion-log`: agents session-log).
export function nearestVerb(wanted: string | undefined): string | undefined {
  const found = nearest(String(wanted ?? ""), [...AGENT_VERBS, ...CLI_COMMANDS], 2);
  return found ? `agents ${found}` : undefined;
}

// The app's nouns (pane, surface, workspace, ...), from the command catalog.
export function appCommandIDs(): Set<string> {
  return new Set(((catalogCommands() as Array<{ id: string }> | null) ?? []).map((command) => String(command.id)));
}

export function appNouns(): Set<string> {
  return new Set(((catalogCommands() as Array<{ id: string }> | null) ?? []).map((command) => String(command.id).split(".")[0]));
}

// The app command nearest to `<noun> <verb>` (surface read-text: agents app surface read).
export function nearestAppCommand(wanted: string): string | undefined {
  const ids = ((catalogCommands() as Array<{ id: string }> | null) ?? []).map((command) => String(command.id).replace(".", " "));
  const found = nearest(wanted, ids, 3);
  return found ? `agents app ${found}` : undefined;
}
