import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { envelopeLine } from "./agent-envelope.js";
import { claudeTurnUsage, codexTurnUsage, copilotTurnUsage, piTurnUsage, RESUME_SUMMARY, turnCause, turnUsage } from "./turn-usage.js";

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 21, 9, 0, seconds)).toISOString();
const ms = (seconds: number) => Date.parse(at(seconds));

describe("What a turn used, from each agent's own files", () => {
  it("counts Claude's assistant messages in the turn once each", () => {
    const usage = { input_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300, output_tokens: 40 };
    const lines = [
      { type: "assistant", timestamp: at(1), message: { id: "m0", model: "claude-sonnet", usage } },
      { type: "user", timestamp: at(11) },
      { type: "assistant", timestamp: at(12), message: { id: "m1", model: "claude-sonnet", usage } },
      { type: "assistant", timestamp: at(13), message: { id: "m1", model: "claude-sonnet", usage } },
      { type: "assistant", timestamp: at(14), message: { id: "m2", model: "claude-sonnet", usage: { ...usage, output_tokens: 60 } } },
    ];
    expect(claudeTurnUsage(lines, ms(10), ms(20))).toEqual({
      agent: "claude", model: "claude-sonnet", source: "claude-transcript", read: true,
      tokens: { input: 20, cachedRead: 4000, cacheWrite: 600, output: 100, reasoning: 0 },
    });
    expect(claudeTurnUsage(lines, ms(30), ms(40))).toMatchObject({ read: false, why: "no assistant message in the turn's time" });
  });

  it("does not count the last call of the turn before in a turn that began at once", () => {
    const dir = mkdtempSync(join(tmpdir(), "turn-usage-"));
    const file = join(dir, "s.jsonl");
    const said = (time: number, id: string, cached: number) => JSON.stringify({ type: "assistant", timestamp: new Date(time).toISOString(), message: { id, model: "claude-x", usage: { input_tokens: 1, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: 1 } } });
    writeFileSync(file, `${said(ms(19) + 800, "before", 5000)}\n${said(ms(22), "own", 6000)}\n`);
    const read = (after?: number) => turnUsage({ agent: "claude", session: "s", from: ms(20) + 100, to: ms(23), file, ...(after ? { after } : {}) }).tokens?.cachedRead;
    expect(read(ms(20))).toBe(6000);
    // The first turn a host sees keeps its second of slack.
    expect(read()).toBe(11000);
  });

  it("takes the change of Codex's running total, without the cached part in input, and its 5 h limit", () => {
    const count = (seconds: number, input: number, cached: number, output: number, reasoning: number, used: number) => ({
      timestamp: at(seconds), type: "event_msg",
      payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning } }, rate_limits: { primary: { used_percent: used, window_minutes: 300 } } },
    });
    const lines = [
      { timestamp: at(0), type: "turn_context", payload: { model: "gpt-x" } },
      count(5, 1000, 800, 50, 10, 12),
      count(15, 3000, 2500, 120, 30, 13),
      count(18, 5000, 4400, 150, 35, 14),
      count(40, 9000, 8000, 200, 40, 15),
    ];
    expect(codexTurnUsage(lines, ms(10), ms(20))).toEqual({
      agent: "codex", model: "gpt-x", source: "codex-rollout", read: true,
      tokens: { input: 400, cachedRead: 3600, cacheWrite: 0, output: 100, reasoning: 25 },
      limit: { window: "5h", usedPct: 14 },
    });
    expect(codexTurnUsage(lines, ms(20), ms(30))).toMatchObject({ read: false, why: "no token_count in the turn's time" });
  });

  it("sums Copilot 1.x's usage records, its AIU spend, and says when its events carry no tokens", () => {
    const record = (seconds: number, usage: Record<string, unknown>) => ({ type: "session.usage_record", timestamp: at(seconds), data: { usage } });
    const lines = [
      record(11, { model: "gpt-y", inputTokens: 5000, cacheReadTokens: 4000, outputTokens: 70, copilotUsage: { totalNanoAiu: 1_000_000_000 } }),
      record(12, { model: "gpt-y", inputTokens: 6000, cacheReadTokens: 5500, cacheWriteTokens: 100, outputTokens: 30, reasoningTokens: 5, copilotUsage: { totalNanoAiu: 500_000_000 } }),
      { type: "assistant.usage", timestamp: at(12), data: { copilotUsage: { totalNanoAiu: 9 } } },
    ];
    expect(copilotTurnUsage(lines, ms(10), ms(20))).toEqual({
      agent: "copilot", model: "gpt-y", source: "copilot-events", read: true,
      tokens: { input: 1400, cachedRead: 9500, cacheWrite: 100, output: 100, reasoning: 5 },
      spend: { amount: 1.5, unit: "AIU" },
    });
    // An older CLI: only the spend of each call.
    expect(copilotTurnUsage([{ type: "assistant.usage", timestamp: at(11), data: { copilotUsage: { totalNanoAiu: 2_000_000_000 } } }], ms(10), ms(20)))
      .toEqual({ agent: "copilot", spend: { amount: 2, unit: "AIU" }, source: "copilot-events", read: true });
    expect(copilotTurnUsage([{ type: "assistant.message", timestamp: at(11), data: {} }], ms(10), ms(20))).toMatchObject({ read: false });
  });

  it("reads Pi's assistant messages with their cost", () => {
    const lines = [{ type: "message", timestamp: at(12), message: { role: "assistant", model: "pi-model", usage: { input: 10, output: 20, cacheRead: 300, cacheWrite: 4, cost: { total: 0.01 } } } }];
    expect(piTurnUsage(lines, ms(10), ms(20))).toEqual({
      agent: "pi", model: "pi-model", source: "pi-session", read: true,
      tokens: { input: 10, cachedRead: 300, cacheWrite: 4, output: 20, reasoning: 0 }, cost: { amount: 0.01, currency: "USD" },
    });
  });

  it("prefers ACP token_usage, keeps the agent's cost, counts Kiro's credits, and says why when nothing was read", () => {
    const tokens = { input: 1, cachedRead: 2, cacheWrite: 0, output: 3, reasoning: 0 };
    expect(turnUsage({ agent: "claude", session: "s-none", from: 0, to: 1, acpTokens: tokens, acpModel: "m", cost: { amount: 0.02, currency: "USD" } }))
      .toEqual({ agent: "claude", model: "m", tokens, cost: { amount: 0.02, currency: "USD" }, source: "acp-token-usage", read: true });
    expect(turnUsage({ agent: "kiro-cli", session: "s-none", from: 0, to: 1, credits: 1.25 })).toEqual({ agent: "kiro", credits: 1.25, source: "kiro-credits", read: true });
    expect(turnUsage({ agent: "kiro-cli", session: "s-none", from: 0, to: 1 })).toMatchObject({ agent: "kiro", read: false });
    expect(turnUsage({ agent: "opencode", session: "s-none", from: 0, to: 1 })).toEqual({ agent: "opencode", read: false, why: "opencode keeps no usage the CLI can read" });
    expect(turnUsage({ agent: "opencode", session: "s-none", from: 0, to: 1, cost: { amount: 0.5, currency: "USD" } })).toEqual({ agent: "opencode", cost: { amount: 0.5, currency: "USD" }, read: true });
    const dir = mkdtempSync(join(tmpdir(), "turn-usage-"));
    const file = join(dir, "s.jsonl");
    writeFileSync(file, `${JSON.stringify({ type: "assistant", timestamp: at(12), message: { id: "a", usage: { input_tokens: 5, output_tokens: 6 } } })}\nnot json\n`);
    expect(turnUsage({ agent: "claude", session: "s", from: ms(10), to: ms(20), file })).toMatchObject({ read: true, tokens: { input: 5, output: 6 } });
  });
});

