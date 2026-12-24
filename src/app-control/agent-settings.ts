// A project's agent settings (Project Agent Settings, 2026-12-03): the agent, model and effort its
// coordinator runs, those its workers run, and a thread's own where it differs. Chosen by the user
// in the row under a project page's field (`agents project set`); read here whenever a subagent
// starts in the agents' home.
//
//   program.json  { agent, model?, effort?, approvals?, earlier?, workers?: { agent, model?, effort?, approvals?, earlier? } }
//   task.json     { agent?, model?, effort?, approvals?, earlier? }    only when the thread differs; else it follows
//
// `earlier` keeps, by agent name, the model, effort and level an agent had when another was chosen,
// so that choosing it again brings them back.
//
// `agent` is the command its TUI runs ("kiro-cli chat", "claude"), as New Project chose it from the
// agent profiles. There is no built-in default: a project that names none (made before the setting
// was) goes on with the agent it last ran, and one that never ran any starts nothing until the user
// chooses. A model or effort left out is the agent's default. Workers without a setting of
// their own run as the coordinator does.
import fs from "node:fs";
import path from "node:path";
import { normalizeAgentName } from "../agent-registry.js";
import { commandWords } from "../command-words.js";
import { sessionLogsRoot } from "../session-log.js";
import { withLock } from "./file-lock.js";
import { changeJSON, readJSON, writeFileAtomic } from "./program.js";
import { readRuns, recordDir } from "./record.js";
import { kiroSetting } from "../kiro-sessions.js";
import { approvalsConfigOption } from "../acp-launch-settings.js";

/** What is said when something would start in a project no agent was chosen for: nothing picks one
 *  for the user (Peter, 2026-12-22: Kiro had stood in as the default, "why even have one?"). */
export const NO_AGENT = "No agent is chosen for this project. Choose one under the field, then send again";

export interface AgentChoice {
  /** The command its TUI runs; empty while the project has no agent. */
  agent: string;
  model?: string;
  effort?: string;
  /** The approval level, in the agent's own terms (APPROVALS); none: as its command says. */
  approvals?: string;
}

export type SettingsSource = "coordinator" | "workers" | "thread";

export interface EffectiveSettings extends AgentChoice {
  /** Where the choice comes from: a thread follows the workers, which follow the coordinator. */
  from: SettingsSource;
  /** The command a subagent starts with: the agent's, with its own options for model and effort. */
  command: string;
}

/** How each agent's TUI takes a model and an effort. An agent left out takes neither. */
const FLAGS: Record<string, { model?: string[]; effort?: string[] | "codex" }> = {
  claude: { model: ["--model"], effort: ["--effort"] },
  codex: { model: ["--model", "-m"], effort: "codex" },
  kiro: { model: ["--model"], effort: ["--effort"] },
  opencode: { model: ["--model", "-m"] },
  copilot: { model: ["--model"], effort: ["--effort", "--reasoning-effort"] },
  pi: { model: ["--model"], effort: ["--thinking"] },
};

/** The effort levels each agent's command takes, as its own documentation lists them: what the
 *  Effort menu offers until one of its sessions has said which levels it has. */
export const EFFORT_LEVELS: Record<string, string[]> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["minimal", "low", "medium", "high", "xhigh"],
  kiro: ["low", "medium", "high", "xhigh", "max"],
  copilot: ["low", "medium", "high", "xhigh"],
  pi: ["off", "minimal", "low", "medium", "high", "xhigh"],
};

/** Why the agent of `command` with `model` takes no effort, or nothing when it takes one. */
export function noEffortReason(command: string, model: string | undefined, name: string, setting: (key: string) => string | undefined = kiroSetting): string | undefined {
  const agent = agentOf(command);
  if (!FLAGS[agent]?.effort) return `${name} has no effort setting.`;
  // Kiro's Auto picks the model for each turn, and takes no effort (kirodotdev/Kiro#11873). Its
  // model is the one chosen here, else the command's, else Kiro's own default.
  if (agent === "kiro") {
    const words = command.trim().split(/\s+/);
    const at = words.indexOf("--model");
    const inline = words.find((word) => word.startsWith("--model="))?.slice("--model=".length);
    const runs = model ?? inline ?? (at >= 0 ? words[at + 1] : undefined) ?? setting("chat.defaultModel");
    if (!runs || runs.toLowerCase() === "auto") return "Kiro's Auto model takes no effort. Choose a model to set one.";
    // A subagent runs in its view, through `kiro-cli acp`: its ACP agent has no effort setting, but
    // the server takes one as `acp --effort` on its V2 engine (kiroAcpArgs), for the whole process.
    const named = words.find((word) => word.startsWith("--agent-engine="))?.slice("--agent-engine=".length)
      ?? (words.includes("--agent-engine") ? words[words.indexOf("--agent-engine") + 1] : undefined)
      ?? (words.includes("--v3") ? "v3" : words.includes("--v2") ? "v2" : words.includes("--v1") ? "v1" : undefined)
      ?? setting("chat.agentEngine");
    if ((named ?? setting("acp.agentEngine") ?? "v2") !== "v2") return "Kiro's V3 engine takes no effort from here. It does on V2.";
  }
  return undefined;
}

