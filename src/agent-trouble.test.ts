import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeTurnEnd, codexTurnEnd, copilotTurnEnd, kiroTurnEnd, piTurnEnd, resetTime, sessionTurnEnd, troubleKindOf, troubleOf } from "./agent-trouble.js";

// The lines are as Codex 0.179.0 and Claude Code 2.1.353 wrote them on 2026-12-21 against a server
// that refused every call; Copilot's and Pi's follow their published types.
const T = "2026-12-21T20:55:31.000Z";
const at = Date.parse(T);
const codex = (type: string, extra: Record<string, unknown> = {}, timestamp = T) => ({ timestamp, type: "event_msg", payload: { type, ...extra } });
const failed = (message: string, codex_error_info: unknown) => codex("task_complete", { turn_id: "t1", last_agent_message: null, error: { message, codex_error_info } });
const claude = (error: string, text: string) => ({ type: "assistant", timestamp: T, isApiErrorMessage: true, error, message: { role: "assistant", content: [{ type: "text", text }] } });

describe("how a turn ended, by the agent's own file", () => {
  it("reads a Codex out of usage, with when its last used-up window resets", () => {
    const reset = at / 1000 + 7200;
    const limits = (primary: number, secondary: number) => codex("token_count", { rate_limits: { primary: { used_percent: primary, window_minutes: 300, resets_at: reset }, secondary: { used_percent: secondary, window_minutes: 10080, resets_at: reset + 200_000 } } });
    const text = "You’ve hit your usage limit. Upgrade to Pro, or try again at 10:55 PM.";
    const end = codexTurnEnd([codex("task_started"), limits(100, 40), failed(text, "usage_limit_exceeded")], at - 1000);
    expect(end).toEqual({ at, outcome: "failed", text: text.replace("’", "'"), trouble: { kind: "usage", resetsAt: new Date(reset * 1000).toISOString() }, final: true });
    // The week's limit is used up too: it opens again only then.
    expect(codexTurnEnd([limits(100, 100), failed(text, "usage_limit_exceeded")], at)?.trouble?.resetsAt).toBe(new Date((reset + 200_000) * 1000).toISOString());
  });

  it("tells Codex's other errors by their code, and an interrupted, a finished and a new turn", () => {
    const kind = (info: unknown, text = "it broke") => codexTurnEnd([failed(text, info)], at)?.trouble?.kind;
    expect(kind({ http_connection_failed: { http_status_code: 401 } })).toBe("login");
    expect(kind({ response_stream_disconnected: { http_status_code: null } })).toBe("provider");
    expect(kind("internal_server_error")).toBe("provider");
    expect(kind("context_window_exceeded")).toBe("context");
    expect(kind("workspace_member_spend_limit_exceeded")).toBe("billing");
    expect(kind("other")).toBe("other");
    expect(codexTurnEnd([codex("turn_aborted", { reason: "interrupted" })], at)).toEqual({ at, outcome: "stopped", final: true });
    expect(codexTurnEnd([codex("task_complete")], at)?.outcome).toBe("ok");
    expect(codexTurnEnd([failed("x", "other"), codex("task_started")], at)).toBeUndefined();
    // An end from before the turn asked about is another turn's.
    expect(codexTurnEnd([failed("x", "other")], at + 1)).toBeUndefined();
  });

  it("reads Claude's error message, its interrupt, and nothing while it answers or tries again", () => {
    const end = claudeTurnEnd([claude("rate_limit", "You've hit your session limit · resets 11:30pm (Europe/Stockholm)")], at);
    expect(end).toMatchObject({ outcome: "failed", trouble: { kind: "usage", resetsAt: "2026-12-21T22:30:00Z" }, final: true });
    expect(claudeTurnEnd([claude("rate_limit", "API Error: Request rejected (429) · This request would exceed your account's rate limit.")], at)?.trouble).toEqual({ kind: "throttled" });
    expect(claudeTurnEnd([claude("authentication_failed", "Please run /login")], at)?.trouble?.kind).toBe("login");
    expect(claudeTurnEnd([claude("invalid_request", "Prompt is too long")], at)?.trouble?.kind).toBe("context");
    expect(claudeTurnEnd([claude("billing_error", "Credit balance is too low")], at)?.trouble?.kind).toBe("billing");
    // A spend limit beside a window that opens again waits for the window; one alone is money.
    const spent = "You've hit your monthly spend limit · raise it at clau.de/usage-credits";
    for (const code of ["rate_limit", "billing_error", "unknown"]) {
      expect(claudeTurnEnd([claude(code, `${spent} · your 5-hour limit resets 11:30pm (Europe/Stockholm)`)], at)?.trouble).toEqual({ kind: "usage", resetsAt: "2026-12-21T22:30:00Z" });
      expect(claudeTurnEnd([claude(code, spent)], at)?.trouble).toEqual({ kind: "billing" });
    }
    // Cut at its longest: it goes on from it by itself.
    expect(claudeTurnEnd([claude("max_output_tokens", "API Error: …")], at)?.final).toBe(false);
    const user = { type: "user", timestamp: T, message: { content: "Go on" } };
    expect(claudeTurnEnd([claude("server_error", "500"), user], at)).toBeUndefined();
    expect(claudeTurnEnd([{ type: "system", subtype: "api_error", timestamp: T, retryInMs: 500 }], at)).toBeUndefined();
    expect(claudeTurnEnd([{ ...user, message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } }], at)?.outcome).toBe("stopped");
    expect(claudeTurnEnd([{ ...claude("server_error", "500"), isSidechain: true }], at)).toBeUndefined();
  });

  it("reads Copilot's and Pi's errors, which they may still go on after, and how a Kiro 3 turn ended", () => {
    expect(copilotTurnEnd([{ type: "session.error", timestamp: T, data: { errorType: "quota", statusCode: 402, message: "You have exceeded your monthly quota (Request ID: AB:1)" } }], at))
      .toEqual({ at, outcome: "failed", text: "You have exceeded your monthly quota", trouble: { kind: "usage", resetsAt: "2027-01-01T00:00:00.000Z" }, final: false });
    expect(piTurnEnd([{ type: "message", timestamp: T, message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests" } }], at)).toMatchObject({ outcome: "failed", trouble: { kind: "throttled" }, final: false });
    expect(kiroTurnEnd([{ timestamp: T, payload: { type: "turn_end", stopReason: "cancelled" } }], at)?.outcome).toBe("stopped");
    expect(kiroTurnEnd([{ timestamp: T, payload: { type: "turn_end", stopReason: "something" } }], at)).toBeUndefined();
  });

  it("reads a file again only once it has changed", () => {
    const root = mkdtempSync(join(tmpdir(), "trouble-"));
    try {
      const file = join(root, "rollout.jsonl");
      writeFileSync(file, `${JSON.stringify(codex("task_started"))}\n`);
      expect(sessionTurnEnd("codex", "s1", at, file)).toBeUndefined();
      appendFileSync(file, `${JSON.stringify(failed("no", "unauthorized"))}\n`);
      expect(sessionTurnEnd("codex", "s1", at, file)?.trouble).toEqual({ kind: "login" });
      expect(sessionTurnEnd("some-agent", "s1", at, file)).toBeUndefined();
      expect(sessionTurnEnd("codex", "s1", at, join(root, "none.jsonl"))).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("trouble by its words", () => {
  it("tells what kind it is", () => {
    const kinds: Array<[string, string]> = [
      ["You've hit your usage limit. Visit your settings to purchase more credits or try again at 5:42 PM.", "usage"],
      ["You've reached your monthly usage limit", "usage"],
      ["You have exceeded your monthly quota", "usage"],
      ["You've hit your weekly limit · resets Dec 24 at 3pm (Europe/Stockholm)", "usage"],
      ["Your credit balance is too low", "billing"],
      ["Too many requests, please slow down", "throttled"],
      ["We’re currently experiencing high demand", "provider"],
      ["stream disconnected before completion", "provider"],
      ["Authentication required", "login"],
      ["The model gpt-9 does not exist", "model"],
      ["Internal error", "other"],
      ["Its window closed", "other"],
    ];
    for (const [text, kind] of kinds) expect([text, troubleKindOf(text)]).toEqual([text, kind]);
  });

  it("reads when a limit opens again, however it is said", () => {
    const now = Date.parse("2026-12-21T20:00:00Z");
    const zone = "(Europe/Stockholm)";
    expect(resetTime(`resets 3pm ${zone}`, now)).toBe("2026-12-22T14:00:00Z");
    expect(resetTime(`resets 9:30pm ${zone}`, now)).toBe("2026-12-21T20:30:00Z");
    // Said to the minute, and just past: now, not tomorrow.
    expect(resetTime(`resets 9pm ${zone}`, now + 30_000)).toBe("2026-12-21T20:00:00Z");
    expect(resetTime(`resets Dec 24 at 3pm ${zone}`, now)).toBe("2026-12-24T14:00:00Z");
    expect(resetTime(`resets Jan 2, 3pm ${zone}`, now)).toBe("2027-01-02T14:00:00Z");
    expect(resetTime(`Try again at Dec 24th, 2026 10:55 PM ${zone}`, now)).toBe("2026-12-24T21:55:00Z");
    expect(resetTime("resets in 2h 5m", now)).toBe("2026-12-21T22:05:00.000Z");
    expect(resetTime("try again in 3 days and 4 hours", now)).toBe("2026-12-25T00:00:00.000Z");
    expect(resetTime("retry after 30 seconds", now)).toBe("2026-12-21T20:00:30.000Z");
    expect(resetTime("You have exceeded your monthly quota", now)).toBe("2027-01-01T00:00:00.000Z");
    expect(resetTime("Please try again later", now)).toBeUndefined();
    expect(troubleOf("Usage limit reached", now)).toEqual({ kind: "usage" });
  });
});
