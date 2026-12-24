// Screening of a coordinator's notes by a cheap model (Peter, 2026-12-20). Names are made up.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RIDER_SUFFIX, enqueueThreadNote, queueNames, readQueued } from "./messages.js";
import { kiroScreenModel, kiroTakesWorkspaceTrust, noteWakes, parseVerdict, runScreening, screenCommand, screeningAnswer, screeningFailure, screenNotes, screenPrompt, SCREENINGS_FILE } from "./note-screening.js";

const COORDINATOR = "33333333-3333-4333-8333-333333333333";

function newProgram(meta: Record<string, unknown> = { agent: "kiro-cli" }) {
  const program = fs.mkdtempSync(path.join(os.tmpdir(), "note-screening-"));
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify(meta));
  return program;
}

describe("screening a coordinator's notes", () => {
  it("reads WAKE or HOLD, whichever the answer says first, with its reason", () => {
    expect(parseVerdict("HOLD: a thread reports progress on its own task")).toEqual({ verdict: "hold", why: "a thread reports progress on its own task" });
    expect(parseVerdict("> WAKE – two threads build the same endpoint\n")).toEqual({ verdict: "wake", why: "two threads build the same endpoint" });
    expect(parseVerdict("I think it should HOLD")).toEqual({ verdict: "hold", why: "" });
    expect(parseVerdict("Wakeful thoughts")).toBeUndefined();
    expect(parseVerdict("")).toBeUndefined();
  });

  it("asks each harness's cheap model with no tools, and none it cannot run", () => {
    const claude = screenCommand("claude", "prompt");
    expect(claude?.command).toBe("claude");
    expect(claude?.args).toEqual(expect.arrayContaining(["-p", "--model", "haiku", "--tools", "", "prompt"]));
    const kiro = screenCommand("kiro", "prompt", undefined, () => "claude-haiku-4.5");
    expect(kiro?.command).toBe("kiro-cli");
    expect(kiro?.args).toEqual(expect.arrayContaining(["--no-interactive", "--trust-tools=", "--model", "claude-haiku-4.5", "prompt"]));
    // A Kiro account with no Haiku, Codex and Copilot: no screening.
    expect(screenCommand("kiro", "prompt", undefined, () => undefined)).toBeUndefined();
    // A model the project chose goes before the cheapest.
    expect(screenCommand("claude", "prompt", "sonnet")?.args).toEqual(expect.arrayContaining(["--model", "sonnet"]));
    expect(screenCommand("kiro", "prompt", "claude-sonnet-4.5", () => "claude-haiku-4.5")?.args).toEqual(expect.arrayContaining(["--model", "claude-sonnet-4.5"]));
    expect(screenCommand("codex", "prompt")).toBeUndefined();
    expect(screenCommand("copilot", "prompt")).toBeUndefined();
  });

  it("tells Kiro the folder is untrusted only where its kiro-cli takes that, from 3.11.0", () => {
    // kiro-cli 2.21.4 refused the whole command for it, and every screening failed (2026-12-21).
    const old = screenCommand("kiro", "prompt", undefined, () => "claude-haiku-5.5", () => "kiro-cli 2.21.4");
    expect(old?.args).not.toContain("--workspace-trust");
    expect(old?.args).toEqual(expect.arrayContaining(["--no-interactive", "--trust-tools=", "--model", "claude-haiku-5.5"]));
    expect(screenCommand("kiro", "prompt", undefined, () => "claude-haiku-5.5", () => "kiro-cli 3.8.1")?.args).not.toContain("--workspace-trust");
    expect(screenCommand("kiro", "prompt", undefined, () => "claude-haiku-5.5", () => "kiro-cli 3.11.0")?.args).toEqual(expect.arrayContaining(["--workspace-trust", "untrusted"]));
    expect(kiroTakesWorkspaceTrust("kiro-cli 4.0.2")).toBe(true);
    expect(kiroTakesWorkspaceTrust("")).toBe(false);
  });

  it("reads what a screening said and used: Claude's JSON result, Kiro's credits line", () => {
    const json = JSON.stringify({ type: "result", result: "HOLD: progress", total_cost_usd: 0.00065409, usage: { input_tokens: 2, cache_read_input_tokens: 649, cache_creation_input_tokens: 3217, output_tokens: 8, output_tokens_details: { thinking_tokens: 0 } }, modelUsage: { "claude-haiku-x": { costUSD: 0.00065409 } } });
    expect(screeningAnswer("claude", json)).toEqual({
      text: "HOLD: progress",
      usage: { agent: "claude", model: "claude-haiku-x", tokens: { input: 2, cachedRead: 649, cacheWrite: 3217, output: 8, reasoning: 0 }, cost: { amount: 0.000654, currency: "USD" }, source: "claude-json", read: true },
    });
    expect(screeningAnswer("claude", "HOLD: plain").usage).toMatchObject({ read: false });
    expect(screeningAnswer("kiro", "WAKE: two threads\n\n ▸ Credits: 0.03 • Time: 2s")).toEqual({ text: "WAKE: two threads\n\n ▸ Credits: 0.03 • Time: 2s", usage: { agent: "kiro", credits: 0.03, source: "kiro-output", read: true } });
  });

  it("picks Kiro's cheapest Haiku", () => {
    expect(kiroScreenModel({ models: [
      { model_id: "auto", rate_multiplier: 1 },
      { model_id: "claude-haiku-4.5", rate_multiplier: 0.4 },
      { model_id: "claude-haiku-5.5", rate_multiplier: 0.3 },
      { model_id: "qwen3-coder-next", rate_multiplier: 0.05 },
    ] })).toBe("claude-haiku-5.5");
    expect(kiroScreenModel({ models: [{ model_id: "auto" }] })).toBeUndefined();
    expect(kiroScreenModel(undefined)).toBeUndefined();
  });

  it("gives the model the threads and the notes", () => {
    const prompt = screenPrompt("- lamp-fix: working", ["Thread lamp-fix posted: \"Klart\""]);
    expect(prompt).toContain("- lamp-fix: working");
    expect(prompt).toContain("- Thread lamp-fix posted: \"Klart\"");
    expect(prompt).toMatch(/WAKE or HOLD/);
    // Threads that are done are not listed, but a note about their work still counts (a live trial,
    // 2026-12-20: with none open, a thread replacing a done thread's function was held).
    expect(screenPrompt(undefined, [])).toContain("(none open now; earlier threads are done)");
    expect(prompt).toMatch(/their work stays in the project/);
    expect(prompt).toMatch(/bug, gap or wrong assumption in another thread's work/);
    // A thread that starts, or asks the user something of its own, is no reason to wake (2026-12-24).
    expect(prompt).toMatch(/a thread that begins its own task/);
    expect(prompt).toMatch(/asks the user something about its own task/);
  });

  it("is the project's way unless it holds every note or lets every note in", () => {
    expect(noteWakes(newProgram())).toBe("screen");
    expect(noteWakes(newProgram({ noteWakes: "hold" }))).toBe("hold");
    expect(noteWakes(newProgram({ noteWakes: "always" }))).toBe("always");
    expect(noteWakes(newProgram({ noteWakes: "sometimes" }))).toBe("screen");
  });

  it("lets in what it wakes for, keeps what it holds, lets in what it could not screen, and logs each", async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const digest = () => "- lamp-fix: working";
    const note = (program: string, text: string) => {
      enqueueThreadNote(program, COORDINATOR, "lamp-fix", "post", text);
      return queueNames(program, COORDINATOR, RIDER_SUFFIX);
    };

    const held = newProgram();
    const asked: string[] = [];
    await screenNotes(held, COORDINATOR, note(held, "Klart"), { log, digest, run: async (agent: string, prompt: string) => { asked.push(agent, prompt); return { verdict: "hold", why: "progress" }; } });
    expect(asked[0]).toBe("kiro");
    expect(asked[1]).toContain("Thread lamp-fix posted: \"Klart\"");
    expect(queueNames(held, COORDINATOR, ".txt")).toEqual([]);
    expect(queueNames(held, COORDINATOR, RIDER_SUFFIX)).toHaveLength(1);
    expect(lines.at(-1)).toBe("screened 1 note(s) for the coordinator with kiro: hold: progress");
    // Each screening leaves a line of what it used, numbers only.
    const screenings = fs.readFileSync(path.join(held, SCREENINGS_FILE), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(screenings).toEqual([expect.objectContaining({ kind: "screen", notes: 1, verdict: "hold", usage: { agent: "kiro", read: false, why: "no usage came with its answer" } })]);

    const woke = newProgram();
    await screenNotes(woke, COORDINATOR, note(woke, "Jag bygger samma sak som menu-copy"), { log, digest, run: async () => ({ verdict: "wake", why: "duplicate work" }) });
    expect(queueNames(woke, COORDINATOR, ".txt")).toHaveLength(1);
    expect(lines.at(-1)).toContain("wake: duplicate work");

    const failed = newProgram();
    await screenNotes(failed, COORDINATOR, note(failed, "Klart"), { log, digest, run: async () => ({ verdict: undefined, why: "codex cannot screen notes" }) });
    expect(queueNames(failed, COORDINATOR, ".txt")).toHaveLength(1);
    expect(lines.at(-1)).toContain("not screened, so they go in (codex cannot screen notes)");

    const threw = newProgram();
    await screenNotes(threw, COORDINATOR, note(threw, "Klart"), { log, digest, run: async () => { throw new Error("boom"); } });
    expect(queueNames(threw, COORDINATOR, ".txt")).toHaveLength(1);
    expect(lines.at(-1)).toContain("failed, so they go in: boom");

    // The old way: in at once, nothing asked.
    let ran = false;
    const never = async () => { ran = true; return { verdict: "wake", why: "" }; };
    const always = newProgram({ agent: "claude", noteWakes: "always" });
    await screenNotes(always, COORDINATOR, note(always, "Klart"), { log, digest, run: never });
    const line = readQueued(path.join(always, ".queue", COORDINATOR, queueNames(always, COORDINATOR, ".txt")[0]));
    expect(line).toMatchObject({ screened: "unscreened" });
    // Hold every note: none in, nothing asked; it waits for the coordinator's next line.
    const holds = newProgram({ agent: "claude", noteWakes: "hold" });
    await screenNotes(holds, COORDINATOR, note(holds, "Jag bygger samma sak som menu-copy"), { log, digest, run: never });
    expect(queueNames(holds, COORDINATOR, ".txt")).toEqual([]);
    expect(readQueued(path.join(holds, ".queue", COORDINATOR, queueNames(holds, COORDINATOR, RIDER_SUFFIX)[0]))).toMatchObject({ screened: "hold" });
    expect(ran).toBe(false);

    // The project's own screener and model.
    const chosen = newProgram({ agent: "kiro-cli", noteScreener: { agent: "claude", model: "sonnet" } });
    const used: unknown[] = [];
    await screenNotes(chosen, COORDINATOR, note(chosen, "Klart"), { log, digest, run: async (agent: string, _prompt: string, options: unknown) => { used.push(agent, options); return { verdict: "hold", why: "" }; } });
    expect(used).toEqual(["claude", { model: "sonnet" }]);
    expect(lines.at(-1)).toBe("screened 1 note(s) for the coordinator with claude (sonnet): hold");
  });
});

describe("a screening that fails", () => {
  it("says why in the command's own words, not its arguments", async () => {
    // Kiro failed every screening on Peter's work Mac, and the log showed only its prompt (2026-12-21).
    const result = await runScreening("kiro", "the prompt", {
      command: () => ({ command: "sh", args: ["-c", "echo 'a long prompt the model never saw' >&2; echo 'error: unknown model claude-haiku-5.5' >&2; exit 3"] }),
    });
    expect(result.verdict).toBeUndefined();
    expect(result.why).toBe("sh exited 3: error: unknown model claude-haiku-5.5");
    expect(screeningFailure("kiro-cli", { killed: true }, "")).toBe("kiro-cli timed out");
  });

  it("says the error Claude's answer holds, not its warnings", async () => {
    const answer = JSON.stringify({ is_error: true, result: "You've hit your limit. HOLD on.", usage: {} });
    const result = await runScreening("claude", "the prompt", {
      command: () => ({ command: "sh", args: ["-c", `echo 'Warning: no stdin data received in 3s' >&2; printf '%s' "$0"; exit 1`, answer] }),
    });
    expect(result.verdict).toBeUndefined();
    expect(result.why).toBe("sh exited 1: You've hit your limit. HOLD on.");
  });

  it("gives the command an ended stdin, so it does not wait for one", async () => {
    const result = await runScreening("kiro", "the prompt", { timeout: 5000, command: () => ({ command: "sh", args: ["-c", "cat; echo 'HOLD: progress'"] }) });
    expect(result).toMatchObject({ verdict: "hold", why: "progress" });
  });
});