describe("Why a turn began", () => {
  const dir = mkdtempSync(join(tmpdir(), "turn-cause-"));
  const line = (attributes: Parameters<typeof envelopeLine>[0], summary: string, notes?: unknown) => {
    const file = join(dir, `${Math.random().toString(16).slice(2)}.md`);
    writeFileSync(file, "body\n");
    if (notes) writeFileSync(`${file}.json`, JSON.stringify(notes));
    return envelopeLine(attributes, summary, file);
  };

  it("tells the user's words, starts, a thread's report and questions apart", () => {
    expect(turnCause("fix the build")).toBe("user");
    expect(turnCause("/compact")).toBe("compact");
    expect(turnCause(line({ kind: "message", from: "user", words: "verbatim" }, "hi"))).toBe("user");
    expect(turnCause(line({ kind: "start", thread: "a" }, "Your start"))).toBe("start");
    expect(turnCause(line({ kind: "note", from: "agents" }, RESUME_SUMMARY))).toBe("resume");
    expect(turnCause(line({ kind: "wake", thread: "a" }, "Worker a is done"))).toBe("done");
    expect(turnCause(line({ kind: "wake", thread: "a" }, "Worker a is blocked"))).toBe("blocked");
    expect(turnCause(line({ kind: "wake", thread: "a" }, "Worker a has gone quiet"))).toBe("stall");
    expect(turnCause(line({ kind: "wake", thread: "a" }, "Worker a's pane closed"))).toBe("failure");
    expect(turnCause(line({ kind: "question", from: "worker:a" }, "Worker a asks you"))).toBe("question");
    expect(turnCause(line({ kind: "message", from: "coordinator" }, "Message from the coordinator"))).toBe("message");
  });

  it("says a compaction by who asked for it", () => {
    expect(turnCause("/compact", { compacting: { by: "rest" } })).toBe("rest-compact");
    expect(turnCause('<agents-event kind="note" from="agents">A background command ended: "npm test" completed</agents-event>')).toBe("background");
    expect(turnCause("/compact", { compacting: {} })).toBe("compact");
  });

  it("tells a note the screener woke the coordinator for from one let in, by the note beside the line", () => {
    expect(turnCause(line({ kind: "thread", from: "worker:a" }, "Thread a posted", { entries: [{ kind: "thread", from: "worker:a", screened: "wake" }] }))).toBe("note-woke");
    expect(turnCause(line({ kind: "thread", from: "worker:a" }, "Thread a posted", { entries: [{ kind: "thread", from: "worker:a" }] }))).toBe("note");
    expect(turnCause(line({ kind: "thread", from: "worker:a" }, "Thread a posted"))).toBe("note");
  });

  it("takes the weightiest message of several", () => {
    const notes = { entries: [{ kind: "thread", from: "worker:a" }, { kind: "wake", summary: "Worker b is blocked" }] };
    expect(turnCause(line({ kind: "messages", count: 2, from: "agents" }, "two", notes))).toBe("blocked");
    expect(turnCause(line({ kind: "messages", count: 2, from: "agents" }, "two", { entries: [{ kind: "thread" }, { kind: "message", from: "user", words: "verbatim" }] }))).toBe("user");
  });
});

describe("Reading a long session file", () => {
  it("reads from the end until a line older than the turn, or the whole file", async () => {
    const { jsonLinesSince } = await import("./turn-usage.js");
    const dir = mkdtempSync(join(tmpdir(), "turn-usage-long-"));
    const file = join(dir, "long.jsonl");
    const pad = "x".repeat(2000);
    const lines = Array.from({ length: 3000 }, (_, index) => JSON.stringify({ timestamp: new Date(Date.UTC(2026, 11, 21, 8) + index * 1000).toISOString(), pad, n: index }));
    writeFileSync(file, `${lines.join("\n")}\n`);
    const recent = jsonLinesSince(file, Date.UTC(2026, 11, 21, 8) + 2990 * 1000) as Array<{ n: number }>;
    expect(recent.at(-1)?.n).toBe(2999);
    expect(recent.length).toBeLessThan(3000);
    expect(recent[0].n).toBeLessThanOrEqual(2990);
    const all = jsonLinesSince(file, 0) as Array<{ n: number }>;
    expect(all.length).toBe(3000);
  });
});
