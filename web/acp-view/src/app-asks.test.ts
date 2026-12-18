import { afterEach, describe, expect, it, vi } from "vitest";
import { answerAppAsk, appAnswer, appAskRequests, applyAppAsks, isAppAsk, readAppAsks, useAppAsks } from "./app-asks";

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

  // One store for every page that shows them: the ACP view's cards, and a thread's or
  // coordinator's page, whose subagent runs where the app shows no pane.
  it("are kept as the app hands them, and a press goes to the app and leaves at once", () => {
    const posted: unknown[] = [];
    vi.stubGlobal("window", { webkit: { messageHandlers: { agentsNextAppConsent: { postMessage: (body: unknown) => posted.push(body) } } } });
    applyAppAsks(handed);
    const [close, show] = useAppAsks.getState().requests;
    expect(answerAppAsk(close.id, "allow")).toBe(true);
    expect(posted).toEqual([{ id: "ask-1a2b3c4d", answer: "allow" }]);
    expect(useAppAsks.getState().requests.map((request) => request.id)).toEqual([show.id]);
    // A card that is not the app's is not answered here.
    expect(answerAppAsk("17", "allow_once")).toBe(false);
    applyAppAsks({ asks: [] });
    expect(useAppAsks.getState().requests).toEqual([]);
  });
});

afterEach(() => { vi.unstubAllGlobals(); });
