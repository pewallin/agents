import { describe, expect, it } from "vitest";
import { copilotUsageFromEvents } from "./copilot-session-usage.js";

const line = (type: string, data: unknown) => JSON.stringify({ type, data });

describe("a Copilot session's usage from its events", () => {
  it("takes the context from the last call and the spend from the calls, as Copilot 1.x writes them", () => {
    const usage = copilotUsageFromEvents([
      line("session.start", { sessionId: "s1" }),
      line("session.usage_record", { usage: { inputTokens: 44341, maxPromptTokens: 200000, copilotUsage: { totalNanoAiu: 1_500_000_000 } } }),
      line("session.usage_record", { usage: { inputTokens: 44470, maxPromptTokens: 200000, copilotUsage: { totalNanoAiu: 500_000_000 } } }),
    ]);
    expect(usage).toEqual({ contextTokens: 44470, contextMax: 200000, spend: 2, spendUnit: "AIU" });
  });

  it("starts the spend from a checkpoint's total and takes usage_info's context", () => {
    const usage = copilotUsageFromEvents([
      line("session.usage_record", { usage: { inputTokens: 1000, maxPromptTokens: 200000, copilotUsage: { totalNanoAiu: 9_000_000_000 } } }),
      line("session.usage_checkpoint", { totalNanoAiu: 3_000_000_000 }),
      line("session.usage_info", { currentTokens: 52000, tokenLimit: 128000 }),
      line("session.usage_record", { usage: { copilotUsage: { totalNanoAiu: 250_000_000 } } }),
    ]);
    expect(usage).toEqual({ contextTokens: 52000, contextMax: 128000, spend: 3.25, spendUnit: "AIU" });
  });

  it("is nothing for a session that has said nothing of it", () => {
    expect(copilotUsageFromEvents([line("user.message", { content: "hej" }), "not json"])).toEqual({});
  });
});