/** What a model or an effort may be: one word a command line carries as it is. */
const VALUE = /^[A-Za-z0-9._:/@+[\]-]{1,120}$/;

export function validValue(value: string | undefined): boolean {
  return value === undefined || VALUE.test(value);
}

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && value.trim() !== "default" ? value.trim() : undefined;
}

/** The model, effort and level each agent had when another was chosen, by the agent's name. */
function earlierOf(value: unknown): Record<string, Record<string, string>> {
  return value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, Record<string, string>>) } : {};
}

function choiceOf(object: Record<string, unknown> | undefined): AgentChoice | undefined {
  const agent = typeof object?.agent === "string" && object.agent.trim() ? object.agent.trim() : undefined;
  if (!agent) return undefined;
  const model = clean(object?.model);
  const effort = clean(object?.effort);
  const approvals = clean(object?.approvals);
  return { agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(approvals ? { approvals } : {}) };
}

/** The agent's normalized name ("kiro", "claude"), from its command. */
export function agentOf(command: string): string {
  return normalizeAgentName(commandWords(command)[0]) ?? "";
}

/** Whether the agent of `command` takes a model, an effort. */
export function agentTakes(command: string): { model: boolean; effort: boolean } {
  const flags = FLAGS[agentOf(command)];
  return { model: Boolean(flags?.model), effort: Boolean(flags?.effort) };
}

/** The command with the model and effort as the agent's own options, in place of any it names. */
export function commandWith(command: string, model?: string, effort?: string): string {
  const flags = FLAGS[agentOf(command)];
  if (!flags) return command.trim();
  const words = command.trim().split(/\s+/);
  const drop = new Set<string>([...(model && flags.model ? flags.model : []), ...(effort && Array.isArray(flags.effort) ? flags.effort : [])]);
  const kept: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const [name] = word.split("=", 1);
    if (drop.has(name)) {
      if (!word.includes("=") && words[index + 1] !== undefined && !words[index + 1].startsWith("-")) index += 1;
      continue;
    }
    // Codex's effort is a config override: -c model_reasoning_effort=<level>.
    if (effort && flags.effort === "codex" && (word === "-c" || word === "--config") && /^model_reasoning_effort=/.test(words[index + 1] ?? "")) {
      index += 1;
      continue;
    }
    kept.push(word);
  }
  if (model && flags.model && validValue(model)) kept.push(flags.model[0], model);
  if (effort && flags.effort && validValue(effort)) {
    if (flags.effort === "codex") kept.push("-c", `model_reasoning_effort=${effort}`);
    else kept.push(flags.effort[0], effort);
  }
  return kept.join(" ");
}

/** Each agent's own approval levels, mildest first, with the options that set each on its command
 *  (Peter, 2026-12-03: the levels differ by agent; Claude and Codex have Auto). Pi asks about
 *  nothing, so it has none. */
interface Level { value: string; name: string; words: string[] }
const APPROVALS: Record<string, { levels: Level[]; owned: { flags: string[]; bare: string[]; config?: RegExp } }> = {
  claude: {
    levels: [
      { value: "default", name: "Manual", words: ["--permission-mode", "default"] },
      { value: "acceptEdits", name: "Accept edits", words: ["--permission-mode", "acceptEdits"] },
      { value: "auto", name: "Auto", words: ["--permission-mode", "auto"] },
      { value: "bypassPermissions", name: "Bypass permissions", words: ["--permission-mode", "bypassPermissions"] },
    ],
    owned: { flags: ["--permission-mode"], bare: ["--dangerously-skip-permissions"] },
  },
  // codex-acp's modes, by the same ids; Auto review is Codex's own default.
  codex: {
    levels: [
      { value: "read-only", name: "Read-only", words: ["-s", "read-only", "-a", "on-request"] },
      { value: "workspace-write", name: "Workspace access", words: ["-s", "workspace-write", "-a", "on-request"] },
      { value: "agent", name: "Auto review", words: [] },
      { value: "agent-full-access", name: "Full access", words: ["--dangerously-bypass-approvals-and-sandbox"] },
    ],
    owned: { flags: ["-s", "--sandbox", "-a", "--ask-for-approval"], bare: ["--full-auto", "--dangerously-bypass-approvals-and-sandbox", "--yolo"], config: /^(approval_policy|sandbox_mode)=/ },
  },
  kiro: {
    levels: [{ value: "ask", name: "Ask", words: [] }, { value: "all", name: "Allow all", words: ["--trust-all-tools"] }],
    owned: { flags: [], bare: ["-a", "--trust-all-tools"] },
  },
  opencode: {
    levels: [{ value: "ask", name: "Ask", words: [] }, { value: "all", name: "Allow all", words: ["--auto"] }],
    owned: { flags: [], bare: ["--auto"] },
  },
  // Copilot's own Permissions option, by its ACP values: Manual and Assisted have no option of
  // its command (--assisted-approval is for -p only), so its host sets them on each session.
  copilot: {
    levels: [
      { value: "off", name: "Manual", words: [] },
      { value: "auto", name: "Assisted", words: [] },
      { value: "on", name: "Allow All", words: ["--allow-all-tools"] },
    ],
    owned: { flags: [], bare: ["--allow-all-tools", "--allow-all", "--yolo"] },
  },
};

