// A session the host itself holds with a hand-off agent, for an agent pane that starts in its ACP
// view with work to do (a spawned worker's brief) or that is sent work later (its coordinator's
// lines): the host prompts the agent over ACP, as the TUI would be typed into. A view of the pane
// attaches to the same agent process instead of starting one of its own: it is answered from what
// the host already knows (initialize, the session's history) and its other messages pass through.
//
// One agent process, one session: the view's requests get ids of their own toward the agent, and
// the agent's questions (permissions) wait for a view when none is attached.
//
// A view may attach while the host still opens the session (a pane restored in its view, a TUI
// handing over): its initialize and load wait for the host's own, it is given the history the
// load has replayed so far and then the rest as it comes, and its load is answered when the
// session is open. An agent that replays its history before it is ready (Claude replays the
// transcript while Claude Code starts) fills the view meanwhile.
import { askedOfElicitation, ELICITATION_CAPABILITY, ELICITATION_METHOD } from "./elicitation.js";
import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { AcpLaunchSettingsApplier, settingRequest, type AcpLaunchSettings } from "./acp-launch-settings.js";
import { AcpUsageFill } from "./acp-usage-fill.js";
import { KiroSteering } from "./kiro-steering.js";
import { AcpCompaction, type CompactionWay } from "./acp-compaction.js";
import type { ClaudeBackground } from "./background-work.js";
import type { StateUsage } from "./scanner-state-runtime.js";
import { AlwaysLine, type AlwaysPlace } from "./approvals/always-line.js";

type Id = string | number;

interface Message {
  jsonrpc?: string;
  id?: Id | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

function parse(line: string): Message | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === "object" ? value as Message : undefined;
  } catch {
    return undefined;
  }
}

/** The options of a permission that say no. */
function refusals(options: unknown): Array<{ optionId?: unknown; kind?: unknown }> {
  return (Array.isArray(options) ? options as Array<{ optionId?: unknown; kind?: unknown }> : []).filter((option) => typeof option?.kind === "string" && option.kind.startsWith("reject"));
}

export interface HostedSessionTaps {
  /** Each line from the agent, as the host's other bridges report them. */
  onAgentLine?: (line: string) => void;
  /** Each line to the agent. */
  onClientLine?: (line: string) => void;
  log?: (message: string) => void;
  /** What the pane's TUI command sets on the session (acp-launch-settings.ts). */
  launchSettings?: AcpLaunchSettings;
  /** For an agent that reports no usage over ACP: its session's context and spend (acp-usage-fill.ts). */
  sessionUsage?: (sessionId: string) => StateUsage;
  /** The agent is Kiro, which takes steering through an extension of its own (kiro-steering.ts). */
  kiroSteering?: boolean;
  /** The agent's /compact is the host's (acp-compaction.ts). */
  compaction?: CompactionWay;
  /** What Claude says of its background commands and the turns they start (background-work.ts). */
  background?: ClaudeBackground;
  /** A question of the agent's for permission that waits on an answer (answerAsk answers it). */
  onAsk?: (id: string, params: Record<string, unknown>) => void;
  /** A question the agent asks with a tool of its own (elicitation.ts), which waits on an answer
   *  (answerQuestion answers it). */
  onQuestion?: (id: string, params: Record<string, unknown>) => void;
  /** Either no longer waits: answered in a view (with `result`), stopped with its turn, or gone
   *  with the agent. Not called for an answerAsk or an answerQuestion. */
  onAskSettled?: (id: string, how: "answered" | "stopped" | "gone", result?: unknown) => void;
  /** The agent is offered forms (elicitation.ts): Claude, whose question tool asks with them. */
  asksWithForms?: boolean;
  /** Whether a view here may only refuse what the agent asks leave to do, and choose no level: a yes
   *  takes the computer's password then, which no view asks for (docs/approvals.md). */
  onlyRefuses?: () => boolean;
  /** Where what is always allowed counts (approvals/always-line.ts). */
  always?: () => AlwaysPlace;
}

export interface HostedView {
  /** A message from the view. */
  fromView(line: string): void;
  detach(): void;
}

