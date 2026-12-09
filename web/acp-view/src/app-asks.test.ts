import { describe, expect, it } from "vitest";
import { appAnswer, appAskRequests, isAppAsk, readAppAsks } from "./app-asks";

const handed = {
  asks: [
    {
      id: "ask-1a2b3c4d", line: "Codex wants to close vim · beryl", detail: "agents app pane close --pane local:%5", offer: false,
      choices: [{ answer: "allow", title: "Allow" }, { answer: "always", title: "Always Allow" }, { answer: "deny", title: "Deny" }],
    },
    { id: "ask-5e6f7a8b", line: "Codex wants to show you product-hub", offer: true, choices: [{ answer: "allow", title: "Show" }, { answer: "deny", title: "Not Now" }] },
    { id: 3, line: "not an ask" },
  ],
};

describe("app asks", () => {
  it("reads what the app hands, and leaves out what is no ask", () => {
    const asks = readAppAsks(handed);
    expect(asks.map((ask) => ask.id)).toEqual(["ask-1a2b3c4d", "ask-5e6f7a8b"]);
    expect(asks[1].offer).toBe(true);
    expect(asks[1].detail).toBeUndefined();
    expect(readAppAsks(null)).toEqual([]);
    expect(readAppAsks({ asks: "x" })).toEqual([]);
  });

  it("become permission cards in the app's words, with keys by their kind", () => {
    const [close, show] = appAskRequests(readAppAsks(handed));
    expect(isAppAsk(close.id)).toBe(true);
    expect(close.app).toEqual({ line: "Codex wants to close vim · beryl", detail: "agents app pane close --pane local:%5", offer: false });
    expect(close.options.map((option) => [option.name, option.kind])).toEqual([["Allow", "allow_once"], ["Always Allow", "allow_always"], ["Deny", "reject_once"]]);
    expect(show.options.map((option) => option.name)).toEqual(["Show", "Not Now"]);
  });

  it("answers the app for its own cards only", () => {
    const [close] = appAskRequests(readAppAsks(handed));
    expect(appAnswer(close.id, "always")).toEqual({ id: "ask-1a2b3c4d", answer: "always" });
    // Esc on a card without a reject option still says no.
    expect(appAnswer(close.id, null)).toEqual({ id: "ask-1a2b3c4d", answer: "deny" });
    expect(appAnswer("17", "allow_once")).toBeNull();
  });
});