/** The agents whose approval levels are a setting of their sessions (their mode, or Copilot's
 *  Permissions option): the levels and their names are what the agent's own sessions offer, as
 *  its chat view shows them. Kiro's and OpenCode's levels are their host's Ask and Allow all. */
const SESSION_LEVELS = new Set(["claude", "codex", "copilot"]);
/** Claude's modes that are no level: planning is a way to work (approvals.ts). */
const NOT_LEVELS: Record<string, Set<string>> = { claude: new Set(["plan"]) };

type OpenedOption = { id?: unknown; name?: unknown; category?: unknown; currentValue?: unknown; options?: Array<{ value?: unknown; name?: unknown; options?: Array<{ value?: unknown; name?: unknown }> }> };

/** The approval levels a session of `agent` opened with (its meta's `opened`), and the one it
 *  has: its own permissions option, else its mode. Nothing for an agent whose levels are not
 *  its sessions'. */
export function sessionApprovals(agent: string, opened: Record<string, unknown> | undefined): { levels: Choice[]; current?: string } | undefined {
  if (!opened || !SESSION_LEVELS.has(agent)) return undefined;
  const options = Array.isArray(opened.configOptions) ? opened.configOptions as OpenedOption[] : [];
  const option = approvalsConfigOption(options) ?? options.find((entry) => entry.category === "mode");
  let levels: Choice[] | undefined;
  let current: unknown;
  if (option) {
    levels = choicesOfOption(option as ConfigOption);
    current = option.currentValue;
  } else {
    const modes = opened.modes as { currentModeId?: unknown; availableModes?: Array<{ id?: unknown; name?: unknown }> } | undefined;
    levels = (modes?.availableModes ?? []).filter((mode) => typeof mode.id === "string")
      .map((mode) => ({ value: mode.id as string, name: typeof mode.name === "string" && mode.name ? mode.name : mode.id as string }));
    current = modes?.currentModeId;
  }
  const kept = (levels ?? []).filter((level) => !NOT_LEVELS[agent]?.has(level.value));
  if (kept.length === 0) return undefined;
  return { levels: kept, ...(typeof current === "string" ? { current } : {}) };
}

/** The level of the static table `value` is, by its value or its name. */
function tableLevel(agent: string, value: string | undefined, name?: string): Level | undefined {
  const table = APPROVALS[agent];
  if (!table || value === undefined) return undefined;
  return table.levels.find((entry) => entry.value === value)
    ?? (name ? table.levels.find((entry) => entry.name.toLowerCase() === name.toLowerCase()) : undefined);
}

/** The approval levels the agent of `command` has, mildest first, as its own sessions offer
 *  them where one has said (`offered`, sessionApprovals), else as its command takes them; none
 *  for one that asks nothing. */
export function approvalLevels(command: string, offered?: Choice[]): Array<{ value: string; name: string }> {
  if (offered && offered.length > 0 && SESSION_LEVELS.has(agentOf(command))) return offered.map(({ value, name }) => ({ value, name }));
  return (APPROVALS[agentOf(command)]?.levels ?? []).map(({ value, name }) => ({ value, name }));
}

/** Why the agent of `command` has no approval level here, or nothing when it has. */
export function noApprovalsReason(command: string, name: string): string | undefined {
  if (APPROVALS[agentOf(command)]) return undefined;
  return agentOf(command) === "pi" ? "Pi asks about nothing: it runs every tool call." : `${name} has no approval levels here.`;
}

