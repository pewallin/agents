import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOSTED_APP, PAGE_ENTRIES } from "./bridge";
import { concernsPage, coveredTop, coverTop, fingerOnPage, hostedAct, isHosted, keyboardCovers, throughThisPage, type HostReply } from "./record-host-client";
import { useThreadsList } from "./threads-list";

const settled = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Takes the page away once its last reading, which waits a moment, has begun. */
async function leave() {
  await settled(100);
  vi.unstubAllGlobals();
}

describe("a record page with no app around it", () => {
  const notices: Array<[string, unknown]> = [];
  beforeEach(() => {
    notices.length = 0;
    vi.stubGlobal("window", { [PAGE_ENTRIES.recordNotice]: (text: string, cid?: unknown) => notices.push([text, cid]) });
    vi.stubGlobal("location", { search: "?page=record&program=/p&task=a", hash: "#token=t", protocol: "http:", pathname: "/", assign: vi.fn() });
  });
  afterEach(leave);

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

  it("carries the app's one-time act with what the user does, and none with a read", async () => {
    let acts = 0;
    const asked = inApp((body) => (body.ask === "act" ? `act-${acts += 1}` : body.ask === "device" ? { device: "iphone", name: "iPhone", app: "42" } : false));
    const requests: Array<Record<string, unknown>> = [];
    const request = async (body: Record<string, unknown>): Promise<HostReply> => { requests.push(body); return { ok: true }; };
    hostedAct({ action: "send", text: "Trim them", cid: "s1" }, request);
    hostedAct({ action: "resolve", task: "b" }, request);
    hostedAct({ action: "earlier" }, request);
    await settled();
    expect(asked).toEqual([{ ask: "act", action: "send" }, { ask: "device" }, { ask: "act", action: "resolve" }]);
    expect(requests).toEqual(expect.arrayContaining([
      { action: "send", text: "Trim them", cid: "s1", op: "action", record: "a", act: "act-1", sentFrom: { device: "iphone", name: "iPhone", app: "42", page: "thread" } },
      { action: "resolve", task: "b", op: "action", record: "b", act: "act-2" },
      { op: "earlier", record: "a" },
    ]));
  });

  it("goes to another page and to an agent the app's way, and in its own place when the app does not", async () => {
    const asked = inApp((body) => body.action !== "subagents");
    const opened: Array<Record<string, unknown>> = [];
    useThreadsList.setState({ list: { program: "/p", name: "P", threads: [{ task: "b", title: "Bread", mark: "idle", agent: "codex", run: "r5" }] } });
    hostedAct({ action: "record", task: "b" });
    useThreadsList.setState({ list: null });
    hostedAct({ action: "open-agent", run: "r1", task: "a" }, async (body) => { opened.push(body); return { ok: true, result: { run: "r2", window: "@7", pane: "%9", instead: true } }; });
    hostedAct({ action: "subagents", task: "a" });
    await settled();
    expect(asked).toEqual([
      { ask: "open", action: "record", task: "b", title: "Bread", mark: "codex", name: "Codex", run: "r5" },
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

describe("a hosted page that follows its host", () => {
  const addresses: string[] = [];
  let line: (told: Record<string, unknown>) => void = () => {};
  let asked: Array<(page: Record<string, unknown>) => void> = [];
  let source: { onopen?: () => void; onerror?: () => void } = {};

  async function open(search: string): Promise<{ page: () => unknown }> {
    vi.resetModules();
    addresses.length = 0;
    asked = [];
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", { addEventListener: () => {} });
    vi.stubGlobal("sessionStorage", { setItem: () => {}, getItem: () => null });
    vi.stubGlobal("location", { search, hash: "#token=t", protocol: "http:", pathname: "/", origin: "http://127.0.0.1:1" });
    vi.stubGlobal("EventSource", class {
      onmessage: ((message: { data: string }) => void) | undefined;
      onopen: (() => void) | undefined;
      onerror: (() => void) | undefined;
      constructor(address: string) { addresses.push(address); source = this; line = (told) => this.onmessage?.({ data: JSON.stringify(told) }); }
      close() {}
    });
    vi.stubGlobal("fetch", () => new Promise((resolve) => {
      asked.push((page) => resolve({ status: 200, json: async () => ({ ok: true, page, version: {} }) }));
    }));
    await import("./record-host-client");
    const { useRecordPage } = await import("./record-page");
    return { page: () => useRecordPage.getState().data };
  }
  afterEach(leave);

  it("asks for the lines of what it shows alone, never the whole project's", async () => {
    await open("?page=record&program=/p&task=a%20b");
    expect(addresses).toEqual(["/api/record/events?record=a%20b&token=t"]);
    await open("?page=record&program=/p");
    expect(addresses).toEqual(["/api/record/events?record=coordinator&token=t"]);
    await open("?page=threads&program=/p");
    expect(addresses).toEqual(["/api/record/events?rows=1&token=t"]);
  });

  it("says that its host is back only after it was away, dropped or started again", async () => {
    await open("?page=record&program=/p&task=a");
    const said: string[] = [];
    Object.assign(window, { dispatchEvent: (event: Event) => said.push(event.type) });
    source.onopen?.();
    expect(said).toEqual([]);
    source.onerror?.();
    source.onopen?.();
    source.onopen?.();
    expect(said).toEqual(["agents-host-back"]);
    (window as unknown as Record<string, (token: string) => void>)[HOSTED_APP.reconnected]("t2");
    source.onopen?.();
    expect(said).toHaveLength(2);
  });

  it("shows the latest it asked for, also when an older answer comes after it", async () => {
    const { page } = await open("?page=record&program=/p&task=a");
    line({ type: "entry", record: "a" });
    await settled(80);
    expect(asked).toHaveLength(2);
    asked[1]({ state: "working" });
    await settled(10);
    asked[0]({ state: "idle" });
    await settled(10);
    expect(page()).toEqual({ state: "working" });
  });
});

describe("a message written while the computer cannot be reached", () => {
  type Sends = typeof import("./record-page")["usePendingSends"];
  let sends: Sends;
  let client: typeof import("./record-host-client");
  let source: { onopen?: () => void; onerror?: () => void } = {};
  /** What the record took, each id once, and every request that came. */
  let recorded: string[] = [], came: string[] = [], told: Array<Record<string, unknown>> = [];
  let network: "up" | "down" | "answer lost" = "up";
  let refuse: string | undefined;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    recorded = []; came = []; told = []; network = "up"; refuse = undefined;
    vi.stubGlobal("window", { dispatchEvent: () => true, webkit: { messageHandlers: { [HOSTED_APP.handler]: { postMessage: async (body: Record<string, unknown>) => { told.push(body); return body.ask === "act" ? "act" : undefined; } } } } });
    vi.stubGlobal("document", { addEventListener: () => {} });
    vi.stubGlobal("sessionStorage", { setItem: () => {}, getItem: () => null });
    vi.stubGlobal("location", { search: "?page=record&program=/p&task=a", hash: "#token=t", protocol: "http:", pathname: "/", origin: "http://127.0.0.1:1" });
    vi.stubGlobal("EventSource", class { onopen?: () => void; onerror?: () => void; constructor() { source = this; } close() {} });
    vi.stubGlobal("fetch", async (_: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Record<string, string>;
      if (network === "down") throw new TypeError("Load failed");
      if (body.op !== "action") return { status: 200, json: async () => ({ ok: true, same: true, version: 1 }) };
      came.push(body.text);
      if (refuse) return { status: 200, json: async () => ({ ok: false, error: { code: refuse, message: "No." } }) };
      if (!recorded.includes(body.cid)) recorded.push(body.cid);
      if (network === "answer lost") throw new TypeError("Load failed");
      return { status: 200, json: async () => ({ ok: true, result: {} }) };
    });
    client = await import("./record-host-client");
    sends = (await import("./record-page")).usePendingSends;
    await vi.advanceTimersByTimeAsync(10);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  /** As the page's field sends (record-view.tsx). */
  function write(id: string, ago = 0) {
    const body = { action: "send", task: "a", text: id };
    sends.setState((state) => ({ sends: [...state.sends, { id, text: id, at: new Date(Date.now() - ago).toISOString(), task: "a", body }] }));
    client.hostedAct({ ...body, cid: id });
  }
  const shown = () => sends.getState().sends.map((send) => send.failed);

  it("goes by itself once the computer is back, in the order written, each once", async () => {
    network = "down";
    write("one");
    await vi.advanceTimersByTimeAsync(10);
    write("two");
    source.onerror?.();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(shown()[0]).toBe("no answer");
    expect(recorded).toEqual([]);
    network = "up";
    source.onopen?.();
    await vi.advanceTimersByTimeAsync(10);
    expect(came).toEqual(["one", "two"]);
    expect(shown()).toEqual([undefined, undefined]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(came).toEqual(["one", "two"]);
  });

  it("goes again under its own id when only the answer was lost", async () => {
    network = "answer lost";
    write("one");
    await vi.advanceTimersByTimeAsync(10);
    network = "up";
    // The stream never noticed: the page asks again by itself.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(came).toEqual(["one", "one"]);
    expect(recorded).toEqual(["one"]);
    expect(shown()).toEqual([undefined]);
  });

  it("stays, for the user to send, when it was written long ago or the computer says no", async () => {
    network = "down";
    write("old", client.GOES_BY_ITSELF_MS + 1);
    await vi.advanceTimersByTimeAsync(10);
    network = "up";
    source.onerror?.(); source.onopen?.();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(came).toEqual([]);
    refuse = "noAgent";
    write("two");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(came).toEqual(["two"]);
    expect(shown()).toEqual(["no answer", "No."]);
  });

  it("tries again when the app's word for it came too late, and then says what was refused", async () => {
    refuse = "userActRefused";
    write("one");
    await vi.advanceTimersByTimeAsync(10);
    expect(shown()).toEqual(["no answer"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(came).toHaveLength(3);
    expect(shown()).toEqual(["No."]);
  });

  it("goes as the page opens again, when it was left on its way", async () => {
    vi.resetModules();
    const client = await import("./record-host-client");
    const page = await import("./record-page");
    // As record-view.tsx has them back, once every module has run.
    page.usePendingSends.setState({ sends: [{ id: "one", text: "one", at: new Date().toISOString(), task: "a", again: true, body: { action: "send", task: "a", text: "one" } }] });
    await vi.advanceTimersByTimeAsync(10);
    expect(client.isHosted()).toBe(true);
    expect(recorded).toEqual(["one"]);
  });

  it("does not go once the user has taken it away", async () => {
    network = "down";
    write("one");
    await vi.advanceTimersByTimeAsync(10);
    sends.setState({ sends: [] });
    network = "up";
    source.onerror?.(); source.onopen?.();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(came).toEqual([]);
  });

  it("has the app see to a connection that says nothing, and tells it what waits", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    write("one");
    await vi.advanceTimersByTimeAsync(7_000);
    expect(told.map((body) => body.ask)).not.toContain("silent");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(told.map((body) => body.ask)).toContain("silent");
    expect(told.find((body) => body.ask === "waiting")?.sends).toEqual([{ at: expect.any(Number), request: { op: "action", action: "send", record: "a", task: "a", text: "one", cid: "one" } }]);
    sends.setState({ sends: [] });
    expect(told.at(-1)).toEqual({ ask: "waiting", sends: [] });
  });
});

describe("what covers a page's top", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("changes at once, but not under a finger that takes the keyboard down: then once it lets go", () => {
    const style = new Map<string, string>();
    vi.stubGlobal("document", {
      querySelector: () => null,
      documentElement: { style: { setProperty: (name: string, value: string) => style.set(name, value), getPropertyValue: (name: string) => style.get(name) ?? "" } },
    });
    coverTop(396);
    expect(coveredTop()).toBe(396);
    fingerOnPage(true);
    coverTop(200);
    coverTop(116);
    expect(coveredTop()).toBe(396);
    fingerOnPage(false);
    expect(coveredTop()).toBe(116);
    // A finger that only scrolls leaves it as it is.
    fingerOnPage(true);
    fingerOnPage(false);
    expect(coveredTop()).toBe(116);
  });

  it("moves no line when the app says what is so already", () => {
    let scrolled = 0;
    const scroll = { scrollHeight: 3000, get scrollTop() { return 2126; }, set scrollTop(_: number) { scrolled += 1; }, querySelector: () => null };
    vi.stubGlobal("document", {
      querySelector: () => scroll,
      documentElement: { style: { setProperty: () => { scrolled += 1; }, getPropertyValue: () => "116px" } },
    });
    coverTop(116, 250);
    expect(scrolled).toBe(0);
  });
});

describe("the keyboard over a page's end", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A page 3000 high in a window 874 high, whose room for the keyboard is below its last line. */
  function page(scrollTop: number) {
    let keyboard = 0;
    const scroll = { clientHeight: 874, get scrollHeight() { return 3000 + keyboard; }, scrollTop };
    vi.stubGlobal("document", {
      querySelector: () => scroll,
      documentElement: { style: { getPropertyValue: () => `${keyboard}px`, setProperty: (name: string, value: string) => { if (name === "--keyboard") keyboard = parseFloat(value); } } },
    });
    return { scroll, keyboard: () => keyboard };
  }

  it("keeps a page read at its end there", () => {
    const { scroll, keyboard } = page(2126);
    keyboardCovers(308);
    expect(keyboard()).toBe(308);
    expect(scroll.scrollTop).toBe(scroll.scrollHeight);
  });

  it("leaves a page read further up where it is", () => {
    const up = page(1000);
    keyboardCovers(308);
    expect(up.keyboard()).toBe(308);
    expect(up.scroll.scrollTop).toBe(1000);
    keyboardCovers(0);
    expect(up.scroll.scrollTop).toBe(1000);
  });

  it("takes only a height", () => {
    const { keyboard } = page(0);
    for (const wrong of ["308", -1, null, Number.NaN]) keyboardCovers(wrong);
    expect(keyboard()).toBe(0);
  });
});
