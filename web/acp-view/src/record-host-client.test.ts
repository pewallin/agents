import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_ENTRIES } from "./bridge";
import { concernsPage, hostedAct, isHosted, type HostReply } from "./record-host-client";

describe("a record page with no app around it", () => {
  const notices: Array<[string, unknown]> = [];
  beforeEach(() => {
    notices.length = 0;
    vi.stubGlobal("window", { [PAGE_ENTRIES.recordNotice]: (text: string, cid?: unknown) => notices.push([text, cid]) });
    vi.stubGlobal("location", { search: "?page=record&program=/p&task=a", hash: "#token=t", protocol: "http:", pathname: "/", assign: vi.fn() });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("is hosted only when served over http with a token and no app's handler", () => {
    vi.stubGlobal("sessionStorage", { setItem: () => {}, getItem: () => null });
    expect(isHosted()).toBe(true);
    vi.stubGlobal("window", { webkit: { messageHandlers: { agentsNextRecord: { postMessage: () => {} } } } });
    expect(isHosted()).toBe(false);
    vi.stubGlobal("window", {});
    vi.stubGlobal("location", { search: "?page=record", hash: "", protocol: "agents-page:", pathname: "/" });
    expect(isHosted()).toBe(false);
  });

  it("sends what the user does to the host as the contract's action, for its own record", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const request = async (body: Record<string, unknown>): Promise<HostReply> => { asked.push(body); return { ok: true }; };
    hostedAct({ action: "send", text: "Trim them", card: "q1", cid: "s1" }, request);
    hostedAct({ action: "earlier" }, request);
    hostedAct({ action: "resolve", task: "b" }, request);
    await Promise.resolve();
    expect(asked).toEqual([
      { action: "send", text: "Trim them", card: "q1", cid: "s1", op: "action", record: "a" },
      { op: "earlier", record: "a" },
      { action: "resolve", task: "b", op: "action", record: "b" },
    ]);
  });

  it("says under the send what the host refused, in the app's words", async () => {
    const request = async (): Promise<HostReply> => ({ ok: false, error: { code: "userActRefused", message: "Only Agents Next sends a message as the user's; nothing was sent." } });
    hostedAct({ action: "send", text: "hi", cid: "s1" }, request);
    hostedAct({ action: "stop" }, request);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notices).toEqual([
      ["Not sent: Only Agents Next sends a message as the user's; nothing was sent.", "s1"],
      ["Not stopped: Only Agents Next sends a message as the user's; nothing was sent.", undefined],
    ]);
  });

  it("says that the app's own extras need the app, and asks the host nothing for them", () => {
    const request = vi.fn();
    hostedAct({ action: "open-agent", run: "r1" }, request);
    hostedAct({ action: "transcript", run: "r1" }, request);
    expect(request).not.toHaveBeenCalled();
    expect(notices.map(([text]) => text)).toEqual([
      "This needs Agents Next: open the page there to see the agent itself.",
      "This needs Agents Next: open the page there to see the agent itself.",
    ]);
  });

  it("reads itself again for its own record's lines and for what every page shows", () => {
    expect(concernsPage({ type: "entry", record: "a" }, "a", false)).toBe(true);
    expect(concernsPage({ type: "entry", record: "b" }, "a", false)).toBe(false);
    expect(concernsPage({ type: "state", record: "b" }, "a", false)).toBe(true);
    expect(concernsPage({ type: "usage", record: "b" }, "a", false)).toBe(false);
    expect(concernsPage({ type: "entry", record: "b" }, "coordinator", true)).toBe(true);
    expect(concernsPage({ type: "entry", record: "coordinator" }, "coordinator", true)).toBe(false);
    expect(concernsPage({ type: "hello", record: "" }, "a", false)).toBe(true);
  });
});
