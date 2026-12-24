// Always allow, on the line between an agent and whoever answers it (docs/approvals.md): the agent's
// own "don't ask again" is replaced by the one of this computer's list (always.ts), and what is on the
// list is answered here. The agent is only ever told to allow once.
import { alwaysAllow, isAllowed } from "./always.js";
import { optionName, ruleOf, type Rule } from "./always-rule.js";

/** The option that stands for this computer's list. */
export const ALWAYS_OPTION = "agents-always";

interface Option { optionId?: unknown; name?: unknown; kind?: unknown; _meta?: unknown }
interface Message { id?: string | number | null; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> }

export interface AlwaysPlace {
  /** The project's folder, or the folder an agent outside a project works in. */
  scope: string;
  project: boolean;
  /** Whether a yes takes the computer's password there: then `agents approve` writes the rule, as root. */
  password: boolean;
}

export interface AlwaysParts {
  place: () => AlwaysPlace;
  toAgent: (line: string) => void;
  log?: (message: string) => void;
  allowed?: (place: AlwaysPlace, rule: Rule) => boolean;
  remember?: (place: AlwaysPlace, rule: Rule) => void;
}

const parse = (line: string): Message | undefined => { try { const value = JSON.parse(line) as unknown; return value && typeof value === "object" ? value as Message : undefined; } catch { return undefined; } };

/** The rule an option of a permission stands for, when it is ours. */
export function ruleOfOption(option: unknown): Rule | undefined {
  const { optionId, _meta } = (option ?? {}) as Option;
  return optionId === ALWAYS_OPTION ? (_meta as { agentsRule?: Rule } | undefined)?.agentsRule : undefined;
}

/** Every line between one agent process and whoever answers it. */
export class AlwaysLine {
  /** What each question that waits would be remembered as, and the agent's option for once. */
  private readonly asked = new Map<string, { once: string; rule?: Rule }>();
  /** What the agent said of a call before it asked about it: some ask by the call's id alone. */
  private readonly calls = new Map<string, Record<string, unknown>>();

  constructor(private readonly parts: AlwaysParts) {}

  /** A line from the agent, as it goes on; undefined when it is answered here. */
  agentLine(line: string): string | undefined {
    if (!line.includes('"tool_call') && !line.includes('"session/request_permission"')) return line;
    const message = parse(line);
    if (message?.method === "session/update") { this.note(message.params?.update as Record<string, unknown> | undefined); return line; }
    if (message?.method !== "session/request_permission" || message.id === undefined || message.id === null || !Array.isArray(message.params?.options)) return line;
    const options = message.params.options as Option[];
    const call = (message.params.toolCall ?? {}) as Record<string, unknown>;
    const once = options.find((option) => option?.kind === "allow_once")?.optionId;
    // How a plan is left is a choice of the agent's level, by its own names.
    if (typeof once !== "string" || call.kind === "switch_mode") return line;
    // Where the agent offers no always it means to ask each time, so the list says nothing there either.
    const theirs = options.findIndex((option) => option?.kind === "allow_always");
    if (theirs < 0) return line;
    const before = this.calls.get(String(call.toolCallId)) ?? {};
    const rule = ruleOf({ ...before, ...Object.fromEntries(Object.entries(call).filter(([, value]) => value !== undefined && value !== null)) });
    const place = this.parts.place();
    const { allowed = (at, asked) => isAllowed(at.scope, asked, at.password), log } = this.parts;
    if (rule && allowed(place, rule)) {
      log?.(`allowed what is always allowed here: ${rule.value.slice(0, 120)}`);
      this.parts.toAgent(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: once } } }));
      return undefined;
    }
    const offered = options.filter((option) => option?.kind !== "allow_always");
    if (rule) offered.splice(Math.min(theirs, offered.length), 0, { optionId: ALWAYS_OPTION, name: optionName(rule, place.project), kind: "allow_always", _meta: { agentsRule: rule } });
    this.asked.set(String(message.id), { once, ...(rule ? { rule } : {}) });
    return JSON.stringify({ ...message, params: { ...message.params, options: offered } });
  }

  /** A line to the agent, as it goes on: always allow is remembered here, and the agent told once. */
  clientLine(line: string): string {
    if (this.asked.size === 0) return line;
    const message = parse(line);
    if (!message || message.method !== undefined || message.id === undefined || message.id === null) return line;
    const asked = this.asked.get(String(message.id));
    if (!asked) return line;
    this.asked.delete(String(message.id));
    const outcome = message.result?.outcome as { outcome?: unknown; optionId?: unknown } | undefined;
    if (outcome?.optionId !== ALWAYS_OPTION || !asked.rule) return line;
    const place = this.parts.place();
    const { remember = (at, rule) => { if (!at.password) alwaysAllow(at.scope, rule); }, log } = this.parts;
    try { remember(place, asked.rule); } catch (error) { log?.(`could not keep what is always allowed: ${error instanceof Error ? error.message : String(error)}`); }
    return JSON.stringify({ ...message, result: { ...message.result, outcome: { ...outcome, optionId: asked.once } } });
  }

  private note(update: Record<string, unknown> | undefined): void {
    if (!update || typeof update.toolCallId !== "string" || !String(update.sessionUpdate).startsWith("tool_call")) return;
    if (update.status === "completed" || update.status === "failed") { this.calls.delete(update.toolCallId); return; }
    const { name, title, kind, rawInput, locations } = update;
    this.calls.set(update.toolCallId, { ...this.calls.get(update.toolCallId), ...Object.fromEntries(Object.entries({ name, title, kind, rawInput, locations }).filter(([, value]) => value !== undefined && value !== null)) });
  }
}
