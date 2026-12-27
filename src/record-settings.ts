// What a record's page shows and offers of its agent's settings (Project Agent Settings), as
// `agents watch` says it (app-control/record-watch.ts recordSettings) and the page draws it
// (web/acp-view/src/record-page.ts). Pure types, so both import them.

/** One of what a setting offers: what the CLI takes, and what the page calls it. */
export interface Choice { value: string; name: string }

/** Something always allowed, as the Approvals menu lists it: `code` when it is a command, and a fact
 *  about it on a second line. `id` is what takes it back. */
export interface AllowedRow { id: string; title: string; code?: boolean; detail?: string }

/** An agent and how it runs. */
export interface AgentSetting {
  /** The command its TUI runs, as its profile has it; empty while the project has no agent. */
  agent: string;
  name: string;
  model?: string;
  effort?: string;
  /** Whether the agent takes a model, an effort. */
  takes: { model: boolean; effort: boolean };
  /** Why it takes no effort here (the agent has none, or Kiro's Auto model): said on the dimmed chip. */
  effortWhy?: string;
  /** Its approval level, always said: the chosen one, else what its command gives; its levels, mildest first. */
  approvals?: { value: string; levels: Choice[] };
  /** Why it has no approval level (Pi asks about nothing). */
  approvalsWhy?: string;
}

/** What the row under a record's field shows. */
export interface RecordSettings extends AgentSetting {
  /** Where it comes from: a thread follows the workers, which follow the coordinator. */
  from: "coordinator" | "workers" | "thread";
  /** A thread's page: whether it follows the workers. */
  follows?: boolean;
  workers: AgentSetting & { follows: boolean };
  /** Another agent than the chosen one ends the turn it is in, then hands over (switching). */
  running?: { name: string; switching?: boolean };
  /** Each agent's models and efforts, by its name ("claude", "kiro"), as it last offered them. */
  choices: Record<string, { model?: Choice[]; effort?: Choice[] }>;
  /** Compact when resting (Peter, 2026-12-09): this record's, where it comes from, the workers'
   *  default, and why its agent cannot compact (the choice is then dimmed with it). */
  restCompact?: RestCompact;
  /** The coordinator's page: how it takes its threads' notes, and who screens them. */
  notes?: NoteSettings;
  /** The coordinator's page: whether other projects' agents reach this one, and its agents them. */
  otherProjects?: "allowed" | "off";
  /** What the project's agents may always do on this computer, the newest first (docs/approvals.md).
   *  Not the app's own commands: those are asked, and taken back, in the app. */
  allowed?: AllowedRow[];
}

/** How the coordinator takes its threads' notes (note-screening.ts, Peter 2026-12-20): screened by
 *  a cheap model, all held for its next line, or every one let in. The agent that screens (the
 *  chosen one, else `fallback`: the coordinator's when it can, else Claude) and its model when chosen. */
export interface NoteSettings { mode: "screen" | "hold" | "always"; agent: string; chosen?: string; model?: string; agents: string[]; fallback: string }

/** Whether a record compacts when it rests, and where that comes from. */
export interface RestCompact { on: boolean; from: "coordinator" | "workers" | "thread"; workers: boolean; why?: string }
