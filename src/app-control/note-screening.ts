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
// On 2026-12-24 it woke a coordinator for threads that only began their task, so the prompt names
// that, and a thread asking the user something of its own, as HOLD. Eight runs a note with real
// Haiku: such real notes then held every time, and five made-up ones that should wake did in all 40.
//
// How a project takes its notes is its own (program.json noteWakes, Peter 2026-12-20: "what you
// already did could be the default and the old way an option"):
//   "screen"  (default) as above;
//   "hold"    no model: every note waits for the coordinator's next line (what 71c7deb did);
//   "always"  the old way: every note goes in once due, two minutes on.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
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
export function noteWakes(program: string) {
  return noteSettings(program).mode;
}

/** Kiro's cheapest Haiku among the models this account offers (`--list-models --format json`). */
export function kiroScreenModel(list: { models?: unknown } | undefined): string | undefined {
  const models: Array<{ model_id?: string; rate_multiplier?: number }> = Array.isArray(list?.models) ? list.models : [];
  const haiku = models
    .filter((model) => /haiku/i.test(String(model?.model_id ?? "")))
    .sort((a, b) => (Number(a.rate_multiplier) || 1) - (Number(b.rate_multiplier) || 1));
  return haiku[0]?.model_id;
}

let kiroModel: string | undefined;
function cachedKiroModel() {
  if (kiroModel !== undefined) return kiroModel || undefined;
  try {
    kiroModel = kiroScreenModel(JSON.parse(execFileSync("kiro-cli", ["chat", "--list-models", "--format", "json"], { encoding: "utf8", timeout: 15_000, cwd: os.tmpdir(), stdio: ["ignore", "pipe", "ignore"] }))) || "";
  } catch {
    kiroModel = "";
  }
  return kiroModel || undefined;
}

/** Whether this kiro-cli takes `--workspace-trust`: added in Kiro CLI 3.11.0. An older one refuses
 *  the whole command for it, and every screening failed (Peter's work Mac, kiro-cli 2.21.4,
 *  2026-12-21; the mini's 3.8.1 too). `version` is what `kiro-cli --version` printed. */
