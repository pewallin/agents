// `surface run`: type a command into a terminal pane at its prompt, wait until the shell has the
// prompt back, and answer only what the command wrote. Typing goes through the app
// (surface.send-text), so the app's consent decides as for any typing; waiting and reading ask
// tmux, which knows the pane's foreground program and its lines.

import { invokeControl } from "./app-commands.js";
import { fail } from "./output.js";
import { hostIDFromRef, localPaneRef, paneIDFromRef, runTMux } from "./panes.js";
import { sleep } from "./placement.js";
import type { CommandParams, PaneRef } from "./types.js";

// Programs that are a shell waiting at its prompt when they are the pane's foreground program.
const SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "pwsh", "xonsh", "elvish", "ion", "login"]);

export function isShell(program: string | undefined) {
  const name = String(program || "").trim().replace(/^-/, "").split("/").pop();
  return SHELLS.has(name as string);
}

/** A call to tmux, as runTMux: what it printed, undefined when it failed. */
type TmuxCall = (args: string[]) => string | undefined;

export interface PaneProbe {
  /** The pane's foreground program. */
  program: string;
  atPrompt: boolean;
  dead: boolean;
  history: number;
  cursorY: number;
  cursorLine: number;
  /** Changes when the program or the cursor's place does. */
  key: string;
}

// The pane as tmux knows it: its foreground program and where its cursor line is, counted from
// the oldest line of its history.
export function paneProbe(paneID: string, tmux: TmuxCall = runTMux): PaneProbe | undefined {
  const line = tmux(["display-message", "-p", "-t", paneID, "#{pane_current_command}\t#{history_size}\t#{cursor_y}\t#{pane_dead}\t#{cursor_x}"]);
  if (line === undefined) return undefined;
  const [program, history, cursorY, dead, cursorX] = line.split("\t");
  const cursorLine = (Number(history) || 0) + (Number(cursorY) || 0);
  return { program, atPrompt: isShell(program) && dead !== "1", dead: dead === "1", history: Number(history) || 0, cursorY: Number(cursorY) || 0, cursorLine, key: `${program}\t${cursorLine}\t${cursorX}` };
}

// Whether a pane is at its shell's prompt now (surface read's atPrompt): undefined when tmux does
// not know the pane (a host's).
export function paneAtPrompt(paneRef: PaneRef, tmux = runTMux) {
  if (hostIDFromRef(paneRef) && hostIDFromRef(paneRef) !== "local") return undefined;
  return paneProbe(paneIDFromRef(paneRef) as string, tmux)?.atPrompt;
}

// The lines a command wrote: from the line it was typed on (dropped, with the prompt before it)
// to the line before the cursor (the prompt it left), trailing blank lines left out.
export function commandOutput(lines: string[]) {
  const body = lines.slice(1, -1);
  while (body.length > 0 && body[body.length - 1].trim() === "") body.pop();
  return body.join("\n");
}

function capture(paneID: string, fromLine: number, probe: PaneProbe, tmux: TmuxCall) {
  // tmux counts the visible lines from 0 and the history before them as negative.
  const start = Math.max(fromLine, 0) - probe.history;
  const text = tmux(["capture-pane", "-p", "-J", "-t", paneID, "-S", String(start), "-E", String(probe.cursorY)]);
  return text === undefined ? [] : text.split("\n");
}

interface PromptWait {
  /** The pane before the command was typed. */
  from?: PaneProbe;
  timeoutMs: number;
  settleMs?: number;
  pollMs?: number;
  tmux?: TmuxCall;
  now?: () => number;
  wait?: (ms: number) => Promise<unknown>;
}

// Waits until the command has ended: the shell is the foreground program again and the pane has
// stopped changing for a moment. A builtin (cd) never leaves the shell; a long command does.
export async function waitForPrompt(paneID: string, { from, timeoutMs, settleMs = 500, pollMs = 150, tmux = runTMux, now = Date.now, wait = sleep }: PromptWait) {
  const deadline = now() + timeoutMs;
  // Return moves the cursor off the line the command was typed on: until then nothing has run.
  let moved = false;
  let last = from?.key;
  let steadySince = now();
  let probe;
  while (now() < deadline) {
    await wait(pollMs);
    probe = paneProbe(paneID, tmux);
    if (!probe) return { probe: undefined, finished: false, gone: true };
    if (probe.dead) return { probe, finished: true, gone: false };
    if (probe.key !== last) {
      if (last !== undefined) moved = true;
      last = probe.key;
      steadySince = now();
    } else if (moved && probe.atPrompt && now() - steadySince >= settleMs) {
      return { probe, finished: true, gone: false };
    }
  }
  return { probe, finished: false, gone: false };
}

export async function runInPane(currentSocketPath: string, params: CommandParams, { tmux = runTMux, invoke = invokeControl } = {}) {
  const pane = params.pane === undefined ? undefined : localPaneRef(/^%?\d+$/.test(String(params.pane)) ? `%${String(params.pane).replace(/^%/, "")}` : String(params.pane));
  if (!pane) fail(64, "usage", "surface run needs --pane: the terminal pane to run the command in (`agents app ls` lists them).");
  const host = hostIDFromRef(pane);
  if (host && host !== "local") {
    fail(64, "usage", `surface run works on this Mac's panes; on ${host}'s use surface send-text --submit and surface read.`);
  }
  const text = String(params.text ?? "");
  if (!text.trim()) fail(64, "usage", "surface run takes the command to run: agents app surface run \"npm test\" --pane %12.");
  if (text.includes("\n")) fail(64, "usage", "surface run takes one command line; join several with && or ;.");
  const timeoutSeconds = params.timeout === undefined ? 60 : Number(params.timeout);
  if (!(timeoutSeconds > 0 && timeoutSeconds <= 600)) fail(64, "usage", "--timeout is 1-600 seconds.");
  const paneID = paneIDFromRef(pane) as string;
  const before = paneProbe(paneID, tmux);
  if (!before) fail(1, "paneNotFound", `No pane ${pane}: \`agents app ls\` lists the panes.`);
  if (!before.atPrompt) {
    fail(1, "notAtPrompt", `${pane} is not at a shell prompt: it runs ${before.program || "something"}. Wait for it, or read it with surface read; type into a program with surface send-text.`, { pane, program: before.program });
  }
  const typed = await invoke(currentSocketPath, "surface.send-text", { pane, text, submit: "true", ...(params.wait !== undefined ? { wait: params.wait } : {}) });
  // Refused, failed, or waiting for the user's yes (pending): nothing ran yet, say so as it is.
  if (typed.ok === false || typed.result?.pending) return { ...typed, command: "surface.run" };
  const ended = await waitForPrompt(paneID, { from: before, timeoutMs: timeoutSeconds * 1000, tmux });
  if (ended.gone) return { ok: true, command: "surface.run", made: [], changed: {}, result: { pane, finished: false, output: "", note: "The pane closed while the command ran." } };
  const probe = ended.probe!;
  const lines = capture(paneID, before.cursorLine, probe, tmux);
  // Still running: everything after the typed line, the cursor's line included.
  const output = ended.finished ? commandOutput(lines) : lines.slice(1).join("\n").replace(/\s+$/, "");
  return {
    ok: true,
    command: "surface.run",
    made: [],
    changed: {},
    result: {
      pane,
      finished: ended.finished,
      output,
      ...(ended.finished ? {} : { program: probe.program, note: `Still running after ${timeoutSeconds} s (${probe.program}). Read on with surface read --pane ${pane}, or stop it with surface send-key ctrl-c.` }),
    },
  };
}
