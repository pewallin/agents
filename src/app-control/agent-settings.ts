// A project's agent settings (Project Agent Settings, 2026-12-03): the agent, model and effort its
// coordinator runs, those its workers run, and a thread's own where it differs. Chosen by the user
// in the row under a project page's field (`agents project set`); read here whenever a subagent
// starts in the agents' home.
//
//   program.json  { agent, model?, effort?, workers?: { agent, model?, effort? } }
//   task.json     { agent?, model?, effort? }    only when the thread differs; else it follows
//
// `agent` is the command its TUI runs ("kiro-cli chat", "claude"), as New Project chose it from the
// agent profiles. A model or effort left out is the agent's default. Workers without a setting of
// their own run as the coordinator does.
import fs from "node:fs";
import path from "node:path";
import { normalizeAgentName } from "../agent-registry.js";
import { commandWords } from "../command-words.js";
import { sessionLogsRoot } from "../session-log.js";
import { readJSON, writeFileAtomic } from "./program.js";
import { recordDir } from "./record.js";

/** What a subagent starts without any setting: the agent the home always started. */
export const DEFAULT_AGENT = "kiro-cli";

export interface AgentChoice {
  /** The command its TUI runs. */
  agent: string;
  model?: string;
  effort?: string;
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
  kiro: { model: ["--model"] },
  opencode: { model: ["--model", "-m"] },
  copilot: { model: ["--model"], effort: ["--effort", "--reasoning-effort"] },
  pi: { model: ["--model"], effort: ["--thinking"] },
};

/** What a model or an effort may be: one word a command line carries as it is. */
const VALUE = /^[A-Za-z0-9._:/@+[\]-]{1,120}$/;

export function validValue(value: string | undefined): boolean {
  return value === undefined || VALUE.test(value);
}

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && value.trim() !== "default" ? value.trim() : undefined;
}

function choiceOf(object: Record<string, unknown> | undefined): AgentChoice | undefined {
  const agent = typeof object?.agent === "string" && object.agent.trim() ? object.agent.trim() : undefined;
  if (!agent) return undefined;
  const model = clean(object?.model);
  const effort = clean(object?.effort);
  return { agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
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

function programFile(program: string): string {
  return path.join(program, "program.json");
}

function taskFile(program: string, task: string): string {
  return path.join(recordDir(program, task), "task.json");
}

/** The coordinator's choice: program.json's, else the home's default agent. */
export function coordinatorChoice(program: string): AgentChoice {
  return choiceOf(readJSON(programFile(program), {})) ?? { agent: DEFAULT_AGENT };
}

/** The workers' own choice, if they have one. */
export function workersOwnChoice(program: string): AgentChoice | undefined {
  return choiceOf(readJSON(programFile(program), {})?.workers);
}

/** A thread's own choice, if it differs from the workers'. */
export function threadOwnChoice(program: string, task: string): AgentChoice | undefined {
  return choiceOf(readJSON(taskFile(program, task), {}));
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
  return { ...choice, from, command: commandWith(choice.agent, choice.model, choice.effort) };
}

/** What a thread would run if it followed the workers. */
export function workersSettings(program: string): EffectiveSettings {
  const workers = workersOwnChoice(program);
  const choice = workers ?? coordinatorChoice(program);
  return { ...choice, from: workers ? "workers" : "coordinator", command: commandWith(choice.agent, choice.model, choice.effort) };
}

export type SettingsTarget = { kind: "coordinator" } | { kind: "workers" } | { kind: "thread"; task: string };

export interface SettingsChange {
  /** A new agent: its model and effort go back to the agent's defaults unless given too. */
  agent?: string;
  /** A model or effort; "default" or "" is the agent's default. */
  model?: string;
  effort?: string;
  /** Workers or a thread follow again: their own choice goes. */
  follow?: boolean;
}

/** Writes a change to the coordinator's, the workers' or a thread's choice. Answers the choice it
 *  leaves (undefined: it follows). */
export function writeSettings(program: string, target: SettingsTarget, change: SettingsChange): AgentChoice | undefined {
  for (const value of [change.model, change.effort]) {
    if (value !== undefined && value !== "" && value !== "default" && !validValue(value)) throw new Error(`'${value}' is not a model or effort name`);
  }
  if (change.agent !== undefined && !change.agent.trim()) throw new Error("An agent needs a command");
  const next = (current: AgentChoice | undefined, inherited: AgentChoice): AgentChoice => {
    const base = current ?? inherited;
    const agent = change.agent?.trim() || base.agent;
    const switched = agent !== base.agent;
    const model = change.model !== undefined ? clean(change.model) : switched ? undefined : base.model;
    const effort = change.effort !== undefined ? clean(change.effort) : switched ? undefined : base.effort;
    return { agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  };
  const write = (file: string, update: (object: Record<string, unknown>) => void) => {
    const object = readJSON(file, {}) ?? {};
    update(object);
    writeFileAtomic(file, `${JSON.stringify(object, null, 2)}\n`);
  };
  const put = (object: Record<string, unknown>, choice: AgentChoice) => {
    object.agent = choice.agent;
    if (choice.model) object.model = choice.model; else delete object.model;
    if (choice.effort) object.effort = choice.effort; else delete object.effort;
  };
  if (target.kind === "coordinator") {
    const choice = next(coordinatorChoice(program), coordinatorChoice(program));
    write(programFile(program), (object) => put(object, choice));
    return choice;
  }
  if (target.kind === "workers") {
    if (change.follow) {
      write(programFile(program), (object) => { delete object.workers; });
      return undefined;
    }
    const choice = next(workersOwnChoice(program), coordinatorChoice(program));
    write(programFile(program), (object) => {
      const workers: Record<string, unknown> = {};
      put(workers, choice);
      object.workers = workers;
    });
    return choice;
  }
  const file = taskFile(program, target.task);
  if (!fs.existsSync(path.dirname(file))) throw new Error(`No thread '${target.task}'`);
  if (change.follow) {
    write(file, (object) => { delete object.agent; delete object.model; delete object.effort; });
    return undefined;
  }
  const choice = next(threadOwnChoice(program, target.task), workersSettings(program));
  write(file, (object) => put(object, choice));
  return choice;
}

export interface Choice { value: string; name: string }
export interface AgentChoices { model?: Choice[]; effort?: Choice[] }

type ConfigOption = { id?: unknown; category?: unknown; type?: unknown; options?: Array<{ value?: unknown; name?: unknown; options?: Array<{ value?: unknown; name?: unknown }> }> };

function choicesOfOption(option: ConfigOption | undefined): Choice[] | undefined {
  if (!option || !Array.isArray(option.options)) return undefined;
  const flat = option.options.flatMap((entry) => entry.options ?? [entry])
    .filter((entry) => typeof entry.value === "string" && entry.value !== "default")
    .map((entry) => ({ value: entry.value as string, name: typeof entry.name === "string" && entry.name ? entry.name : entry.value as string }));
  return flat.length > 0 ? flat : undefined;
}

/** The models and efforts an agent offered when one of its sessions last opened, as its ACP host
 *  logged them (session-log.ts, `<session>.meta.json`): what the row's menus list. Nothing for an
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
    if (model || effort) return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }
  return {};
}
