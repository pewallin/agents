// The shapes the project and thread code passes around: what tmux says of a pane, what a project
// and its threads keep on disk, and a command as the CLI read it. Types only.
import type { ThreadReport } from "./thread-state.js";

export type { ReportEntry, ThreadReport, ThreadState } from "./thread-state.js";

/** A pane as an agent or the app names it: "%5", "local:%5", or the app's own object. */
export type PaneRef = string | { hostID?: string; paneID?: string } | undefined;

/** A command's options by name, as the command line had them: text, `true` for one without a value,
 *  a list for one that may be repeated. Whoever reads one says which it takes. */
export type CommandParams = Record<string, any>;

/** One pane in tmux with its coordination options (program.ts, coordinationPaneRecords). An option
 *  the pane does not have is an empty string, as tmux prints it. */
export interface PaneRecord {
  paneID: string;
  sessionName: string;
  sessionID: string;
  windowID: string;
  windowName: string;
  uuid: string;
  parent: string;
  task: string;
  role: string;
  program: string;
  reportState: string;
  /** Seconds, 0 when it never reported. */
  reportAt: number;
  tabOf: string;
  currentCommand: string;
  inMode: boolean;
  dead: boolean;
  panePid: number;
  title?: string;
}

/** The folder a project works in, and its repository wherever it is checked out. */
export interface ProjectFolder { folder?: string; repo?: string }

/** A project's program.json. */
export interface ProgramMeta extends ProjectFolder {
  name?: string;
  language?: string;
  created?: string;
  archived?: string | boolean;
  /** "off": no other project's agents reach this one, nor its agents them (peers.ts). */
  otherProjects?: "off";
  /** Made with a start message, and whether it asks for a goal (start-message.ts). */
  startMessage?: "ask" | "goal";
  /** The address of the hub that keeps this project, for a runner's copy of it (docs/runner.md). */
  runsFor?: string;
}

/** How a thread ended (task.json `outcome`). */
export interface ThreadOutcome { kind: string; at: string; why?: string; by?: string; who?: string }

/** A thread's task.json: what was said when it was made and since; everything else is derived. */
export interface TaskMeta {
  task?: string;
  title?: string;
  createdAt?: string;
  cwd?: string;
  launchCommand?: string;
  parentUUID?: string;
  /** The thread it is part of, for a sub-worker's. */
  parentTask?: string;
  adopted?: boolean;
  spawns?: number;
  resolved?: string;
  outcome?: ThreadOutcome;
  [field: string]: unknown;
}

/** A thread's report.json, as its worker wrote it and the supervisor kept it since. */
export interface TaskReport extends ThreadReport {
  task?: string;
  outputs?: string[];
  details?: string;
  pane?: string;
  /** The sha1 of the rendering last written to report.md (briefs.ts, writeTaskReport). */
  renderedHash?: string;
  /** Its done came while words still waited for it, and its coordinator holds it until it hears more
   *  (stillWaitsLine): a done that then stands without another report is told to it. */
  held?: boolean;
  session?: { agent: string; sessionId: string; file: string };
}

/** A thread's files (program.ts, taskPaths). */
export interface TaskPaths { dir: string; brief: string; report: string; summary: string; reportJSON: string; meta: string; cli: string }

/** Why a command failed, as it prints it. */
export interface CommandError { code?: string; message?: string; [detail: string]: unknown }

/** What a command prints: one JSON line. */
export interface CommandResponse {
  id?: string;
  ok?: boolean;
  // Each command's own result.
  result?: any;
  error?: CommandError;
  [field: string]: unknown;
}

/** An error of Node's own, with its code. */
export type CodedError = Error & { code?: string; connected?: boolean };

/** A command as the CLI read it from its command line (command.ts): what it runs, with the words
 *  that came without an option's name, and its options. */