export function kiroTakesWorkspaceTrust(version: string) {
  const match = String(version || "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 3 || (major === 3 && minor >= 11);
}

let kiroVersion: string | undefined;
function cachedKiroVersion() {
  if (kiroVersion !== undefined) return kiroVersion;
  try {
    kiroVersion = execFileSync("kiro-cli", ["--version"], { encoding: "utf8", timeout: 15_000, cwd: os.tmpdir(), stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    kiroVersion = "";
  }
  return kiroVersion;
}

/**
 * How the project's harness answers one prompt with a cheap model and no tools, or nothing when
 * it cannot here. Claude Code's Haiku; Kiro's cheapest Haiku. Codex, Copilot and the others have
 * no screening yet: their notes wake as before.
 */
export function screenCommand(agent: string, prompt: string, model: string | undefined = undefined, kiro = cachedKiroModel, kiroCLIVersion = cachedKiroVersion) {
  if (agent === "claude") {
    return { command: "claude", args: ["-p", "--model", model || "haiku", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--output-format", "json", prompt] };
  }
  if (agent.startsWith("kiro")) {
    const chosen = model || kiro();
    if (!chosen) return undefined;
    // No tools either way (an empty --trust-tools); a kiro-cli that knows workspace trust is told
    // the folder is untrusted too.
    const trust = kiroTakesWorkspaceTrust(kiroCLIVersion()) ? ["--workspace-trust", "untrusted"] : [];
    return { command: "kiro-cli", args: ["chat", "--no-interactive", "--trust-tools=", ...trust, "--model", chosen, "--wrap", "never", prompt] };
  }
  return undefined;
}

const STILL_ASKS = "The coordinator still asks the user in the project chat";

export function screenPrompt(digest: string | undefined, notes: string[]) {
  return [
    "You screen notes for the coordinator of a project. The coordinator is a costly agent that leads several threads (worker agents), each with a task of its own, and talks with the user. Waking it costs a turn with its whole context, so wake it only when a note calls for it to act now:",
    "- the note changes the project's plan, or what another thread should do;",
    "- a thread repeats or works against another thread's work, or asks what another thread or the coordinator already has;",
    "- a thread finds a bug, gap or wrong assumption in another thread's work, works around it, copies or replaces it with its own, or changes something another thread's work uses;",
    "- the user, writing in a thread, asks for something only the coordinator can do (start, stop or join threads, decide between them);",
    // Only beside a note that says so: standing there always, it woke for notes it is not about.
    ...(notes.some((note) => note.includes(STILL_ASKS)) ? ["- the user's words in a thread answer what the coordinator still asks them in the project chat (the note says what it asks): it must take its question away;"] : []),
    "- something is stuck or failed and no one else will see it.",
    "Otherwise HOLD: the coordinator reads the notes the next time it runs. A thread reporting progress or its result to the user, or the user talking with a thread about that thread's own task, is HOLD.",
    "So is a thread that begins its own task or says what it will look into, and a thread that asks the user something about its own task: the user sees and answers it there. Threads of one project often work near each other: that a note's subject touches another thread's is no reason to WAKE. The note itself must show the same work done twice, or work that another thread's work is broken by.",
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
export function parseVerdict(text: string) {
  const match = String(text || "").match(/\b(WAKE|HOLD)\b\s*[:\-–]?\s*([^\n]*)/);
  if (!match) return undefined;
  return { verdict: match[1] === "WAKE" ? "wake" : "hold", why: oneLine(match[2] || "", 160) };
}

/** What a screening said and used: Claude's JSON result (its text, tokens and cost), or Kiro's text
 *  with the credits line it ends on. Numbers only in `usage` (turn-usage.ts TurnUsage). */
export function screeningAnswer(agent: string, stdout: string): { text: string; failed?: string; usage: unknown } {
  const text = String(stdout || "").replace(/\x1b\[[0-9;]*m/g, "");
  if (agent === "claude") {
    let json;
    try { json = JSON.parse(text.trim()); } catch { json = undefined; }
    if (json && typeof json === "object") {
      const usage = json.usage ?? {};
      const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
      const model = Object.keys(json.modelUsage ?? {})[0];
      return {
        text: typeof json.result === "string" && json.is_error !== true ? json.result : "",
        // Claude says an error of its own (a limit, a login, a model it lacks) here, not on stderr.
        ...(json.is_error === true && typeof json.result === "string" ? { failed: json.result } : {}),
        usage: {
          agent: "claude", ...(model ? { model } : {}),
          tokens: { input: number(usage.input_tokens), cachedRead: number(usage.cache_read_input_tokens), cacheWrite: number(usage.cache_creation_input_tokens), output: number(usage.output_tokens), reasoning: number(usage.output_tokens_details?.thinking_tokens) },
          ...(number(json.total_cost_usd) > 0 ? { cost: { amount: Math.round(json.total_cost_usd * 1e6) / 1e6, currency: "USD" } } : {}),
          source: "claude-json", read: true,
        },
      };
    }
    return { text, usage: { agent: "claude", read: false, why: "its answer was not JSON" } };
  }
  const credits = text.match(/Credits:\s*([\d.]+)/i);
  return { text, usage: credits ? { agent: "kiro", credits: Number(credits[1]), source: "kiro-output", read: true } : { agent: agent || "unknown", read: false, why: "its answer said no credits" } };
}

/** What a screening said ("wake", "hold", or nothing it could be read as), why, and what it used. */
export interface Screening { verdict?: string; why?: string; usage?: unknown }

/** What a test puts in place of the model, the log and the digest. */
interface ScreeningParts {
  run?: (agent: string, prompt: string, options: { model?: string }) => Promise<Screening | undefined> | Screening | undefined;
  log?: (line: string) => void;
  digest?: (program: string) => string | undefined;
}

/** Runs the screening; answers its verdict, or nothing when it could not (the notes then wake),
 *  and what it used. */
export function runScreening(agent: string, prompt: string, { model = undefined, timeout = SCREEN_TIMEOUT_MS, command = screenCommand }: { model?: string; timeout?: number; command?: typeof screenCommand } = {}): Promise<Screening> {
  const how = command(agent, prompt, model);
  if (!how) return Promise.resolve({ verdict: undefined, why: `${agent || "its agent"} cannot screen notes` });
  return new Promise((resolve) => {
    const child = execFile(how.command, how.args, { cwd: os.tmpdir(), timeout, encoding: "utf8", maxBuffer: 1024 * 1024, env: { ...process.env, NO_COLOR: "1" } }, (error, stdout, stderr) => {
      const answer = screeningAnswer(agent, stdout);
      const parsed = parseVerdict(answer.text);
      if (parsed) resolve({ ...parsed, usage: answer.usage });
      else resolve({ verdict: undefined, why: error ? screeningFailure(how.command, error, stderr, answer.failed) : "its answer said neither WAKE nor HOLD", usage: answer.usage });
    });
    // Nothing comes on its stdin: left open, Claude waits 3 s for it and then warns of it.
    child.stdin?.on("error", () => { /* it ended first */ });
    child.stdin?.end();
  });
}

/** Why a screening's command failed, in its own words: the error its answer holds (`answered`), else
 *  the last line it wrote on stderr, its exit code, or its timeout. Claude puts its reason in the
 *  answer: five screenings failed on 2026-12-23, and the log named only a warning about stdin. The
 *  error's message starts with the whole command line, prompt and all, and a log line cut from it
 *  never said why (Peter's work Mac, 2026-12-21: Kiro failed every screening, and the log showed
 *  only its arguments). */
export function screeningFailure(command: string, error: Error & { killed?: boolean; code?: string | number | null }, stderr: string, answered = "") {
  const said = oneLine(answered, 160) || String(stderr || "").replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((line) => line.trim()).filter(Boolean).at(-1);
  const how = error?.killed ? "timed out" : typeof error?.code === "number" ? `exited ${error.code}` : typeof error?.code === "string" ? error.code : "failed";
  return oneLine(`${command} ${how}${said ? `: ${said}` : ""}`, 200);
}

/** One screening's line in <program>/screenings.jsonl, for `agents project usage`. */
export function noteScreening(program: string, line: Record<string, unknown>) {
  try {
    fs.appendFileSync(path.join(program, SCREENINGS_FILE), `${JSON.stringify({ at: new Date().toISOString(), kind: "screen", ...line })}\n`);
  } catch { /* a report only */ }
}

export const SCREENINGS_FILE = "screenings.jsonl";

// Notes being screened now, by queue and file: a screening runs beside the supervisor's loop, once
// per note.
const screening = new Set();

/**
 * A coordinator's notes that waited their time (promoteDueRiders' `screen`) are screened beside
 * the supervisor's loop: those that need it now go in, the rest wait for its next line. Off for the
 * project, or with no screening here, they go in now as before. Every verdict is logged.
 */
export function screenNotes(program: string, uuid: string, names: string[], { run = runScreening, log = (_line) => {}, digest = threadsDigest }: ScreeningParts = {}): Promise<Screening | undefined> {
  const fresh = names.filter((name) => !screening.has(`${uuid}/${name}`));
  if (fresh.length === 0) return Promise.resolve(undefined);
  const { mode, agent, model } = noteSettings(program);
  if (mode !== "screen") {
    settleScreened(program, uuid, fresh, mode === "hold" ? "hold" : undefined);
    return Promise.resolve(undefined);
  }
  for (const name of fresh) screening.add(`${uuid}/${name}`);
  const dir = path.join(program, ".queue", uuid);
  const notes = fresh.map((name) => readQueued(path.join(dir, name)))
    .flatMap((note) => note?.summary ? [`${note.summary}${note.stillAsks ? ` (${STILL_ASKS}: "${note.stillAsks}")` : ""}`] : []);
  let threads;
  try { threads = digest(program); } catch { threads = undefined; }
  const began = Date.now();
  return Promise.resolve().then(() => run(agent, screenPrompt(threads, notes), { model })).then((result) => {
    const settled = settleScreened(program, uuid, fresh, result?.verdict);
    noteScreening(program, { notes: fresh.length, verdict: result?.verdict ?? "none", ms: Date.now() - began, usage: result?.usage ?? { agent, ...(model ? { model } : {}), read: false, why: "no usage came with its answer" } });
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