/** The level the command's own options give, in the agent's terms. */
export function approvalsOf(command: string): string | undefined {
  const agent = agentOf(command);
  const table = APPROVALS[agent];
  if (!table) return undefined;
  const words = command.trim().split(/\s+/);
  const value = (...names: string[]) => {
    for (let index = 0; index < words.length; index += 1) {
      const [name, inline] = words[index].split("=", 2);
      if (names.includes(name)) return inline ?? words[index + 1];
    }
    return undefined;
  };
  const config = (key: string) => {
    for (let index = 0; index < words.length - 1; index += 1) {
      if ((words[index] === "-c" || words[index] === "--config") && words[index + 1].startsWith(`${key}=`)) return words[index + 1].slice(key.length + 1).replace(/^"|"$/g, "");
    }
    return undefined;
  };
  if (agent === "claude") return words.includes("--dangerously-skip-permissions") ? "bypassPermissions" : value("--permission-mode") ?? "default";
  // Copilot's Manual or Assisted is its own setting, not its command's: only Allow All is said here.
  if (agent === "copilot") return table.owned.bare.some((flag) => words.includes(flag)) ? "on" : undefined;
  if (agent === "codex") {
    if (words.includes("--dangerously-bypass-approvals-and-sandbox") || words.includes("--yolo")) return "agent-full-access";
    const sandbox = value("-s", "--sandbox") ?? config("sandbox_mode") ?? (words.includes("--full-auto") ? "workspace-write" : undefined);
    const policy = value("-a", "--ask-for-approval") ?? config("approval_policy") ?? (words.includes("--full-auto") ? "on-request" : undefined);
    if (sandbox === "danger-full-access" && (policy === "never" || policy === undefined)) return "agent-full-access";
    if (sandbox === "read-only") return "read-only";
    if (sandbox === "workspace-write" && policy === "on-request") return "workspace-write";
    return "agent";
  }
  return table.owned.bare.some((flag) => words.includes(flag)) ? "all" : "ask";
}

/** The command with the approval level as the agent's own options, in place of any it names. */
export function commandWithApprovals(command: string, level: string | undefined, offered?: Choice[]): string {
  const agent = agentOf(command);
  const table = APPROVALS[agent];
  // A level as the agent's sessions name it is the command's by its value or its name.
  const chosen = tableLevel(agent, level, offered?.find((entry) => entry.value === level)?.name);
  if (!table || !chosen) return command.trim();
  const words = command.trim().split(/\s+/);
  const kept: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const [name] = word.split("=", 1);
    if (table.owned.bare.includes(word)) continue;
    if (table.owned.flags.includes(name)) {
      if (!word.includes("=") && words[index + 1] !== undefined && !words[index + 1].startsWith("-")) index += 1;
      continue;
    }
    if (table.owned.config && (word === "-c" || word === "--config") && table.owned.config.test(words[index + 1] ?? "")) { index += 1; continue; }
    kept.push(word);
  }
  // Kiro's options are its chat command's, the one without a name.
  if (agent === "kiro" && chosen.words.length > 0 && kept.length === 1) kept.push("chat");
  return [...kept, ...chosen.words].join(" ");
}

function programFile(program: string): string {
  return path.join(program, "program.json");
}

function taskFile(program: string, task: string): string {
  return path.join(recordDir(program, task), "task.json");
}

/** The coordinator's choice: program.json's, else the agent it last ran; with neither, none (""). */
export function coordinatorChoice(program: string): AgentChoice {
  return choiceOf(readJSON<Record<string, unknown>>(programFile(program), {})) ?? { agent: readRuns(recordDir(program)).find((run) => run.agent && !run.startFailed)?.agent ?? "" };
}

/** The workers' own choice, if they have one. */
export function workersOwnChoice(program: string): AgentChoice | undefined {
  return choiceOf(readJSON<{ workers?: Record<string, unknown> }>(programFile(program), {})?.workers);
}

/** A thread's own choice, if it differs from the workers'. */
export function threadOwnChoice(program: string, task: string): AgentChoice | undefined {
  return choiceOf(readJSON<Record<string, unknown>>(taskFile(program, task), {}));
}

/** What the coordinator (no task) or a thread runs, and where that comes from. */
export function effectiveSettings(program: string, task?: string): EffectiveSettings {
  let choice: AgentChoice;
  let from: SettingsSource;
  const own = task ? threadOwnChoice(program, task) : undefined;
  const workers = task ? workersOwnChoice(program) : undefined;
  if (own) { choice = own; from = "thread"; }
  else if (workers) { choice = workers; from = "workers"; }
  else { choice = coordinatorChoice(program); from = "coordinator"; }
  return { ...choice, from, command: commandOf(choice) };
}

/** The command a choice starts: an effort its agent cannot take with its model is left out. */
function commandOf(choice: AgentChoice): string {
  return commandWithApprovals(commandWith(choice.agent, choice.model, noEffortReason(choice.agent, choice.model, "") ? undefined : choice.effort), choice.approvals);
}

/** What a thread would run if it followed the workers. */
export function workersSettings(program: string): EffectiveSettings {
  const workers = workersOwnChoice(program);
  const choice = workers ?? coordinatorChoice(program);
  return { ...choice, from: workers ? "workers" : "coordinator", command: commandOf(choice) };
}

/**
 * Which agent, model and effort a thread runs is the user's choice alone: the project's Workers, or
 * the thread's own in its field (`agents project set`, from the app). One owner, so the field always
 * shows what runs and a switch hands over through one path (home.ts followSettings). An agent or a
 * model a coordinator names when it starts a thread (`agents spawn`, `agents respawn` with
 * --profile, --launch-command or --model) is not followed: Peter switched his workers from Kiro to
 * Codex, and his Codex coordinator, which still named "kiro chat" as its Kiro predecessor had,
 * started his next thread on Kiro, asking him about every step (2026-12-21). Answers what the
 * coordinator is told instead, or nothing when it named nothing.
 */