export type AgentCommand =
  | { kind: "help"; topic?: string }
  | { kind: "ls" }
  | { params: CommandParams } & (
    | { kind: "feedback"; happened: string }
    | { kind: "pending"; ask: string }
    | { kind: "invoke"; controlID: string }
    | { kind: "socket"; method: string; wait?: string }
    | { kind: "workspace-placement"; placement: "tab" | "split" }
    | { kind: "agent-spawn"; prompt: string }
    | { kind: "agent-respawn"; task: string }
    | { kind: "agent-title"; task: string; title: string }
    | { kind: "agent-reopen"; task: string; why: string }
    | { kind: "agent-language"; language: string }
    | { kind: "agent-memory"; action: import("./verbs.js").MemoryAction; name: string }
    | { kind: "agent-steps"; steps: string[] }
    | { kind: "agent-name"; name: string }
    | { kind: "agent-pane"; pane: string }
    | { kind: "agent-delivery"; id: string }
    | { kind: "agent-watch"; label: string }
    | Each<"agent-serve" | "agent-report" | "agent-ask" | "agent-notify" | "agent-post" | "agent-edit" | "agent-send" | "agent-remind", { text: string }>
    | Each<"agent-wait" | "agent-close" | "agent-resolve" | "agent-remove", { tasks: string[] }>
    | Each<"activity" | "review" | "workspace-new" | "surface-run" | "mcp" | "agent-status" | "agent-quiet" | "agent-archive" | "agent-protocol" | "agent-supervise">
  );
/** One command for each of the kinds, so that a check of `kind` leaves the one it names. */
type Each<Kind, Words = object> = Kind extends string ? { kind: Kind } & Words : never;

/** The command of one kind, as what runs it takes it. */
export type CommandOf<Kind extends AgentCommand["kind"]> = Extract<AgentCommand, { kind: Kind }>;

/** Where a message to an agent stands (delivery.ts says what each state means). */
export interface MessageRecord {
  id: string;
  program?: string;
  target?: string;
  task?: string;
  pane?: string;
  from?: string;
  mode?: string;
  state?: string;
  line?: string;
  reason?: string;
  question?: boolean;
  /** The question it answers. */
  replyTo?: string;
  supersedes?: string;
  supersededBy?: string;
  /** An answer to a question that was closed when it came. */
  late?: boolean;
  /** False for a rider: it starts no turn of its own. */
  wake?: boolean;
  cancelledAt?: string;
  /** The file that holds it, when it was too long for its line. */
  file?: string;
  /** The Codex thread it was steered into. */
  threadId?: string;
  /** When it was cancelled though it had reached its agent. */
  cancellationRequested?: string;
  createdAt?: string;
  updatedAt?: string;
  turnId?: string;
  harness?: string;
  inbox?: string;
  requeue?: MessageRequeue;
  history?: Array<{ at: string; state: string; detail?: string }>;
  [field: string]: unknown;
}

/** What a steered line needs to go in as a queued one when its turn ends first. */
export interface MessageRequeue { text: string; summary: string; event?: MessageEvent }

/** What an envelope says of a message (messages.ts, messageEvent). */
export interface MessageEvent {
  kind?: string;
  from?: string;
  words?: "verbatim" | "data";
  thread?: string;
  replyTo?: string;
  own?: boolean;
  /** Where the user wrote it (sentFromText). */
  sentFrom?: string;
}

/** A line in an agent's queue. */
export interface QueuedMessage {
  id?: string;
  summary: string;
  text: string;
  event?: MessageEvent;
  tries?: number;
  /** When a rider goes in by itself (ms). */
  due?: number;
  held?: boolean;
  screened?: string;
  /** What the coordinator itself still asks the user in the project chat, for its screening. */
  stillAsks?: string;
  /** What its agent asked to be told (a reminder, the end of a watch): it starts one that rested. */
  starts?: boolean;
  /** Was to go in at once, but no agent stood there to take it yet: what is steered after it goes
   *  behind it, never past it. */
  atOnce?: boolean;
  /** Goes in after the user's own words, for knowing only. */
  riding?: boolean;
  /** The user's own words it passes on from another project or thread (peers.ts): each goes in an
   *  envelope of its own, verbatim, before the agent's text. */
  said?: PassedOn[];
}

