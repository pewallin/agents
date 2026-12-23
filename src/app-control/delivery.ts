// Screen state, delivery state and message records.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { RIDER_SUFFIX, pruneMessages, queueNames } from "./messages.js";
import { runTMux } from "./panes.js";
import { parseTerminalQuestion } from "../terminal-question.js";
import { AT_PROMPT_STATES, oneLine, paneRunsAgent } from "./processes.js";
import { readJSON, writeFileAtomic } from "./program.js";
import { supervisorLog } from "./supervisor-tick.js";
import type { MessageRecord, PaneRecord } from "./types.js";

export function paneContent(paneID: string) {
  const text = runTMux(["capture-pane", "-p", "-t", paneID, "-S", "-15"]);
  return text === undefined
    ? {}
    : { text, hash: crypto.createHash("sha1").update(text).digest("hex") };
}

// What an agent's screen shows, for an agent whose hooks say nothing (Codex with hooks it was
// not allowed to run, an agent without hooks): a choice it waits on (a permission or a question
// with numbered options), work in progress, or its input prompt. Claude Code, Codex and Kiro
// draw these much alike.
export const SCREEN_CHOICE = /^\s*[❯›>]\s*\d+[.)]\s+\S/;
// A spinner line ("✻ Architecting…", "• Working (12s • esc to interrupt)", Copilot's
// "◎ Working · 86 B esc esc interrupt" and "◎ Working esc esc edit prompt", or its older
// "(Esc to cancel)"), not a reply's bullet.
export const SCREEN_WORKING = /esc to interrupt|\besc esc\b|\(esc to cancel\b|\(\d+m? ?\d*s [·•]|^\s*[^\w\s⏺•]\s+[A-Z][a-z]+…/i;
export const SCREEN_PROMPT = /^\s*[❯›>](\s|$)/;

// What a TUI writes under what it asks (Kiro's permission: "esc to close · ↑↓ to navigate · ↵ to
// select", with "❯ Allow once" above); under its prompt Enter sends.
export const SCREEN_CHOICE_HINT = /(?:\benter\b|[↵⏎]).{0,12}\b(?:confirm|select|choose|continue|accept)\b/i;
export const SCREEN_STARTING = /^\s*[❯›>]\s+Initializing\b/;

export function screenState(text: string | undefined) {
  const lines = String(text || "").split(/\r?\n/).filter(line => line.trim());
  const bottom = (count: number) => lines.slice(-count);
  if (bottom(14).some(line => SCREEN_CHOICE.test(line))) return "choice";
  // A question the TUI asks before its session, marked like a prompt: Claude's folder trust ("❯ No,
  // exit" over "Yes, I trust this folder"). A line typed there, with its Enter, answers it.
  if (parseTerminalQuestion(String(text || "")) || bottom(3).some(line => SCREEN_CHOICE_HINT.test(line))) return "choice";
  if (bottom(8).some(line => SCREEN_WORKING.test(line))) return "working";
  // Kiro shows its prompt before it listens to it ("› Initializing · type to queue a message"), and
  // throws away what was typed there.
  if (bottom(6).some(line => SCREEN_STARTING.test(line))) return "working";
  if (bottom(6).some(line => SCREEN_PROMPT.test(line))) return "prompt";
  return undefined;
}

// What a TUI draws under its prompt: its footer of keys and context, and rules around the field.
const SCREEN_FOOTER = /context left|tokens? used|\bsend\b|\bnewline\b|\bshortcuts\b|\besc\b.{0,20}\b(?:interrupt|cancel|back)\b|^[─━╌═-]{3,}$/i;

// The error an agent's TUI ended its turn on, when it is the last thing it drew above its prompt:
// Codex marks one with "■" ("■ You've hit your usage limit. … try again at 5:42 PM.") and goes
// back to its prompt without its Stop hook, so its turn looked merely stopped (Peter's Codex
// threads ran out of usage, 2026-12-21, and their pages said nothing of it). Wrapped lines join.
export function screenErrorLine(text: string | undefined) {
  const lines = String(text || "").split(/\r?\n/).map(line => line.replace(/[│┃]/g, "").trim());
  let at = lines.length - 1;
  while (at >= 0 && (!lines[at] || SCREEN_PROMPT.test(lines[at]) || SCREEN_FOOTER.test(lines[at]))) at--;
  const tail = [];
  for (let seen = 0; at >= 0 && seen < 4; at--, seen++) {
    if (!lines[at]) break;
    tail.unshift(lines[at]);
    if (/^■\s*\S/.test(lines[at])) return oneLine(tail.join(" ").replace(/^■\s*/, ""), 300);
    // A line of its own (a bullet, a tool's output) is drawn after the error: the error is over.
    if (/^[•◦⏺✻└├›❯>⚠✔✗]/.test(lines[at])) return undefined;
  }
  return undefined;
}

// The lines of the choice a worker waits on, for its coordinator to pass on.
export function screenChoiceText(text: string | undefined) {
  const lines = String(text || "").split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^[─╌━-]+$/.test(line));
  const bottom = lines.slice(-14);
  const first = bottom.findIndex(line => SCREEN_CHOICE.test(line));
  return oneLine(bottom.slice(Math.max(0, first - 3)).join(" "), 400);
}

/** A pane's screen as the supervisor keeps it between its ticks. */
export interface WatchedScreen {
  text?: string;
  hash?: string;
  stableTicks?: number;
  /** When a line was last given to its agent, and when the supervisor saw that agent begin on it. */
  deliveredAt?: number;
  begunAt?: number;
}

// The states a hook reports; anything else (nothing, or "unknown") leaves it to the screen.
export const HOOK_STATES = new Set<string | undefined>(["working", "idle", "question", "attention", "compacting"]);

// The agent's state: its hooks first, else its screen. A harness whose hooks say nothing of a
// permission it asks (Codex) reads "working" while its screen stands still on the choice: there the
// screen decides. Not in a pane whose host holds the session, whose terminal only retells it. A prompt counts as idle once the screen
// has stood still for two polls, so a turn that only paused is not taken for its end.
export function effectiveStatus(hookStatus: string | undefined, pane: WatchedScreen | undefined, { hosted = () => false }: { hosted?: () => boolean } = {}) {
  if (hookStatus === "working" && (pane?.stableTicks as number) >= 2 && screenState(pane!.text) === "choice" && !hosted()) return "attention";
  if (HOOK_STATES.has(hookStatus as string)) return hookStatus;
  switch (screenState(pane?.text)) {
  case "choice": return "attention";
  case "working": return "working";
  case "prompt": return (pane!.stableTicks as number) >= 2 ? "idle" : undefined;
  default: return undefined;
  }
}

// Why a queued line may not be typed into the pane yet, or nothing when it may.
// A pane whose ACP host holds the session (`hosted`) takes its lines as prompts through the host,
// never typed: what its screen does says nothing, and waiting for it to stand still held each of
// the user's messages to a coordinator 2-5 s after its turn ended (Peter's work Mac, 2026-12-19).
//
// An agent just given a line still says it is idle until it begins. So the next line waits until the
// supervisor has seen it begin, and then for a state read after that; 10 s at most, for an agent
// that shows nothing. So it is for the user's own words (`users`), which stood still for the whole
// 10 s after a short turn or a Stop (Peter, 2026-12-23). What agents send waits the 10 s always:
// notes that come close together then share a turn, and each turn costs tokens.
export const BEGIN_PATIENCE_MS = 10000;

export function deliveryHold(record: PaneRecord, status: string | undefined, pane: WatchedScreen, now: number, { hosted = false, users = false } = {}) {
  if (!AT_PROMPT_STATES.has(status as string)) return `the agent in pane ${record.paneID} is ${status || "in an unknown state"}, not waiting at its prompt`;
  if (record.inMode) return `pane ${record.paneID} is in copy mode`;
  const front = paneRunsAgent(record);
  if (!front.ok) return front.reason;
  if (!hosted && !((pane.stableTicks as number) >= 2)) return `the screen of pane ${record.paneID} is still changing`;
  const given = pane.deliveredAt || 0;
  const begun = pane.begunAt || 0;
  if (now - given <= BEGIN_PATIENCE_MS && !(users && begun > given && begun < now)) return `the agent in pane ${record.paneID} was given a line moments ago`;
  return undefined;
}

// Per target pane, what its queue holds and why it waits, or when lines last reached it; `agent
// status` shows it, so a queued line is not taken for a delivered one.
export function deliveryFile(program: string, uuid: string) {
  return path.join(program, ".run", "delivery", `${uuid}.json`);
}

/** What a pane's delivery file holds. */
export interface DeliveryNote { pane: string; queued?: number; delivered: number; deliveredAt?: string; waiting?: string; waitingSince?: string; byUser?: boolean }

export interface DeliveryUpdate { queued?: number; waiting?: string; delivered?: number; byUser?: boolean }

export function noteDelivery(program: string, uuid: string, paneID: string, update: DeliveryUpdate, now: number) {
  const file = deliveryFile(program, uuid);
  const previous = readJSON<Partial<DeliveryNote>>(file, {});
  const at = new Date(now).toISOString();
  const next: DeliveryNote = { pane: paneID, queued: update.queued, deliveredAt: previous.deliveredAt, delivered: previous.delivered || 0 };
  if (update.waiting) {
    next.waiting = update.waiting;
    next.waitingSince = previous.waiting === update.waiting ? previous.waitingSince : at;
    if (previous.waiting !== update.waiting) supervisorLog(`holding ${update.queued} message(s) for ${paneID}: ${update.waiting}`);
  }
  if (update.delivered) {
    next.deliveredAt = at;
    next.delivered += update.delivered;
    // Only the user's own words went in (agents project send): a turn of the user's.
    if (update.byUser) next.byUser = true;
    supervisorLog(`delivered ${update.delivered} message(s) to ${paneID}`);
  } else if (previous.byUser) {
    next.byUser = true;
  }
  if (JSON.stringify(next) !== JSON.stringify(previous)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  }
}

// The lines still queued for a pane: counted from the queue itself, which is the truth, with the
// supervisor's latest reason for holding them.
export function deliveryState(program: string, uuid: string) {
  if (!uuid) return {};
  let queued = 0;
  try {
    queued = fs.readdirSync(path.join(program, ".queue", uuid)).filter(name => name.endsWith(".txt")).length;
  } catch {
    queued = 0;
  }
  const noted = readJSON<Partial<DeliveryNote>>(deliveryFile(program, uuid), {});
  const riders = queueNames(program, uuid, RIDER_SUFFIX).length;
  return {
    queued: queued || undefined,
    // Lines sent with --no-wake, which go out with the next queued line.
    riding: riders || undefined,
    waiting: queued ? noted.waiting || "the supervisor has not looked at the pane yet" : undefined,
    waitingSince: queued ? noted.waitingSince : undefined,
    deliveredAt: noted.deliveredAt,
  };
}

// Delivery records. Each message has an id and a record of where it stands, which `agents send`
// returns and `agents delivery <id>` shows. The states say only what is known:
//   queued        waits in the queue for the agent's prompt
//   typing        claimed and being typed into the prompt
//   delivered     typed into the prompt and submitted with Enter (the harness took it as input)
//   begun         its agent works since: it took the line (taken.ts)
//   notTaken      nothing shows that its agent began on it, or its host says it refused it; whoever
//                 counts on it was told, and it is not sent again
//   steering      being handed to the harness's steering API
//   steered       the harness accepted it into the agent's current turn
//   acknowledged  the harness lists it as user input of that turn (Codex: an item with its id)
//   offered       in the pane's steer inbox, for the agent's own hook or extension to take at
//                 a safe point of its turn (Claude Code: after a tool call); withdrawn as notSent
//                 if the turn ends first
//   notSent       steering was not possible, or the turn ended before the agent took it;
//                 nothing reached the agent
//   undelivered   its agent's pane went away before the line could be typed
// No state says "read": nothing tells that the model took it in.
export const MESSAGE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function newMessageID() {
  return `m-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

export function messageRecordFile(program: string, id: string) {
  return path.join(program, ".run", "messages", `${id}.json`);
}

export function readMessageRecord(program: string, id: string) {
  return readJSON<MessageRecord | undefined>(messageRecordFile(program, id), undefined);
}

export function writeMessageRecord(program: string, record: MessageRecord, state: string, detail?: string, extra: Partial<MessageRecord> = {}): MessageRecord {
  const at = new Date().toISOString();
  const next = { ...record, ...extra, state, updatedAt: at, history: [...(record.history || []), { at, state, ...(detail ? { detail } : {}) }].slice(-20) };
  writeFileAtomic(messageRecordFile(program, record.id), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

// The record of a queued line, when it has one: lines queued by an older CLI, or by the supervisor
// before it kept records, have none.
export function updateMessageRecord(program: string, id: string | undefined, state: string, detail?: string, extra?: Partial<MessageRecord>) {
  if (!id) return undefined;
  const record = readMessageRecord(program, id) || { id };
  return writeMessageRecord(program, record, state, detail, extra);
}

// Records go with the messages they stand for.
export function pruneMessageRecords(program: string) {
  pruneMessages(path.join(program, ".run", "messages"));
  // Lines that never reached their agent, kept as long (44 from November in Peter's project).
  pruneMessages(path.join(program, ".queue", ".undelivered"));
}