export function namedAgentNote(program: string, task: string, { agent: named, model }: { agent?: string; model?: string }): string | undefined {
  if (!named && !model) return undefined;
  const runs = effectiveSettings(program, task);
  const whose = runs.from === "thread" ? "the user chose for this thread" : "the user chose for the project's threads";
  return `This thread runs ${agentOf(runs.agent) || runs.agent}${runs.model ? ` (${runs.model})` : ""}, as ${whose}; the agent and model you named were not used. Only the user chooses a thread's agent and model, in its field. If they asked you for another, tell them to choose it there.`;
}

/** Whether a choice lets its agent do more without asking than the one before: a level further along its
 *  own, one not known here, or another agent at any but its strictest. */
export function looser(was: AgentChoice, now: AgentChoice): boolean {
  const agent = agentOf(now.agent);
  const levels = APPROVALS[agent]?.levels.map((level) => level.value);
  // "default" is no level of its own: what the command says then holds.
  const level = (choice: AgentChoice) => clean(choice.approvals) ?? approvalsOf(choice.agent);
  const at = levels?.indexOf(level(now) ?? "") ?? -1;
  if (agentOf(was.agent) !== agent) return at !== 0;
  if (level(was) === level(now) || at === 0) return false;
  return at < 0 || at > (levels?.indexOf(level(was) ?? "") ?? -1);
}

/** A change that would let the agent do more without asking, from someone who may not say so as it came. */
export class LooserLevel extends Error {
  /** The level it would get, as its host is told it, and by name. */
  readonly level: string;
  readonly levelName: string;
  constructor(to: AgentChoice) {
    super("That would let the agent do more without asking. It is chosen on the computer it runs on.");
    this.level = clean(to.approvals) ?? approvalsOf(to.agent) ?? "";
    this.levelName = approvalLevels(to.agent, offeredApprovals(to.agent)).find(({ value }) => value === this.level)?.name ?? (this.level || "its own");
  }
}

export type SettingsTarget = { kind: "coordinator" } | { kind: "workers" } | { kind: "thread"; task: string };

export interface SettingsChange {
  /** A new agent: its model and effort go back to the agent's defaults unless given too. */
  agent?: string;
  /** A model or effort; "default" or "" is the agent's default. */
  model?: string;
  effort?: string;
  /** An approval level in the agent's terms (approvalLevels). */
  approvals?: string;
  /** Workers or a thread follow again: their own choice goes. */
  follow?: boolean;
  /** From someone who may not have it do more without asking (approvals/rule.ts): a looser level is
   *  refused, and another agent starts at its strictest. */
  noLooser?: boolean;
}

/** Writes a change to the coordinator's, the workers' or a thread's choice. Answers the choice it
 *  leaves (undefined: it follows). One at a time: a model and an effort chosen right after each
 *  other are each worked out from what the other left. */
export function writeSettings(program: string, target: SettingsTarget, change: SettingsChange): AgentChoice | undefined {
  const file = target.kind === "thread" ? taskFile(program, target.task) : programFile(program);
  if (!fs.existsSync(path.dirname(file))) throw new Error(target.kind === "thread" ? `No thread '${target.task}'` : `No project ${program}`);
  return withLock(`${file}.lock`, () => writeChoice(program, target, change));
}