/** Words of the user's a message passes on, with where they said them. */
export interface PassedOn { id: string; at: string; in: string; text: string; sentFrom?: string }

/** One of the app's commands, as `control.list` answers it. */
export interface ControlDescriptor {
  id: string;
  title?: string;
  summary?: string;
  isEnabled?: boolean;
  disabledReason?: string;
  arguments?: Array<{ name: string; isRequired?: boolean; allowedValues?: string[]; summary?: string }>;
}

/** A session of a task or a coordinator, as sessions.jsonl and coordinators.jsonl keep it. */
export interface SessionLine {
  at: string;
  via?: string;
  agent: string;
  session: string;
  cwd?: string;
  uuid?: string;
}

/** A thread as its folder has it: its files, and what task.json and report.json hold. */
export interface TaskRow { task: string; files: TaskPaths; meta: TaskMeta; report: TaskReport | undefined }

/** A worker's question and its answer (questions.ts says what each state means). */
export interface Question {
  id: string;
  task: string;
  from: string;
  /** "user", else the @agents_uuid of the coordinator it asks. */
  to: string;
  text: string;
  askedAt: string;
  state: "open" | "answered" | "closed";
  editedAt?: string;
  blocking?: boolean;
  answer?: QuestionAnswer & { at: string };
  closedAt?: string;
  closedReason?: string;
}

export interface QuestionAnswer { via?: string; from?: string; messageId?: string; text?: string; file?: string }

/** A reminder or a watch, as .watches/<id>.json keeps it (watch.ts); times in ms. */
export type Watch = Reminder | CommandWatch | PollWatch;

interface WatchBase { id: string; target: string; createdAt: number; label?: string; text?: string; dueAt?: number; every?: number; until?: string }

export interface Reminder extends WatchBase { kind: "remind"; text: string; dueAt: number }

export interface CommandWatch extends WatchBase, WatchProcess {
  kind: "cmd";
  id: string;
  label: string;
  cmd: string;
  cwd: string;
  deadline: number;
  startedAt?: number;
}

export interface PollWatch extends WatchBase {
  kind: "poll";
  label: string;
  cmd: string;
  cwd: string;
  deadline: number;
  every: number;
  until: string;
  nextAt: number;
  polls?: number;
  firstOutput?: string;
}

/** The shell a watch started, as it was when it started: only that one may be stopped. */
export interface WatchProcess { id: string; pid?: number; pgid?: number; lstart?: string }

/** What the supervisor keeps of a worker between its ticks, as .run/workers.json has it. */
export interface TrackedWorker {
  status?: string;
  /** Its last sign of life (ms). */
  activityAt?: number;
  /** When a line it was given proved not begun on (ms). */
  notTakenAt?: number;
  task?: string;
  uuid?: string;
  /** Its coordinator, by uuid. */
  parent?: string;
  /** The agent session it runs. */
  session?: string;
  /** When its turn began, and when it was last given something to work on (ms). */
  workingSince?: number;
  inputAt?: number;
  /** What its screen last showed as life (stalled.ts). */
  seen?: string;
  /** Ticks in a row it has waited at its prompt. */
  promptTicks?: number;
  /** Its provider makes it wait (a rate limit). */
  waitsOut?: boolean;
  /** It stands at a permission or a choice. */
  waitsOnChoice?: boolean;
  /** What its coordinator was sent of its silence and of its choice, taken back when over. */
  stalledMessage?: string;
  waitsMessage?: string;
  [field: string]: unknown;
}

/** How a subagent starts (home.ts, startSubagent): its TUI command, and why it began. */
export interface SubagentStart { command?: string; agent?: string; start?: "fresh" | "continued" | "replaced"; why?: string }
