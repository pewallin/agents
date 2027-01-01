import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { estimateUSD, modelPrice } from "./model-prices.js";
import { formatUsageDays, formatUsageReport, parseSince, readProjectUsage, usageReport } from "./project-usage.js";
import { forgetSessionFiles } from "./turn-usage.js";

const NOW = Date.UTC(2026, 11, 21, 12);
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const lines = (values: unknown[]) => `${values.map((value) => JSON.stringify(value)).join("\n")}\n`;
const tokens = (input: number, cachedRead: number, output: number) => ({ input, cachedRead, cacheWrite: 0, output, reasoning: 0 });

describe("what a project spent, from its records", () => {
  let dir: string;
  let program: string;
  let claudeHome: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "project-usage-"));
    program = join(dir, "shop");
    claudeHome = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
    forgetSessionFiles();
    mkdirSync(join(program, "tasks", "price"), { recursive: true });
    writeFileSync(join(program, "program.json"), JSON.stringify({ name: "Shop" }));
    // The coordinator (Codex): a turn you began, two notes, one a screener woke it for.
    writeFileSync(join(program, "runs.jsonl"), lines([{ id: "c1", agent: "codex", session: "s-c", start: "fresh", startedAt: at(300) }]));
    writeFileSync(join(program, "conversation.jsonl"), lines([
      { id: "t1", at: at(120), kind: "turn", run: "c1", phase: "start", cause: "user" },
      { id: "t2", at: at(119), kind: "turn", run: "c1", phase: "end", outcome: "ok", usage: { agent: "codex", model: "gpt-6.3-astra", tokens: tokens(30000, 200000, 2000), limit: { window: "5h", usedPct: 30 }, source: "codex-rollout", read: true } },
      { id: "t3", at: at(60), kind: "turn", run: "c1", phase: "start", cause: "note" },
      { id: "t4", at: at(59), kind: "turn", run: "c1", phase: "end", outcome: "quiet", usage: { agent: "codex", model: "gpt-6.3-astra", tokens: tokens(31000, 240000, 200), limit: { window: "5h", usedPct: 34 }, source: "codex-rollout", read: true } },
      { id: "t5", at: at(30), kind: "turn", run: "c1", phase: "start", cause: "note-woke" },
      { id: "p1", at: at(29.5), kind: "post", run: "c1", text: "secret words" },
      { id: "t6", at: at(29), kind: "turn", run: "c1", phase: "end", outcome: "ok", usage: { agent: "codex", read: false, why: "no token_count in the turn's time" } },
      // Eight days ago: outside a week.
      { id: "t7", at: at(8 * 1440), kind: "turn", run: "c1", phase: "start", cause: "user" },
      { id: "t8", at: at(8 * 1440 - 1), kind: "turn", run: "c1", phase: "end", outcome: "ok" },
    ]));
    // A thread (Claude) whose turn is from before the lines: read from its transcript now.
    writeFileSync(join(program, "tasks", "price", "task.json"), JSON.stringify({ title: "Show prices" }));
    writeFileSync(join(program, "tasks", "price", "runs.jsonl"), lines([{ id: "w1", agent: "claude", session: "sess-w", start: "fresh", startedAt: at(200) }]));
    writeFileSync(join(program, "tasks", "price", "conversation.jsonl"), lines([
      { id: "m1", at: at(119.5), kind: "message", from: "coordinator", text: "secret brief" },
      { id: "u1", at: at(100), kind: "turn", run: "w1", phase: "start" },
      { id: "u2", at: at(90), kind: "turn", run: "w1", phase: "end", outcome: "ok" },
    ]));
    mkdirSync(join(dir, "claude", "projects", "-work"), { recursive: true });
    writeFileSync(join(dir, "claude", "projects", "-work", "sess-w.jsonl"), lines([
      { type: "assistant", timestamp: at(95), message: { id: "a1", model: "claude-sonnet-5-5", usage: { input_tokens: 100, cache_read_input_tokens: 50000, cache_creation_input_tokens: 1000, output_tokens: 900 } } },
    ]));
    writeFileSync(join(program, "screenings.jsonl"), lines([
      { at: at(61), kind: "screen", notes: 1, verdict: "hold", ms: 5000, usage: { agent: "claude", model: "claude-haiku-5-5", tokens: tokens(1400, 0, 30), cost: { amount: 0.0002, currency: "USD" }, source: "claude-json", read: true } },
      { at: at(31), kind: "screen", notes: 1, verdict: "wake", ms: 5000, usage: { agent: "claude", model: "claude-haiku-5-5", tokens: tokens(1500, 0, 30), cost: { amount: 0.0002, currency: "USD" }, source: "claude-json", read: true } },
    ]));
  });
  afterEach(() => {
    if (claudeHome === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = claudeHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it("pairs each start with its end, says what each did, and reads an old turn from the agent's files", () => {
    const usage = readProjectUsage(program, { since: NOW - 7 * 86_400_000, until: NOW });
    expect(usage.name).toBe("Shop");
    expect(usage.turns.map((turn) => [turn.record, turn.cause, turn.outcome])).toEqual([
      ["coordinator", "user", "ok"], ["price", "unknown", "ok"], ["coordinator", "note", "quiet"], ["coordinator", "note-woke", "ok"],
    ]);
    const [first, thread, , woke] = usage.turns;
    expect(first.did.sent).toBe(1);
    expect(woke.did.posted).toBe(1);
    expect(thread).toMatchObject({ agent: "claude", model: "claude-sonnet-5-5", filled: true, title: "Show prices", estimated: true, usage: { tokens: { input: 100, cachedRead: 50000, cacheWrite: 1000, output: 900 } } });
    expect(woke.usage).toMatchObject({ read: false });
    expect(JSON.stringify(usage)).not.toContain("secret");
  });

  it("counts how the agents asked, and how they were answered, without a word of it", () => {
    const questions = [{ text: "Ship?", choices: [{ label: "Now" }, { label: "Later" }] }];
    writeFileSync(join(program, "tasks", "price", "conversation.jsonl"), lines([
      { id: "k0", at: at(8 * 1440), kind: "card", card: "q0", ask: "question", text: "Too old?" },
      { id: "k1", at: at(100), kind: "card", card: "q1", ask: "question", text: "Ship?", questions }, { id: "a1", at: at(98), kind: "answer", card: "q1", text: "Now", pressed: true },
      { id: "k2", at: at(90), kind: "card", card: "q2", ask: "question", text: "Ship?", questions }, { id: "a2", at: at(80), kind: "answer", card: "q2", text: "b" },
      { id: "k3", at: at(70), kind: "card", card: "q3", ask: "question", text: "Which?" }, { id: "a3", at: at(66), kind: "answer", card: "q3", text: "The blue one" },
      { id: "k4", at: at(60), kind: "card", card: "q4", ask: "question", text: "Which?" }, { id: "a4", at: at(59), kind: "answer", card: "q4", choice: "closed", closed: "Withdrawn: no" },
      { id: "k5", at: at(50), kind: "card", card: "p5", ask: "permission", text: "May it?" }, { id: "x1", at: at(40), kind: "post", text: "It is built. Shall I ship it?" }, { id: "x2", at: at(39), kind: "post", text: "It is built." },
    ]));
    const report = usageReport(readProjectUsage(program, { since: NOW - 86_400_000, until: NOW }));
    expect(report.questions).toEqual({ asked: 4, withChoices: 2, inWords: 1, pressed: 1, named: 1, written: 1, closed: 1, medianMs: 240_000 });
    expect(formatUsageReport(report)).toContain("4 asked as a question, 2 of them with answers to press; 1 posts asked in words");
  });

  it("sums per record, the coordinator's turns by cause, the screener and each day", () => {
    const report = usageReport(readProjectUsage(program, { since: NOW - 7 * 86_400_000, until: NOW }));
    const coordinator = report.records[0];
    expect(coordinator).toMatchObject({ record: "coordinator", turns: 3, notRead: 1, quiet: 1, estimated: true, limit: { window: "5h", usedPct: 34 } });
    expect(coordinator.tokens).toEqual({ input: 61000, cachedRead: 440000, cacheWrite: 0, output: 2200, reasoning: 0 });
    expect(coordinator.usd).toBeCloseTo((61000 * 8 + 440000 * 0.4 + 2200 * 40) / 1e6, 6);
    expect(report.coordinatorByCause.map((row) => [row.cause, row.turns])).toEqual([["user", 1], ["note", 1], ["note-woke", 1]]);
    expect(report.screener).toMatchObject({ turns: 2, woke: 1, held: 1, estimated: false });
    expect(report.screener!.usd).toBeCloseTo(0.0004, 6);
    expect(report.days.map((day) => day.day)).toEqual(["2026-12-21"]);
    expect(report.days[0].notRead).toEqual(["codex: no token_count in the turn's time (1)"]);
    const text = formatUsageReport(report);
    expect(text).toContain("Show prices [price]");
    expect(text).toContain("note, screener woke");
    expect(text).toContain("34 % of 5h limit");
    expect(formatUsageDays(report)).toContain("2026-12-21");
    expect(usageReport(readProjectUsage(program, { since: NOW - 3_600_000 * 0.75, until: NOW }), { turns: true }).turns).toHaveLength(1);
  });
});

describe("the range and the prices", () => {
  it("takes 1d, 24h, 30m, 1w or a time", () => {
    expect(parseSince("1d", NOW)).toBe(NOW - 86_400_000);
    expect(parseSince("24h", NOW)).toBe(NOW - 86_400_000);
    expect(parseSince("30m", NOW)).toBe(NOW - 1_800_000);
    expect(parseSince(undefined, NOW)).toBe(NOW - 86_400_000);
    expect(parseSince("2026-12-20T00:00:00Z", NOW)).toBe(Date.UTC(2026, 11, 20));
    expect(() => parseSince("yesterday", NOW)).toThrow(/--since/);
  });

  it("knows a model by the names agents give it, and estimates only where it knows a price", () => {
    expect(modelPrice("claude-sonnet-5-5[1m]")).toEqual(modelPrice("claude-sonnet-5-5"));
    expect(modelPrice("sonnet")).toEqual(modelPrice("claude-sonnet-5-5"));
    expect(modelPrice("claude-sonnet-4.5")).toEqual(modelPrice("claude-sonnet-4-5"));
    expect(modelPrice("us.anthropic.claude-opus-5-5")).toEqual(modelPrice("claude-opus-5-5"));
    expect(modelPrice("gpt-6.3-astra-2026-12-01")).toEqual(modelPrice("gpt-6.3-astra"));
    expect(modelPrice("mystery-model")).toBeUndefined();
    expect(estimateUSD("claude-haiku-5-5", { input: 2, cachedRead: 649, cacheWrite: 3217, output: 8 })).toBeCloseTo(0.000654, 6);
    expect(estimateUSD("mystery-model", { input: 1, cachedRead: 0, cacheWrite: 0, output: 0 })).toBeUndefined();
  });
});