function writeChoice(program: string, target: SettingsTarget, change: SettingsChange): AgentChoice | undefined {
  for (const value of [change.model, change.effort]) {
    if (value !== undefined && value !== "" && value !== "default" && !validValue(value)) throw new Error(`'${value}' is not a model or effort name`);
  }
  if (change.agent !== undefined && !change.agent.trim()) throw new Error("An agent needs a command");
  const next = (current: AgentChoice | undefined, inherited: AgentChoice, earlier: unknown): AgentChoice => {
    const base = current ?? inherited;
    const agent = change.agent?.trim() || base.agent;
    if (!agent) throw new Error("Choose an agent first");
    const switched = agent !== base.agent;
    // Back to an agent chosen before: its model, effort and level as they were then.
    const before = switched ? choiceOf({ agent, ...earlierOf(earlier)[agentOf(agent)] }) : undefined;
    const model = change.model !== undefined ? clean(change.model) : switched ? before?.model : base.model;
    const effort = change.effort !== undefined ? clean(change.effort) : switched ? before?.effort : base.effort;
    let approvals = change.approvals !== undefined ? clean(change.approvals) : switched ? before?.approvals : base.approvals;
    // The one it had when it ran before was chosen here; else it starts as it asks most.
    if (change.noLooser && switched && !before?.approvals && change.approvals === undefined) approvals = agentOf(agent) === agentOf(base.agent) ? base.approvals ?? approvalsOf(base.agent) : APPROVALS[agentOf(agent)]?.levels[0].value;
    if (change.noLooser && !(switched && before?.approvals && approvals === before.approvals) && looser(base, { agent, ...(approvals ? { approvals } : {}) })) throw new LooserLevel({ agent, ...(approvals ? { approvals } : {}) });
    if (approvals && approvals !== base.approvals && !approvalLevels(agent, offeredApprovals(agent)).some((level) => level.value === approvals)) throw new Error(`'${approvals}' is not an approval level of ${agentOf(agent) || agent}`);
    return { agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(approvals ? { approvals } : {}) };
  };
  const write = (file: string, update: (object: Record<string, unknown>) => void) => {
    const object = readJSON<Record<string, unknown>>(file, {}) ?? {};
    update(object);
    writeFileAtomic(file, `${JSON.stringify(object, null, 2)}\n`);
  };
  const put = (object: Record<string, unknown>, choice: AgentChoice, left: AgentChoice) => {
    if (left.agent && agentOf(left.agent) !== agentOf(choice.agent)) {
      const earlier = earlierOf(object.earlier);
      const { agent: _agent, ...settings } = left;
      if (Object.keys(settings).length) earlier[agentOf(left.agent)] = settings; else delete earlier[agentOf(left.agent)];
      delete earlier[agentOf(choice.agent)];
      if (Object.keys(earlier).length) object.earlier = earlier; else delete object.earlier;
    }
    object.agent = choice.agent;
    if (choice.model) object.model = choice.model; else delete object.model;
    if (choice.effort) object.effort = choice.effort; else delete object.effort;
    if (choice.approvals) object.approvals = choice.approvals; else delete object.approvals;
  };
  if (target.kind === "coordinator") {
    const left = coordinatorChoice(program);
    const choice = next(left, left, readJSON<Record<string, unknown>>(programFile(program), {})?.earlier);
    write(programFile(program), (object) => put(object, choice, left));
    return choice;
  }
  if (target.kind === "workers") {
    if (change.follow) {
      const own = workersOwnChoice(program);
      if (change.noLooser && own && looser(own, coordinatorChoice(program))) throw new LooserLevel(coordinatorChoice(program));
      write(programFile(program), (object) => { delete object.workers; });
      return undefined;
    }
    const left = workersOwnChoice(program) ?? coordinatorChoice(program);
    const own = readJSON<Record<string, unknown>>(programFile(program), {})?.workers as Record<string, unknown> | undefined;
    const choice = next(workersOwnChoice(program), coordinatorChoice(program), own?.earlier);
    write(programFile(program), (object) => {
      const workers: Record<string, unknown> = own?.earlier ? { earlier: own.earlier } : {};
      put(workers, choice, left);
      object.workers = workers;
    });
    return choice;
  }
  const file = taskFile(program, target.task);
  if (change.follow) {
    const own = threadOwnChoice(program, target.task);
    if (change.noLooser && own && looser(own, workersSettings(program))) throw new LooserLevel(workersSettings(program));
    write(file, (object) => { delete object.agent; delete object.model; delete object.effort; delete object.approvals; });
    return undefined;
  }
  const left = threadOwnChoice(program, target.task) ?? workersSettings(program);
  const choice = next(threadOwnChoice(program, target.task), workersSettings(program), readJSON<Record<string, unknown>>(file, {})?.earlier);
  write(file, (object) => put(object, choice, { agent: left.agent, ...(left.model ? { model: left.model } : {}), ...(left.effort ? { effort: left.effort } : {}), ...(left.approvals ? { approvals: left.approvals } : {}) }));
  return choice;
}

export interface Choice { value: string; name: string }
export interface AgentChoices { model?: Choice[]; effort?: Choice[]; approvals?: Choice[] }

type ConfigOption = { id?: unknown; category?: unknown; type?: unknown; options?: Array<{ value?: unknown; name?: unknown; options?: Array<{ value?: unknown; name?: unknown }> }> };

function choicesOfOption(option: ConfigOption | undefined): Choice[] | undefined {
  if (!option || !Array.isArray(option.options)) return undefined;
  const flat = option.options.flatMap((entry) => entry.options ?? [entry])
    .filter((entry) => typeof entry.value === "string" && entry.value !== "default")
    .map((entry) => ({ value: entry.value as string, name: typeof entry.name === "string" && entry.name ? entry.name : entry.value as string }));
  return flat.length > 0 ? flat : undefined;
}

/** The approval levels the agent of `command` offered when one of its sessions last opened. */
function offeredApprovals(command: string): Choice[] | undefined {
  const agent = agentOf(command);
  return SESSION_LEVELS.has(agent) ? agentChoices(agent).approvals : undefined;
}

/** The models, efforts and approval levels an agent offered when one of its sessions last
 *  opened, as its ACP host logged them (session-log.ts, `<session>.meta.json`): what the row's menus list. Nothing for an
 *  agent no session of which was opened here yet. */