interface AttachedView {
  send: (line: string) => void;
  ids: Map<string, Id>;
  /** The view has been given the session's history: the session's updates go to it live. */
  synced: boolean;
}

/** The host's notice to a view that a permission it shows is answered from elsewhere (a project's
 *  page), cancelled, or gone with the agent: its card goes. Not ACP. */
export const ASK_SETTLED_METHOD = "_agents/ask_settled";

/** What only an agent at work sends: its words, thoughts, steps, plan, or a question of its own. */
const WORK_UPDATES = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);
function worksOnPrompt(message: Message, sessionId: string | undefined): boolean {
  if (message.method === "session/request_permission" || message.method === ELICITATION_METHOD) return message.params?.sessionId === undefined || message.params.sessionId === sessionId;
  const update = message.params?.update as { sessionUpdate?: unknown } | undefined;
  return message.method === "session/update" && message.params?.sessionId === sessionId && WORK_UPDATES.has(String(update?.sessionUpdate));
}

/** Settles with `work`, and never rejects unhandled while no one waits on it. */
function settled(work: Promise<unknown>): Promise<void> {
  const done = work.then(() => undefined);
  done.catch(() => {});
  return done;
}

/** The longest a steer waits for the agent to begin on the prompt before it. */
const STEER_WAIT_MS = 5_000;
/** How long after a steer the agent may still send words of the step it broke off. */
const STEER_ECHO_MS = 500;

