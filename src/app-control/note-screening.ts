// @ts-nocheck
// Notes a coordinator reads to know what goes on in its threads (a thread's post, the user's
// message there) are screened by a cheap model before they may start a turn of its own (Peter,
// 2026-12-20: "can these wakes run on a cheap model that decides whether the real coordinator
// wakes? otherwise it gets them as unread next time it runs"). Each such note once began a turn
// of the coordinator two minutes on, with its whole context: 67 of a Kiro coordinator's 131 turns
// in a day ended doing nothing. Holding them all until the coordinator's next line cut those, but
// also its timely interventions, which he wants kept ("coordinator intervention is sometimes
// important").
//
// So a note still waits its THREAD_NOTE_DUE_MS for a line it can ride with. Then the project's own
// agent harness, with its cheapest model and no tools, reads the notes beside the threads' digest
// and says WAKE or HOLD. WAKE goes in at once (and starts a coordinator that rested); HOLD waits
// for the coordinator's next line, however long. A harness it cannot run, an answer it cannot
// read wakes as before.
//
// A live trial (2026-12-20, three Claude threads, real Haiku): eight routine notes held, each in
// about five seconds; a note that replaced a done thread's function was held while no thread was
// open, so the prompt says done threads' work still counts. Over 11 made-up notes it then woke for
// every one it should; it still wakes now and then for a change the user asked for in a thread,
// which it cannot see.
//
// How a project takes its notes is its own (program.json noteWakes, Peter 2026-12-20: "what you
// already did could be the default and the old way an option"):
//   "screen"  (default) as above;
//   "hold"    no model: every note waits for the coordinator's next line (what 71c7deb did);
//   "always"  the old way: every note goes in once due, two minutes on.
import { execFile, execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { NOTE_WAKES, noteSettings } from "./agent-settings.js";
import { readQueued, settleScreened } from "./messages.js";
import { oneLine } from "./processes.js";
import { threadsDigest } from "./threads.js";

/** How long a screening may take before the notes wake the coordinator as before. */
export const SCREEN_TIMEOUT_MS = 90_000;

export { NOTE_WAKES };

/** How the project takes its threads' notes (program.json noteWakes): "screen" unless it says. */
export function noteWakes(program) {
  return noteSettings(program).mode;
}

/** Kiro's cheapest Haiku among the models this account offers (`--list-models --format json`). */
export function kiroScreenModel(list) {
  const models = Array.isArray(list?.models) ? list.models : [];
  const haiku = models
    .filter((model) => /haiku/i.test(String(model?.model_id ?? "")))
    .sort((a, b) => (Number(a.rate_multiplier) || 1) - (Number(b.rate_multiplier) || 1));
  return haiku[0]?.model_id;
}

let kiroModel;
function cachedKiroModel() {
  if (kiroModel !== undefined) return kiroModel || undefined;
  try {
    kiroModel = kiroScreenModel(JSON.parse(execFileSync("kiro-cli", ["chat", "--list-models", "--format", "json"], { encoding: "utf8", timeout: 15_000, cwd: os.tmpdir(), stdio: ["ignore", "pipe", "ignore"] }))) || "";
  } catch {
    kiroModel = "";
  }
  return kiroModel || undefined;
}

/**
 * How the project's harness answers one prompt with a cheap model and no tools, or nothing when
 * it cannot here. Claude Code's Haiku; Kiro's cheapest Haiku. Codex, Copilot and the others have
 * no screening yet: their notes wake as before.
 */
export function screenCommand(agent, prompt, model = undefined, kiro = cachedKiroModel) {
  if (agent === "claude") {
    return { command: "claude", args: ["-p", "--model", model || "haiku", "--tools", "", "--strict-mcp-config", "--no-session-persistence", prompt] };
  }
  if (agent.startsWith("kiro")) {
    const chosen = model || kiro();
    if (!chosen) return undefined;
    return { command: "kiro-cli", args: ["chat", "--no-interactive", "--trust-tools=", "--workspace-trust", "untrusted", "--model", chosen, "--wrap", "never", prompt] };
  }
  return undefined;
}

export function screenPrompt(digest, notes) {
  return [
    "You screen notes for the coordinator of a project. The coordinator is a costly agent that leads several threads (worker agents), each with a task of its own, and talks with the user. Waking it costs a turn with its whole context, so wake it only when a note calls for it to act now:",
    "- the note changes the project's plan, or what another thread should do;",
    "- a thread repeats or works against another thread's work, or asks what another thread or the coordinator already has;",
    "- a thread finds a bug, gap or wrong assumption in another thread's work, works around it, copies or replaces it with its own, or changes something another thread's work uses;",
    "- the user, writing in a thread, asks for something only the coordinator can do (start, stop or join threads, decide between them);",
    "- something is stuck or failed and no one else will see it.",
    "Otherwise HOLD: the coordinator reads the notes the next time it runs. A thread reporting progress or its result to the user, or the user talking with a thread about that thread's own task, is HOLD.",
    "Only open threads are listed below. Threads that are done are left out, but their work stays in the project: a note about it calls for the coordinator as much as one about an open thread's.",
    "Answer with one line: WAKE or HOLD, a colon, and at most 15 words why.",
    "",
    "The threads now:",
    digest?.trim() || "(none open now; earlier threads are done)",
    "",
    "The notes:",
    ...notes.map((note) => `- ${oneLine(note, 600)}`),
  ].join("\n");
}

/** WAKE or HOLD from the model's answer (whichever it says first), with its reason; nothing when
 *  it said neither. */
export function parseVerdict(text) {
  const match = String(text || "").match(/\b(WAKE|HOLD)\b\s*[:\-–]?\s*([^\n]*)/);
  if (!match) return undefined;
  return { verdict: match[1] === "WAKE" ? "wake" : "hold", why: oneLine(match[2] || "", 160) };
}

/** Runs the screening; answers its verdict, or nothing when it could not (the notes then wake). */
export function runScreening(agent, prompt, { model = undefined, timeout = SCREEN_TIMEOUT_MS, command = screenCommand } = {}) {
  const how = command(agent, prompt, model);
  if (!how) return Promise.resolve({ verdict: undefined, why: `${agent || "its agent"} cannot screen notes` });
  return new Promise((resolve) => {
    execFile(how.command, how.args, { cwd: os.tmpdir(), timeout, encoding: "utf8", maxBuffer: 1024 * 1024, env: { ...process.env, NO_COLOR: "1" } }, (error, stdout) => {
      const parsed = parseVerdict(String(stdout || "").replace(/\x1b\[[0-9;]*m/g, ""));
      if (parsed) resolve(parsed);
      else resolve({ verdict: undefined, why: error ? oneLine(error.message, 160) : "its answer said neither WAKE nor HOLD" });
    });
  });
}

// Notes being screened now, by queue and file: a screening runs beside the supervisor's loop, once
// per note.
const screening = new Set();

/**
 * A coordinator's notes that waited their time (promoteDueRiders' `screen`) are screened beside
 * the supervisor's loop: those that need it now go in, the rest wait for its next line. Off for the
 * project, or with no screening here, they go in now as before. Every verdict is logged.
 */
export function screenNotes(program, uuid, names, { run = runScreening, log = (_line) => {}, digest = threadsDigest } = {}) {
  const fresh = names.filter((name) => !screening.has(`${uuid}/${name}`));
  if (fresh.length === 0) return Promise.resolve(undefined);
  const { mode, agent, model } = noteSettings(program);
  if (mode !== "screen") {
    settleScreened(program, uuid, fresh, mode === "hold" ? "hold" : undefined);
    return Promise.resolve(undefined);
  }
  for (const name of fresh) screening.add(`${uuid}/${name}`);
  const dir = path.join(program, ".queue", uuid);
  const notes = fresh.map((name) => readQueued(path.join(dir, name))?.summary).filter(Boolean);
  let threads;
  try { threads = digest(program); } catch { threads = undefined; }
  return Promise.resolve().then(() => run(agent, screenPrompt(threads, notes), { model })).then((result) => {
    const settled = settleScreened(program, uuid, fresh, result?.verdict);
    const said = result?.verdict ? `${result.verdict}${result.why ? `: ${result.why}` : ""}` : `not screened, so they go in (${result?.why || "no answer"})`;
    log(`screened ${settled} note(s) for the coordinator with ${agent}${model ? ` (${model})` : ""}: ${said}`);
    return result;
  }, (error) => {
    settleScreened(program, uuid, fresh, undefined);
    log(`screening notes for the coordinator failed, so they go in: ${oneLine(String(error?.message || error), 160)}`);
    return undefined;
  }).finally(() => {
    for (const name of fresh) screening.delete(`${uuid}/${name}`);
  });
}