export function agentChoices(agent: string, root = sessionLogsRoot()): AgentChoices {
  const dir = path.join(root, agent);
  let files: Array<{ file: string; at: number }>;
  try {
    files = fs.readdirSync(dir).filter((name) => name.endsWith(".meta.json"))
      .map((name) => {
        const file = path.join(dir, name);
        try { return { file, at: fs.statSync(file).mtimeMs }; } catch { return { file, at: 0 }; }
      })
      .sort((a, b) => b.at - a.at)
      .slice(0, 25);
  } catch {
    return {};
  }
  for (const { file } of files) {
    let opened: Record<string, unknown> | undefined;
    try { opened = (JSON.parse(fs.readFileSync(file, "utf8")) as { opened?: Record<string, unknown> }).opened; } catch { continue; }
    if (!opened) continue;
    const options = Array.isArray(opened.configOptions) ? opened.configOptions as ConfigOption[] : [];
    let model = choicesOfOption(options.find((option) => option.category === "model"));
    const effort = choicesOfOption(options.find((option) => option.category === "thought_level"));
    const models = opened.models as { availableModels?: Array<{ modelId?: unknown; name?: unknown }> } | undefined;
    if (!model && Array.isArray(models?.availableModels)) {
      const listed = models.availableModels.filter((entry) => typeof entry.modelId === "string")
        .map((entry) => ({ value: entry.modelId as string, name: typeof entry.name === "string" && entry.name ? entry.name : entry.modelId as string }));
      model = listed.length > 0 ? listed : undefined;
    }
    const approvals = sessionApprovals(agent, opened)?.levels;
    if (model || effort || approvals) return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(approvals ? { approvals } : {}) };
  }
  return {};
}

// ---------------------------------------------------------------- compact when resting

/**
 * Compact when resting (Peter, 2026-12-09): a subagent in the agents' home that has rested idle
 * with a large context compacts it before it stops, while its prompt cache is still warm, so its
 * next start resumes a summary rather than the whole session cold (home.ts, compactsBeforeRest).
 * On by default for the coordinator and for every thread; the coordinator's page sets its own and
 * the workers' default, a thread's page its own where it differs.
 *
 *   program.json  { restCompact?: { coordinator?: false, workers?: false } }   only what is off
 *   task.json     { restCompact?: boolean }                                    only when it differs
 */
export interface RestCompaction {
  on: boolean;
  /** Where it comes from: the coordinator's own, the workers' default, or the thread's own. */
  from: SettingsSource;
  /** The workers' default, which a thread follows unless it has its own. */
  workers: boolean;
}

function restCompactOf(object: unknown): boolean | undefined {
  return typeof object === "boolean" ? object : undefined;
}

export function restCompaction(program: string, task?: string): RestCompaction {
  const meta = readJSON<Record<string, unknown>>(programFile(program), {}) ?? {};
  const own = meta.restCompact && typeof meta.restCompact === "object" ? meta.restCompact as Record<string, unknown> : {};
  const workers = restCompactOf(own.workers) ?? true;
  if (!task) return { on: restCompactOf(own.coordinator) ?? true, from: "coordinator", workers };
  const thread = restCompactOf(readJSON<Record<string, unknown>>(taskFile(program, task), {})?.restCompact);
  return thread === undefined ? { on: workers, from: "workers", workers } : { on: thread, from: "thread", workers };
}

/** Writes the coordinator's, the workers' or a thread's Compact when resting; `undefined` on a
 *  thread follows the workers again. */
export function writeRestCompaction(program: string, target: SettingsTarget, on: boolean | undefined): RestCompaction {
  const write = (file: string, update: (object: Record<string, unknown>) => void) => {
    changeJSON<Record<string, unknown>>(file, (object = {}) => { update(object); return object; });
  };
  if (target.kind === "thread") {
    const file = taskFile(program, target.task);
    if (!fs.existsSync(path.dirname(file))) throw new Error(`No thread '${target.task}'`);
    write(file, (object) => { if (on === undefined) delete object.restCompact; else object.restCompact = on; });
    return restCompaction(program, target.task);
  }
  if (on === undefined) throw new Error("Only a thread follows the workers");
  const key = target.kind === "coordinator" ? "coordinator" : "workers";
  write(programFile(program), (object) => {
    const own = object.restCompact && typeof object.restCompact === "object" ? { ...object.restCompact as Record<string, unknown> } : {};
    // Only what is off is kept: on is the default.
    if (on) delete own[key]; else own[key] = false;
    if (Object.keys(own).length > 0) object.restCompact = own; else delete object.restCompact;
  });
  return restCompaction(program);
}

// ---------------------------------------------------------------- thread notes

/**
 * How the coordinator takes its threads' notes (note-screening.ts; Peter, 2026-12-20): screened
 * by a cheap model (the default), all held for its next line, or every one let in as before. The
 * screener is the coordinator's agent with its cheapest model unless the project chose another
 * (Peter: "the screener's model should be choosable like the other agents'").
 *
 *   program.json  { noteWakes?: "hold" | "always", noteScreener?: { agent?: "claude" | "kiro", model?: string } }
 */