export class HostedSession {
  sessionId: string | undefined;
  private nextId = 1;
  private nextViewId = 1;
  private readonly pending = new Map<string, { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  private initialized: Record<string, unknown> | undefined;
  private opened: Record<string, unknown> | undefined;
  /** The session's updates so far, replayed to a view that loads it. */
  private readonly history: string[] = [];
  /** What a view steers with, by the agent's id of the request: history once the agent took it. */
  private readonly steered = new Map<string, unknown[]>();
  /** The agent's requests no view has answered yet: sent again to the next view. */
  private readonly asks = new Map<string, string>();
  private view: AttachedView | undefined;
  /** Settled when the host's own initialize and session open have: views that ask meanwhile wait. */
  private initializing: Promise<void> | undefined;
  private opening: Promise<void> | undefined;
  private readonly exited: Promise<void>;
  private readonly launchSettings: AcpLaunchSettingsApplier | undefined;
  private readonly background: ClaudeBackground | undefined;
  private readonly always: AlwaysLine | undefined;
  private readonly usage: AcpUsageFill | undefined;
  private readonly steering: KiroSteering | undefined;
  private readonly compaction: AcpCompaction | undefined;

  constructor(private readonly child: ChildProcess, private readonly taps: HostedSessionTaps = {}) {
    this.launchSettings = taps.launchSettings && new AcpLaunchSettingsApplier(taps.launchSettings, (line) => this.toAgent(line), taps.log, (line) => this.fromAgent(line));
    this.always = taps.always && new AlwaysLine({ place: taps.always, toAgent: (line) => this.toAgent(line), log: taps.log });
    this.usage = taps.sessionUsage && new AcpUsageFill(taps.sessionUsage, (line) => this.fromAgent(line));
    this.steering = taps.kiroSteering ? new KiroSteering((line) => this.writeToAgent(line), (line) => this.fromAgent(line), taps.log) : undefined;
    this.background = taps.background;
    this.compaction = taps.compaction && new AcpCompaction(taps.compaction, (line) => this.writeToAgent(line), (line) => this.fromAgent(line), taps.log);
    createInterface({ input: child.stdout! }).on("line", (line) => { if (line.trim()) this.fromAgent(line); });
    this.exited = new Promise((resolve) => child.once("exit", () => {
      this.usage?.close();
      for (const waiting of this.pending.values()) waiting.reject(new Error("the agent exited"));
      this.pending.clear();
      // What the view asked is answered, and what the agent asked is nobody's to answer.
      for (const viewId of this.view?.ids.values() ?? []) {
        this.view?.send(JSON.stringify({ jsonrpc: "2.0", id: viewId, error: { code: -32603, message: "the agent exited" } }));
      }
      this.view?.ids.clear();
      for (const id of [...this.asks.keys()]) { this.settleAsk(id); this.taps.onAskSettled?.(id, "gone"); }
      resolve();
    }));
  }

  get alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  /** While the agent replays a session its views already show (a resume from the session log):
   *  the replay goes nowhere. */
  private quietReplay = false;

  /**
   * Initializes the agent and starts a session in `cwd`, or loads `existing`. A `resume` takes up a
   * session its views show from its log: the agent's replay is not shown again (views are given
   * `resume.history`), and the session's choices as the view last had them are set again where
   * the agent opened it otherwise (an agent may not keep a model or mode).
   */
  async start(cwd: string, existing?: string, resume?: { history: string[]; choices: Array<{ method: string; params: Record<string, unknown> }> }): Promise<string> {
    const open = this.open(cwd, existing, resume);
    this.starting = settled(open);
    return await open;
  }

  /** Settles once start() has: the session open (its load answered, its choices set again), or not. */
  private starting: Promise<void> | undefined;

  /** The session's id once it is open. A line for the agent waits for that: one sent while the
   *  agent still loads the session is refused as "Session … not found" (Copilot 1.0.124 took 7 s
   *  to load a coordinator's session on Peter's work Mac, 2026-12-10, and the supervisor's line
   *  went in at once: the page said Copilot failed, and the line went in only when sent again). */
  private async ready(): Promise<string> {
    await this.starting;
    if (!this.sessionId || !this.opened) throw new Error("the session has not started");
    return this.sessionId;
  }

  private async open(cwd: string, existing?: string, resume?: { history: string[]; choices: Array<{ method: string; params: Record<string, unknown> }> }): Promise<string> {
    // A view that attaches while the session opens waits for these (fromView).
    if (existing) this.sessionId = existing;
    const initialize = this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...(this.taps.asksWithForms ? ELICITATION_CAPABILITY : {}) },
      clientInfo: { name: "agents-acp-host", version: "1" },
    }, 30_000);
    this.initializing = settled(initialize);
    if (existing) {
      // The load replays the session: its updates are the history a view is given. It is under way
      // from here, before the agent has answered anything: a view that asked for the session in that
      // moment had its own load sent to the agent, and was given none of the history.
      const load = initialize.then((answer) => {
        this.initialized = answer;
        if (resume) this.quietReplay = true;
        return this.request("session/load", { sessionId: existing, cwd, mcpServers: [] }, 90_000);
      });
      this.opening = settled(load);
      try {
        this.opened = { ...await load, sessionId: existing };
      } finally {
        this.quietReplay = false;
      }
      if (resume) {
        this.history.splice(0, this.history.length, ...resume.history);
        await this.restoreChoices(existing, resume.choices);
      }
      return existing;
    }
    this.initialized = await initialize;
    this.opened = await this.request("session/new", { cwd, mcpServers: [] }, 60_000);
    const sessionId = this.opened.sessionId;
    if (typeof sessionId !== "string" || !sessionId) throw new Error("the agent started no session");
    this.sessionId = sessionId;
    return sessionId;
  }

  /** Sets again the choices the session had (config options, mode, model) where the agent opened
   *  it with others. One the agent refuses stays as it opened. */
  private async restoreChoices(sessionId: string, choices: Array<{ method: string; params: Record<string, unknown> }>): Promise<void> {
    for (const choice of choices) {
      const opened = this.opened ?? {};
      if (choice.method === "session/set_config_option") {
        const options = Array.isArray(opened.configOptions) ? opened.configOptions as Array<Record<string, unknown>> : [];
        const option = options.find((entry) => entry.id === choice.params.configId);
        if (!option || option.currentValue === choice.params.value) continue;
        const answer = await this.request(choice.method, { sessionId, ...choice.params }, 15_000).catch(() => undefined);
        if (!answer) continue;
        const configOptions = Array.isArray(answer.configOptions) ? answer.configOptions
          : options.map((entry) => entry.id === choice.params.configId ? { ...entry, currentValue: choice.params.value } : entry);
        this.opened = { ...this.opened, configOptions };
      } else if (choice.method === "session/set_mode") {
        const modes = opened.modes as Record<string, unknown> | undefined;
        if (!modes || modes.currentModeId === choice.params.modeId) continue;
        if (await this.request(choice.method, { sessionId, ...choice.params }, 15_000).catch(() => undefined)) {
          this.opened = { ...this.opened, modes: { ...modes, currentModeId: choice.params.modeId } };
        }
      } else if (choice.method === "session/set_model") {
        const models = opened.models as Record<string, unknown> | undefined;
        if (!models || models.currentModelId === choice.params.modelId) continue;
        if (await this.request(choice.method, { sessionId, ...choice.params }, 15_000).catch(() => undefined)) {
          this.opened = { ...this.opened, models: { ...models, currentModelId: choice.params.modelId } };
        }
      }
    }
  }

  /**
   * Sets the session's model, effort or approval level ("model", "effort", "approvals": the
   * agent's own permissions option, else its mode) as the user chose in the project's settings,
   * from its next turn: through the agent's own config option (or its models field), and
   * told to an attached view as the agent's own update, so its chip follows. Answers "set", "same",
   * or why it could not.
   */
  async setSetting(setting: "model" | "effort" | "mode" | "approvals", wanted: string): Promise<string> {
    const sessionId = this.sessionId;
    if (!sessionId || !this.opened) return "the host holds no session";
    const request = settingRequest(setting, wanted, this.opened);
    if (!request) return "same";
    if ("missing" in request) return request.missing;
    if (request.method === "session/set_mode") {
      if (setting !== "mode" && setting !== "approvals") return `the agent offers no ${setting} setting`;
      await this.request(request.method, { sessionId, modeId: request.modeId }, 15_000);
      const modes = this.opened.modes as Record<string, unknown> | undefined;
      this.opened = { ...this.opened, modes: { ...modes, currentModeId: request.modeId } };
      this.fromAgent(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: request.modeId } } }));
      return "set";
    }
    if (request.method === "session/set_model") {
      await this.request(request.method, { sessionId, modelId: request.modelId }, 15_000);
      const models = this.opened.models as Record<string, unknown> | undefined;
      this.opened = { ...this.opened, models: { ...models, currentModelId: request.modelId } };
      this.fromAgent(JSON.stringify({ jsonrpc: "2.0", method: "_agents/current_model", params: { sessionId, modelId: request.modelId } }));
      return "set";
    }
    const answer = await this.request(request.method, { sessionId, configId: request.configId, value: request.value }, 15_000);
    const options = Array.isArray(this.opened.configOptions) ? this.opened.configOptions as Array<Record<string, unknown>> : [];
    const configOptions = Array.isArray(answer.configOptions) ? answer.configOptions
      : options.map((entry) => entry.id === request.configId ? { ...entry, currentValue: request.value } : entry);
    this.fromAgent(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "config_option_update", configOptions } } }));
    return "set";
  }

  /** What a view that loads the session later is given instead of the session's own history (a
   *  coordinator's pane shows its conversation). The view attached now goes on as it is. */
  replaceHistory(lines: string[]): void {
    this.history.splice(0, this.history.length, ...lines);
  }

  /** What a view that loads the session later is given before the session's own history (a
   *  coordinator's earlier runs). */
  prependHistory(lines: string[]): void {
    this.history.unshift(...lines);
  }

  /** Stops the running turn (session/cancel); its prompt then ends as cancelled. */
  cancel(): void {
    if (!this.sessionId) return;
    // A question that waits is answered as cancelled, as ACP asks of a client that cancels.
    for (const id of [...this.asks.keys()]) { this.answerAsk(id, null); this.taps.onAskSettled?.(id, "stopped"); }
    this.toAgent(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } }));
  }

  /** The agent's questions no view has answered (permissions), as the agent sent them. */
  pendingAsks(): Array<{ id: string; params: Record<string, unknown> }> {
    return [...this.asks].flatMap(([id, line]) => {
      const message = parse(line);
      return message?.method === "session/request_permission" && message.params ? [{ id, params: message.params }] : [];
    });
  }

  /** Answers a question of the agent's from outside a view (a thread beside the user): the
   *  option picked, or cancelled. False when it is answered already. */
  answerAsk(id: string, optionId: string | null): boolean {
    const line = this.asks.get(id);
    if (!line) return false;
    const message = parse(line);
    if (message?.method === ELICITATION_METHOD) return this.answerQuestion(id, { action: "cancel" });
    this.settleAsk(id);
    this.toAgent(JSON.stringify({ jsonrpc: "2.0", id: message?.id, result: { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } } }));
    return true;
  }

  /** Answers a question the agent asked with a form, from outside a view. False when it no longer waits. */
  answerQuestion(id: string, result: { action: "accept" | "decline" | "cancel"; content?: unknown }): boolean {
    const line = this.asks.get(id);
    if (!line) return false;
    this.settleAsk(id);
    this.toAgent(JSON.stringify({ jsonrpc: "2.0", id: parse(line)?.id, result }));
    return true;
  }

  /** A question no longer waits, and not by the view's answer: the view is told, so its card goes. */
  private settleAsk(id: string): void {
    const params = parse(this.asks.get(id) ?? "")?.params;
    const toolCallId = (params?.toolCall as { toolCallId?: unknown } | undefined)?.toolCallId ?? params?.toolCallId;
    this.asks.delete(id);
    if (typeof toolCallId === "string") {
      this.view?.send(JSON.stringify({ jsonrpc: "2.0", method: ASK_SETTLED_METHOD, params: { toolCallId } }));
    }
  }

  /** Called at the agent's first sign that it took the prompt last sent. */
  private onTaken: (() => void) | undefined;

  /** The prompt or steer last sent, while the agent has not begun on it: a steer waits for that.
   *  Claude has a line on its input a moment before it reads it, and takes a steer that comes
   *  meanwhile first, so a third quick message was answered before the second. */
  private beginning: { id?: string; steer: boolean; signFrom: number; begun: Promise<void>; done: () => void } | undefined;

  /** `id`: the agent's id of a view's prompt, whose answer ends the wait too. `steer`: what the
   *  agent still says of the step the steer broke off is no sign of it. */
  private lineSent({ id, steer = false }: { id?: string; steer?: boolean } = {}): void {
    this.beginning?.done();
    if (id !== undefined) this.turns.add(id);
    let settle = (): void => {};
    const begun = new Promise<void>((resolve) => { settle = resolve; });
    const beginning = {
      id,
      steer,
      signFrom: steer ? Date.now() + STEER_ECHO_MS : 0,
      begun,
      done: () => {
        clearTimeout(timer);
        if (this.beginning === beginning) this.beginning = undefined;
        settle();
      },
    };
    // An agent that says nothing for long has read it by then.
    const timer = setTimeout(beginning.done, STEER_WAIT_MS);
    timer.unref();
    this.beginning = beginning;
  }

  /** Prompts the agent with `text`, as typed into its TUI; resolves when its turn ends. `taken` is
   *  called once the agent works on it: having it on its input says nothing. `shown`: false for a
   *  line asked again, which the view shows once. */
  async prompt(text: string, taken?: () => void, shown = true): Promise<string | undefined> {
    const sessionId = await this.ready();
    const prompt = [{ type: "text", text }];
    // The agent does not repeat a prompt back: the view sees it from here.
    if (shown) this.userMessage(prompt, true);
    this.onTaken = taken;
    const id = `prompt-${this.nextId}`;
    this.lineSent({ id });
    const result = await this.request("session/prompt", { sessionId, prompt }).finally(() => {
      if (this.onTaken === taken) this.onTaken = undefined;
      this.turnOver(id);
    });
    taken?.();
    return typeof result.stopReason === "string" ? result.stopReason : undefined;
  }

  /** Settles when a steer may go: the agent has begun on the line before it. In the order asked. */
  private steerTurn(): Promise<void> {
    this.steerLine = this.steerLine.then(async () => {
      while (this.beginning) await this.beginning.begun;
      if (this.turns.size) this.lineSent({ steer: true });
    });
    return this.steerLine;
  }

  private steerLine: Promise<void> = Promise.resolve();
  /** The prompts whose turn is not over, by the agent's id of each. */
  private readonly turns = new Set<string>();

  /** The turn of the prompt with `id` is over: nothing is left to begin on, but for a later prompt. */
  private turnOver(id: string | undefined): void {
    if (id !== undefined) this.turns.delete(id);
    if (this.beginning?.steer || (id !== undefined && this.beginning?.id === id)) this.beginning.done();
  }

  /** Whether the agent takes steering over ACP (`_session/steering`, its initialize says so). */
  get steers(): boolean {
    const meta = (this.initialized as { _meta?: { steering?: { supported?: unknown } } } | undefined)?._meta;
    return meta?.steering?.supported === true;
  }

  /** Adds `text` to the agent's running turn: "steered", or "idle" when no turn runs (the caller
   *  prompts instead), or "unsupported" for an agent that takes no steering over ACP. */
  async steer(text: string): Promise<"steered" | "idle" | "unsupported"> {
    const sessionId = await this.ready();
    if (!this.steers) return "unsupported";
    await this.steerTurn();
    const prompt = [{ type: "text", text }];
    const result = await this.request("_session/steering", {
      sessionId, prompt, _meta: { steering: { idleBehavior: "promptRequired" } },
      // An agent that runs takes it at once; who steers (a coordinator in its turn) waits for a hung one.
    }, 10_000);
    if (result.outcome === "promptRequired") return "idle";
    this.userMessage(prompt, true, true);
    return "steered";
  }

  /** A view of the session: it gets the agent's messages, and its own pass through. The view that
   *  attaches last has the session; one before it is let go (`replaced`). */
  attach(send: (line: string) => void, replaced?: () => void, synced = false): HostedView {
    const previous = this.view;
    // A view that shows the session from its log already (it opened while the agent rested).
    const view: AttachedView = { send, ids: new Map<string, Id>(), synced };
    this.view = view;
    if (previous) replaced?.();
    return {
      fromView: (line) => { if (this.view === view) this.fromView(view, line); },
      detach: () => { if (this.view === view) this.view = undefined; },
    };
  }

  async stop(): Promise<void> {
    this.child.stdin?.end();
    this.child.kill("SIGTERM");
    await this.exited;
  }

  /** A request of the host's own; one with `timeoutMs` fails when the agent does not answer in time. */
  private request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    const id = `host-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      // One that went while a steer waited its turn answers nothing any more.
      if (!this.alive) { reject(new Error("the agent exited")); return; }
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`the agent did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.toAgent(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  private toAgent(line: string): void {
    if (this.steering?.clientLine(line)) {
      // Kiro's steer goes to it in its own words; the taps see what the view asked.
      this.taps.onClientLine?.(line);
      return;
    }
    if (this.compaction?.clientLine(line)) {
      this.taps.onClientLine?.(line);
      return;
    }
    this.launchSettings?.clientLine(line);
    this.usage?.clientLine(line);
    this.writeToAgent(line);
  }

  private writeToAgent(line: string): void {
    // First: a turn the agent began by itself ends where a prompt's begins.
    line = this.background?.clientLine(line) ?? line;
    this.taps.onClientLine?.(line);
    this.child.stdin?.write(`${this.always ? this.always.clientLine(line) : line}\n`);
  }

  /** A message of the user's, block by block as it was sent: a view that loads the session later
   *  shows its images and files as well as its text. */
  /** `steered`: it went into the turn under way, which its views say under it (`_meta.agentsSteered`). */
  private userMessage(prompt: unknown[], live: boolean, steered = false): void {
    if (!this.sessionId) return;
    for (const content of prompt) {
      const line = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: this.sessionId, update: { sessionUpdate: "user_message_chunk", content, ...(steered ? { _meta: { agentsSteered: true } } : {}) } },
      });
      this.history.push(line);
      if (live && this.view?.synced) this.view.send(line);
    }
  }

  private fromAgent(raw: string): void {
    if (this.background && this.background.agentLine(raw) === undefined) return;
    const steered = this.steering ? this.steering.agentLine(raw) : raw;
    const said = steered !== undefined && this.compaction ? this.compaction.agentLine(steered) : steered;
    if (said === undefined || this.launchSettings?.agentLine(said)) return;
    const line = this.always ? this.always.agentLine(said) : said;
    if (line === undefined) return;
    this.usage?.agentLine(line);
    this.taps.onAgentLine?.(line);
    const message = parse(line);
    if (!message) return;
    this.followSettings(message);
    if ((this.onTaken || this.beginning) && worksOnPrompt(message, this.sessionId)) {
      const taken = this.onTaken;
      this.onTaken = undefined;
      if (this.beginning && Date.now() >= this.beginning.signFrom) this.beginning.done();
      taken?.();
    }
    const key = message.id === undefined || message.id === null ? undefined : String(message.id);
    if (key !== undefined && message.method === undefined) {
      if (typeof (message.result as { stopReason?: unknown } | undefined)?.stopReason === "string" || message.error) this.turnOver(key);
      if ((message.result as { outcome?: unknown } | undefined)?.outcome === "promptRequired") this.turnOver(undefined);
      const own = this.pending.get(key);
      if (own) {
        this.pending.delete(key);
        if (message.error) own.reject(new Error(message.error.message ?? "the agent refused"));
        else own.resolve(message.result ?? {});
        return;
      }
      // A view's steer the agent took is part of the conversation; one it did not take comes
      // again as a prompt.
      const steer = this.steered.get(key);
      if (steer) {
        this.steered.delete(key);
        if (!message.error && message.result?.outcome !== "promptRequired") this.userMessage(steer, false);
      }
      const view = this.view;
      const viewId = view?.ids.get(key);
      if (view && viewId !== undefined) {
        view.ids.delete(key);
        view.send(JSON.stringify({ ...message, id: viewId }));
      }
      return;
    }
    // The agent takes back what it asked (its turn was stopped, its tool aborted).
    if (message.method === "$/cancel_request") {
      const taken = String((message.params as { requestId?: unknown } | undefined)?.requestId);
      if (this.asks.has(taken)) { this.settleAsk(taken); this.taps.onAskSettled?.(taken, "stopped"); }
      return;
    }
    if (key !== undefined) {
      // A form nothing here can show (an MCP server's) is refused, as it is where no forms are offered.
      if (message.method === ELICITATION_METHOD && !askedOfElicitation(message.params)) {
        this.toAgent(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { action: "decline" } }));
        return;
      }
      this.asks.set(key, line);
      if (message.method === ELICITATION_METHOD) this.taps.onQuestion?.(key, message.params as Record<string, unknown>);
      if (message.method === "session/request_permission" && message.params) this.taps.onAsk?.(key, message.params as Record<string, unknown>);
    } else if (message.method === "session/update" && message.params?.sessionId === this.sessionId) {
      // The agent's replay of a session its views show from the log: drawn already.
      if (this.quietReplay && (message.params?.update as { sessionUpdate?: unknown } | undefined)?.sessionUpdate !== "available_commands_update") return;
      this.history.push(line);
      // A view not given the history yet gets this update with it.
      if (!this.view?.synced) return;
    }
    this.view?.send(key !== undefined ? this.askedOf(line) : line);
  }

  /** The agent's question as a view gets it: with its no alone where a view may only refuse. */
  private askedOf(line: string): string {
    const message = parse(line);
    if (message?.method !== "session/request_permission" || !this.taps.onlyRefuses?.()) return line;
    return JSON.stringify({ ...message, params: { ...message.params, options: refusals(message.params?.options) } });
  }

  private loadsOwnSession(message: Message): boolean {
    return (message.method === "session/load" || message.method === "session/resume")
      && this.sessionId !== undefined && message.params?.sessionId === this.sessionId;
  }

  /** The session's history so far; what comes after goes to the view live. */
  private giveHistory(view: AttachedView): void {
    for (const update of this.history) view.send(update);
    view.synced = true;
  }

  private answerLoad(view: AttachedView, id: Id): void {
    const { sessionId: _sessionId, ...opened } = this.opened ?? {};
    view.send(JSON.stringify({ jsonrpc: "2.0", id, result: opened }));
    for (const ask of this.asks.values()) view.send(this.askedOf(ask));
  }

  /** `answer` once `work` is done, for a view still attached; an error answer if it failed. */
  private whenSettled(view: AttachedView, id: Id, work: Promise<void>, answer: () => void): void {
    work.then(
      () => { if (this.view === view) answer(); },
      (error: unknown) => {
        if (this.view !== view) return;
        const reason = error instanceof Error ? error.message : String(error);
        view.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: `The session did not open: ${reason}` } }));
      },
    );
  }

  /** A view that loads the session later is given the mode and settings it has now, not those
   *  it opened with. */
  private followSettings(message: Message): void {
    const update = message.params?.update as { sessionUpdate?: unknown; currentModeId?: unknown; configOptions?: unknown } | undefined;
    if (!this.opened || message.method !== "session/update" || message.params?.sessionId !== this.sessionId) return;
    const modes = this.opened.modes as Record<string, unknown> | undefined;
    if (update?.sessionUpdate === "current_mode_update" && modes && typeof update.currentModeId === "string") {
      this.opened = { ...this.opened, modes: { ...modes, currentModeId: update.currentModeId } };
    } else if (update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.opened = { ...this.opened, configOptions: update.configOptions };
    }
  }

  /** Whether a view's setting is the agent's approval level: any mode, and any option but its model or effort. */
  private setsLevel(message: Message): boolean {
    if (message.method === "session/set_mode") return true;
    const options = Array.isArray(this.opened?.configOptions) ? this.opened.configOptions as Array<{ id?: unknown; category?: unknown }> : [];
    const option = options.find((each) => each.id === (message.params as { configId?: unknown } | undefined)?.configId);
    return option?.category !== "model" && option?.category !== "thought_level";
  }

  private fromView(view: AttachedView, line: string): void {
    const message = parse(line);
    if (!message) return;
    const id = message.id;
    if (id === undefined || id === null) {
      this.toAgent(line);
      return;
    }
    // The host's own initialize or session open is under way: the view's waits for it. A load is
    // given the history so far at once, the rest live, and its answer once the session is open.
    if (message.method === "initialize" && !this.initialized && this.initializing) {
      this.whenSettled(view, id, this.initializing, () => view.send(JSON.stringify({ jsonrpc: "2.0", id, result: this.initialized })));
      return;
    }
    if (this.loadsOwnSession(message) && !this.opened && this.opening) {
      this.giveHistory(view);
      this.whenSettled(view, id, this.opening, () => this.answerLoad(view, id));
      return;
    }
    if (message.method === undefined) {
      // The view answers the agent's question, unless it was answered from elsewhere meanwhile.
      const asked = parse(this.asks.get(String(id)) ?? "");
      const picked = (message.result as { outcome?: { optionId?: unknown } } | undefined)?.outcome?.optionId;
      if (asked?.method === "session/request_permission" && picked !== undefined && this.taps.onlyRefuses?.() && !refusals(asked.params?.options).some((option) => option.optionId === picked)) return;
      if (!this.asks.delete(String(id))) return;
      this.taps.onAskSettled?.(String(id), "answered", message.result);
      this.toAgent(line);
      return;
    }
    if (message.method === "initialize" && this.initialized) {
      view.send(JSON.stringify({ jsonrpc: "2.0", id, result: this.initialized }));
      return;
    }
    if (this.loadsOwnSession(message) && this.opened) {
      this.giveHistory(view);
      this.answerLoad(view, id);
      return;
    }
    if ((message.method === "session/set_mode" || message.method === "session/set_config_option") && this.taps.onlyRefuses?.() && this.setsLevel(message)) {
      view.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32600, message: "What this agent may do without asking takes this computer's password: choose it on the page of its project, or where this computer joined it." } }));
      return;
    }
    const agentId = `view-${this.nextViewId++}`;
    const prompt = message.params?.sessionId === this.sessionId && Array.isArray(message.params?.prompt) ? message.params.prompt as unknown[] : undefined;
    if (prompt && message.method === "session/prompt") {
      this.userMessage(prompt, false);
      this.lineSent({ id: agentId });
    }
    if (prompt && message.method === "_session/steering") this.steered.set(agentId, prompt);
    view.ids.set(agentId, id);
    const send = () => this.toAgent(JSON.stringify({ ...message, id: agentId }));
    if (message.method !== "_session/steering") send();
    else void this.steerTurn().then(send);
  }
}
