import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOSTED_APP, PAGE_ENTRIES } from "./bridge";
import { concernsPage, hostedAct, isHosted, throughThisPage, type HostReply } from "./record-host-client";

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

  /** The iPhone app around the page, answering with `answer`. */
  function inApp(answer: (body: Record<string, unknown>) => unknown): Array<Record<string, unknown>> {
    const asked: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).webkit = { messageHandlers: { [HOSTED_APP.handler]: { postMessage: async (body: Record<string, unknown>) => { asked.push(body); return answer(body); } } } };
    return asked;
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("carries the app's one-time act with what the user does, and none with a read", async () => {
    let acts = 0;
    const asked = inApp((body) => (body.ask === "act" ? `act-${acts += 1}` : false));
    const requests: Array<Record<string, unknown>> = [];
    const request = async (body: Record<string, unknown>): Promise<HostReply> => { requests.push(body); return { ok: true }; };
    hostedAct({ action: "send", text: "Trim them", cid: "s1" }, request);
    hostedAct({ action: "resolve", task: "b" }, request);
    hostedAct({ action: "earlier" }, request);
    await settled();
    expect(asked).toEqual([{ ask: "act", action: "send" }, { ask: "act", action: "resolve" }]);
    expect(requests).toEqual(expect.arrayContaining([
      { action: "send", text: "Trim them", cid: "s1", op: "action", record: "a", act: "act-1" },
      { action: "resolve", task: "b", op: "action", record: "b", act: "act-2" },
      { op: "earlier", record: "a" },
    ]));
  });

  it("goes to another page and to an agent the app's way, and in its own place when the app does not", async () => {
    const asked = inApp((body) => body.action !== "subagents");
    const opened: Array<Record<string, unknown>> = [];
    hostedAct({ action: "record", task: "b" });
    hostedAct({ action: "open-agent", run: "r1", task: "a" }, async (body) => { opened.push(body); return { ok: true, result: { run: "r2", window: "@7", pane: "%9", instead: true } }; });
    hostedAct({ action: "subagents", task: "a" });
    await settled();
    expect(asked).toEqual([
      { ask: "open", action: "record", task: "b" },
      { ask: "act", action: "open-agent" },
      { ask: "open", action: "subagents", task: "a" },
      { ask: "open", action: "open-agent", run: "r2", task: "a", record: "a", window: "@7", pane: "%9", instead: true },
    ]);
    expect(opened).toEqual([expect.objectContaining({ op: "action", action: "open-agent", record: "a", run: "r1" })]);
    expect(notices).toEqual([]);
    expect(location.assign).toHaveBeenCalledTimes(1);
    expect(location.assign).toHaveBeenCalledWith(expect.stringContaining("page=subagents"));
  });

  it("asks its lookups of the address it came from, whatever port its host listens on", () => {
    vi.stubGlobal("location", { origin: "http://127.0.0.1:50100", hash: "#token=t", search: "", protocol: "http:" });
    const page = { host: { url: "http://127.0.0.1:61000", token: "old", cwd: "/p" } } as Parameters<typeof throughThisPage>[0];
    expect(throughThisPage(page).host).toEqual({ url: "http://127.0.0.1:50100", token: "t", cwd: "/p" });
  });

  it("says that the app's own extras need the app, and asks the host nothing for them", async () => {
    const request = vi.fn();
    hostedAct({ action: "open-agent", run: "r1" }, request);
    hostedAct({ action: "transcript", run: "r1" }, request);
    await settled();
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