export const NOTE_WAKES = ["screen", "hold", "always"] as const;
export type NoteWakes = typeof NOTE_WAKES[number];

/** The agents that can screen notes: those with a one-shot run without tools (note-screening.ts). */
export const SCREENERS = ["claude", "kiro"];

export interface NoteSettings {
  mode: NoteWakes;
  /** The agent that screens: the chosen one, else the coordinator's when it can, else Claude. */
  agent: string;
  /** The project's own choice of agent, when it made one. */
  chosen?: string;
  /** The model it screens with, when chosen; else its cheapest (Claude's Haiku, Kiro's cheapest Haiku). */
  model?: string;
  /** The agents that can screen. */
  agents: string[];
  /** The agent that screens without a choice. */
  fallback: string;
}

export function noteSettings(program: string): NoteSettings {
  const meta = readJSON<Record<string, unknown>>(programFile(program), {}) ?? {};
  const mode = NOTE_WAKES.includes(meta.noteWakes as NoteWakes) ? meta.noteWakes as NoteWakes : "screen";
  const own = meta.noteScreener && typeof meta.noteScreener === "object" ? meta.noteScreener as Record<string, unknown> : {};
  const chosen = typeof own.agent === "string" && SCREENERS.includes(own.agent) ? own.agent : undefined;
  const coordinator = agentOf(coordinatorChoice(program).agent);
  const fallback = SCREENERS.includes(coordinator) ? coordinator : "claude";
  const model = typeof own.model === "string" && own.model ? own.model : undefined;
  return { mode, agent: chosen ?? fallback, ...(chosen ? { chosen } : {}), ...(model ? { model } : {}), agents: [...SCREENERS], fallback };
}

/** Writes how the coordinator takes its notes, or which agent and model screen them ("default"
 *  goes back to the coordinator's agent, its cheapest model). Choosing an agent drops the model. */
export function writeNoteSettings(program: string, change: { mode?: string; agent?: string; model?: string }): NoteSettings {
  if (change.mode !== undefined && !(NOTE_WAKES as readonly string[]).includes(change.mode)) throw new Error(`Notes are screen, hold or always, not '${change.mode}'`);
  if (change.agent !== undefined && change.agent !== "default" && !SCREENERS.includes(change.agent)) throw new Error(`Only ${SCREENERS.join(" or ")} can screen notes`);
  const file = programFile(program);
  changeJSON<Record<string, unknown>>(file, (object = {}) => {
    if (change.mode !== undefined) { if (change.mode === "screen") delete object.noteWakes; else object.noteWakes = change.mode; }
    const own = object.noteScreener && typeof object.noteScreener === "object" ? { ...object.noteScreener as Record<string, unknown> } : {};
    if (change.agent !== undefined) {
      if (change.agent === "default") delete own.agent; else own.agent = change.agent;
      // A model is its agent's: a choice of agent starts again from its cheapest.
      delete own.model;
    }
    if (change.model !== undefined) { if (change.model === "default") delete own.model; else own.model = change.model; }
    if (Object.keys(own).length > 0) object.noteScreener = own; else delete object.noteScreener;
    return object;
  });
  return noteSettings(program);
}

/** Whether other projects' agents reach this one and its agents them (peers.ts): yes, unless off. */
export function otherProjects(program: string): "allowed" | "off" {
  return (readJSON<Record<string, unknown>>(programFile(program), {}) ?? {}).otherProjects === "off" ? "off" : "allowed";
}

export function writeOtherProjects(program: string, value: string) {
  if (value !== "allowed" && value !== "off") throw new Error(`Messages with other projects are allowed or off, not '${value}'`);
  changeJSON<Record<string, unknown>>(programFile(program), (object = {}) => {
    if (value === "off") object.otherProjects = "off"; else delete object.otherProjects;
    return object;
  });
  return otherProjects(program);
}

/** The agents that can compact a session from its view: by their own command (Claude, Codex,
 *  Copilot from 1.0.39, Pi), or through the host (Kiro, OpenCode; acp-compaction.ts). */
const COMPACTS = new Set(["claude", "codex", "copilot", "pi", "kiro", "opencode"]);

/**
 * Why the agent of `command` cannot compact from its view, or nothing when it can. `listed` is
 * what its running session said (RunLine.compacts): whether `compact` was among the commands it
 * offered. An old Copilot (before 1.0.39) offers none, and takes "/compact" as a message for its
 * model, which answers as if it had compacted.
 */
export function noCompactionReason(command: string, name: string, listed?: boolean): string | undefined {
  const agent = agentOf(command);
  if (!COMPACTS.has(agent)) return `${name} cannot compact its conversation from here.`;
  if (listed === false) {
    return agent === "copilot"
      ? "This Copilot cannot compact from its view. Update Copilot to 1.0.39 or later."
      : `${name} did not offer to compact in this session.`;
  }
  return undefined;
}
