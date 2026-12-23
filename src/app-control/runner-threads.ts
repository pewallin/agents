// Threads that run on another computer of the user's (docs/runner.md, experimental). A project is
// kept on one computer; a runner on another one dials in to that computer's hub (src/hub) and runs
// the agents of the threads started for it (`agents spawn --on <runner>`), for as long as they live.
//
// This file is what the commands on the project's own computer know of it, and all of it is files in
// the project's folder, so nothing here needs the hub:
//
//   tasks/<task>/runner.json   that the thread runs elsewhere: written once, as it is started
//   .run/runners.json          the runners the project has and whether each is connected (the hub's)
//   .run/asks/<id>.json        something a command needs done where the agent runs; its answer comes
//                              beside it (the hub passes both on)
//
// A project with no runner has none of these, and no command does anything else than it did.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fail } from "./output.js";
import { readJSON, writeFileAtomic } from "./program.js";

/** That a thread runs on a runner, and what it takes to start it there. */
export interface RunnerPin { runner: string; name: string; /** Its brief as the coordinator wrote it. */ prompt: string; language?: string }

export interface RunnerState { id: string; name: string; connected: boolean; /** Since when it is, or is not. */ since?: string }

/** How old the hub's word on its runners may be: a hub that stopped says nothing any more. */
export const RUNNERS_FRESH_MS = 20_000;
/** How long a command waits for a runner to do something. */
const ASK_MS = 60_000;

const pinFile = (program: string, task: string) => path.join(program, "tasks", task, "runner.json");
const runnersFile = (program: string) => path.join(program, ".run", "runners.json");
export const asksFolder = (program: string) => path.join(program, ".run", "asks");

/** The runner a thread runs on; undefined for one that runs here, and for the coordinator. */
export function runnerOf(program: string, task: string | undefined): RunnerPin | undefined {
  if (!task) return undefined;
  const pin = readJSON<RunnerPin | undefined>(pinFile(program, task), undefined);
  return pin && typeof pin.runner === "string" && typeof pin.name === "string" ? pin : undefined;
}

export function pinToRunner(program: string, task: string, pin: RunnerPin): void {
  fs.mkdirSync(path.dirname(pinFile(program, task)), { recursive: true });
  writeFileAtomic(pinFile(program, task), `${JSON.stringify(pin, null, 2)}\n`);
}

/** Whether the project ever had one: without, none of its threads runs elsewhere. */
export const hasRunners = (program: string): boolean => fs.existsSync(runnersFile(program));

/** The project's runners, as its hub last said. */
export function runnersOf(program: string, now = Date.now()): RunnerState[] {
  const said = readJSON<{ at?: number; runners?: RunnerState[] }>(runnersFile(program), {});
  const fresh = now - (said.at ?? 0) < RUNNERS_FRESH_MS;
  return (Array.isArray(said.runners) ? said.runners : []).map((runner) => (fresh || !runner.connected ? runner : { ...runner, connected: false, since: new Date(said.at ?? now).toISOString() }));
}

export function writeRunners(program: string, runners: RunnerState[], now = Date.now()): void {
  if (!runners.length && !fs.existsSync(runnersFile(program))) return;
  fs.mkdirSync(path.join(program, ".run"), { recursive: true });
  writeFileAtomic(runnersFile(program), `${JSON.stringify({ at: now, runners })}\n`);
}

/** What a project's coordinator is told of the computers its threads can run on; nothing without one. */
export function runnersLine(program: string): string | undefined {
  const names = runnersOf(program).map((runner) => runner.name);
  return names.length ? `Threads can also run on ${names.join(" and ")}, ${names.length > 1 ? "other computers" : "another computer"} of the user's, in the checkout there: \`agents spawn "<brief>" --title "<title>" --on "${names[0]}"\`. Do that when the user asks for it, or when only that computer can do the work; it has none of the files here that are not committed. Everything else about such a thread is as for any other.` : undefined;
}

/** How a thread's runner stands now, for its page: undefined when the thread runs here. */
export function runnerState(program: string, task: string): RunnerState | undefined {
  const pin = runnerOf(program, task);
  if (!pin) return undefined;
  return runnersOf(program).find((runner) => runner.id === pin.runner) ?? { id: pin.runner, name: pin.name, connected: false };
}

/** The runner a coordinator names for a new thread; fails with those there are. */
export function chosenRunner(program: string, name: string): RunnerState {
  const all = runnersOf(program);
  const found = all.find((runner) => runner.name.toLowerCase() === name.toLowerCase() || runner.id === name);
  if (!found) fail(2, "unknownRunner", all.length ? `No runner is called ${name}. This project has: ${all.map((runner) => `${runner.name}${runner.connected ? "" : " (not connected)"}`).join(", ")}.` : "This project has no runner: its threads run on this computer. Leave out --on.");
  return found;
}

/** Has a thread's runner do something for the user (stop its turn, compact its session): what the
 *  command does here for a thread of this computer. Fails at once when the runner is not connected:
 *  none of these is worth doing hours later. */
export async function askRunner(program: string, task: string, pin: RunnerPin, request: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!runnerState(program, task)?.connected) fail(2, "runnerAway", `This thread runs on ${pin.name}, which is not connected now.`);
  const id = crypto.randomBytes(8).toString("hex");
  const folder = asksFolder(program);
  const asked = path.join(folder, `${id}.json`);
  const answered = path.join(folder, `${id}.answer`);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileAtomic(asked, `${JSON.stringify({ id, runner: pin.runner, record: task, request, until: Date.now() + ASK_MS })}\n`);
  let answer: { ok?: boolean; result?: Record<string, unknown>; error?: { code?: string; message?: string } } | undefined;
  for (const until = Date.now() + ASK_MS; !answer && Date.now() < until;) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    answer = readJSON<typeof answer>(answered, undefined);
  }
  fs.rmSync(asked, { force: true });
  fs.rmSync(answered, { force: true });
  if (!answer) fail(2, "runnerAway", `${pin.name} did not answer.`);
  if (!answer.ok) fail(2, answer.error?.code ?? "failed", answer.error?.message ?? `${pin.name} could not do it.`);
  return answer.result ?? {};
}

/** Whether an option of a permission card says no. */
export function refusesCard(card: { options?: string[]; kinds?: string[] }, option: string): boolean {
  return Boolean(card.kinds?.[card.options?.indexOf(option) ?? -1]?.startsWith("reject"));
}

/** Refuses what a project's own computer cannot do for a thread that runs elsewhere. */
export function refuseElsewhere(program: string, task: string | undefined, what: string): void {
  const pin = runnerOf(program, task);
  if (pin) fail(2, "runsElsewhere", `This thread runs on ${pin.name}: ${what}`);
}
