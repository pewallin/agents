import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { above, addressOf, placeAt, placeName, shownRecord, type Place } from "./hub-place";

const at = (address: string) => { const url = new URL(address, "https://mini.example.ts.net"); return { pathname: url.pathname, search: url.search }; };

describe("a hub's places", () => {
  it("are read from the addresses its pages have, and written the same", () => {
    const places: Array<[string, Place]> = [
      ["/?page=projects", { base: "", page: "projects" }],
      ["/p/shop/?page=record", { base: "/p/shop", page: "record" }],
      ["/p/shop/?page=record&task=cart-total", { base: "/p/shop", page: "record", task: "cart-total" }],
      ["/p/shop/?page=threads", { base: "/p/shop", page: "threads" }],
      ["/p/shop/?page=subagents&task=cart-total", { base: "/p/shop", page: "subagents", task: "cart-total" }],
    ];
    for (const [address, place] of places) {
      expect(placeAt(at(address))).toEqual(place);
      expect(addressOf(place)).toBe(address);
    }
    expect(placeAt(at("/"))).toBeUndefined();
    expect(placeAt(at("/?page=record&program=x"))).toBeUndefined();
    expect(placeAt(at("/p/shop/"))).toEqual({ base: "/p/shop", page: "record" });
  });

  it("have one above each, up to the projects", () => {
    const way: string[] = [];
    for (let place: Place | undefined = { base: "/p/shop", page: "subagents", task: "cart" }; place; place = above(place)) way.push(placeName(place));
    expect(way).toEqual(["/p/shop|subagents|cart", "/p/shop|record|cart", "/p/shop|threads|", "/p/shop|record|", "|projects|"]);
  });

  it("show a record, but for the lists", () => {
    expect(shownRecord({ base: "/p/shop", page: "threads" })).toBeUndefined();
    expect(shownRecord({ base: "", page: "projects" })).toBeUndefined();
    expect(shownRecord({ base: "/p/shop", page: "subagents", task: "cart" })).toEqual({ base: "/p/shop", task: "cart" });
  });
});

describe("going between a hub's pages", () => {
  const stream = (task: string) => [
    { type: "hello", record: "", project: "Shop" },
    { type: "meta", record: task, title: task },
    { type: "entry", record: task, entry: { id: `e-${task}`, kind: "post", at: "2026-12-25T10:00:00Z", text: `About ${task}` } },
    { type: "ready", record: task },
  ];
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const listening = () => [...listeners.values()].reduce((sum, list) => sum + list.length, 0);
  const asked: string[] = [];
  let signals: AbortSignal[] = [];
  let answerSend: ((reply: unknown) => void) | undefined;
  let entries: Array<{ state: unknown; url: URL }> = [];
  let now = 0;
  let room = { matches: false, addEventListener: (_: string, _run: () => void) => {} };
  let widened = () => {};

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    listeners.clear(); asked.length = 0; signals = []; now = 0;
    entries = [{ state: null, url: new URL("https://mini.example.ts.net/p/shop/?page=threads") }];
    const target = {
      addEventListener: (type: string, run: (event: unknown) => void) => { listeners.set(type, [...(listeners.get(type) ?? []), run]); },
      removeEventListener: (type: string, run: (event: unknown) => void) => { listeners.set(type, (listeners.get(type) ?? []).filter((one) => one !== run)); },
    };
    const store = () => { const held = new Map<string, string>(); return { getItem: (name: string) => held.get(name) ?? null, setItem: (name: string, value: string) => { held.set(name, value); }, removeItem: (name: string) => { held.delete(name); } }; };
    vi.stubGlobal("localStorage", store());
    vi.stubGlobal("sessionStorage", store());
    localStorage.setItem("agents-hub-key", "id.secret");
    vi.stubGlobal("location", Object.defineProperties({}, Object.fromEntries(["pathname", "search", "hash", "hostname", "href", "origin", "protocol"].map((name) => [name, { get: () => entries[now].url[name as "href"] }]))));
    const go = (state: unknown, address: string) => ({ state, url: new URL(address, "https://mini.example.ts.net") });
    vi.stubGlobal("history", {
      get state() { return entries[now].state; },
      pushState: (state: unknown, _: string, address: string) => { entries = [...entries.slice(0, now + 1), go(state, address)]; now += 1; },
      replaceState: (state: unknown, _: string, address: string) => { entries[now] = go(state, address); },
      back: () => { now -= 1; for (const run of listeners.get("popstate") ?? []) run({}); },
    });
    vi.stubGlobal("window", { ...target, location: globalThis.location, matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("document", { ...target, visibilityState: "visible", documentElement: { dataset: {} }, createElement: () => ({}), head: { append: () => {} } });
    room = { matches: false, addEventListener: (_: string, run: () => void) => { widened = run; } };
    vi.stubGlobal("matchMedia", (query: string) => (query.includes("min-width") ? room : { matches: false }));
    vi.stubGlobal("fetch", vi.fn(async (address: string, init: RequestInit) => {
      const url = new URL(address, "https://mini.example.ts.net");
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body)) as { op: string; action?: string };
        if (body.action === "send") return new Promise<Response>((resolve) => { answerSend = (reply) => resolve(new Response(JSON.stringify(reply))); });
        return new Response(JSON.stringify({ ok: true, threads: { program: "shop", name: "Shop", threads: [] } }));
      }
      asked.push(`${url.pathname}${url.search}`);
      signals.push(init.signal!);
      const record = url.searchParams.get("record");
      return new Response(new ReadableStream({ start(controller) {
        for (const line of record ? stream(record) : [{ type: "ready" }]) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(line)}\n\n`));
        init.signal!.addEventListener("abort", () => controller.error(new Error("aborted")));
      } }));
    }));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  const opened = async () => {
    const hosted = await import("./record-host-client");
    const page = await import("./record-page");
    const place = await import("./hub-place");
    await vi.advanceTimersByTimeAsync(100);
    return { ...hosted, ...page, ...place };
  };

  it("reads what the place shows and nothing of the page that was left", async () => {
    const hub = await opened();
    expect(asked).toEqual(["/p/shop/api/record/events?rows=1"]);
    hub.goPlace({ base: "/p/shop", page: "record", task: "cart" });
    await vi.advanceTimersByTimeAsync(100);
    const after = listening();
    expect(location.search).toBe("?page=record&task=cart");
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    expect(hub.useRecordPage.getState().data?.entries.map((entry) => entry.id)).toEqual(["e-cart"]);
    hub.goPlace({ base: "/p/shop", page: "record", task: "mail" });
    // Nothing of the thread before, also while this one's lines are on their way.
    expect(hub.useRecordPage.getState().data).toBeNull();
    await vi.advanceTimersByTimeAsync(100);
    expect(hub.useRecordPage.getState().data?.entries.map((entry) => entry.id)).toEqual(["e-mail"]);
    expect(listening()).toBe(after);
  });

  it("draws a page seen before at once, and goes on from its last entry", async () => {
    const hub = await opened();
    hub.goPlace({ base: "/p/shop", page: "record", task: "cart" });
    await vi.advanceTimersByTimeAsync(100);
    hub.goPlace({ base: "/p/shop", page: "threads" });
    hub.goBack();
    expect(hub.useHubPlace.getState()).toEqual({ place: { base: "/p/shop", page: "record", task: "cart" }, came: "back" });
    expect(hub.useRecordPage.getState().data?.entries.map((entry) => entry.id)).toEqual(["e-cart"]);
    expect(asked.at(-1)).toBe("/p/shop/api/record/events?record=cart&after=e-cart");
  });

  it("reads the projects beside the page as the window gets room for them, and lets them be as the page changes", async () => {
    const hub = await opened();
    hub.goPlace({ base: "/p/shop", page: "record", task: "cart" });
    await vi.advanceTimersByTimeAsync(100);
    room.matches = true;
    widened();
    await vi.advanceTimersByTimeAsync(100);
    expect(asked.slice(1)).toEqual(["/p/shop/api/record/events?record=cart", "/api/record/events"]);
    hub.goPlace({ base: "/p/shop", page: "threads" });
    await vi.advanceTimersByTimeAsync(100);
    expect(asked.slice(3)).toEqual(["/p/shop/api/record/events?rows=1"]);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true, false, false]);
    // On their own page they are the same reading, and what it last said of the hub is the page's.
    hub.goPlace({ base: "", page: "projects" });
    await vi.advanceTimersByTimeAsync(100);
    expect(asked).toHaveLength(4);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true, false, true]);
    expect((await import("./hub-client")).useHubState.getState().state).toBe("on");
    room.matches = false;
    widened();
    hub.goPlace({ base: "/p/shop", page: "record" });
    expect(signals[2].aborted).toBe(true);
  });

  it("goes a level up from a page opened by its address", async () => {
    const hub = await opened();
    hub.goBack();
    expect(location.search).toBe("?page=record");
    hub.goBack();
    expect(location.href).toBe("https://mini.example.ts.net/?page=projects");
    hub.goBack();
    expect(entries).toHaveLength(1);
  });

  it("says what came of a message on the page it was written on, however far the user has gone", async () => {
    const hub = await opened();
    hub.goPlace({ base: "/p/shop", page: "record", task: "cart" });
    await vi.advanceTimersByTimeAsync(100);
    hub.usePendingSends.setState({ sends: [{ id: "c-1", text: "Go on", at: new Date().toISOString(), task: "cart" }] });
    hub.hostedAct({ action: "send", task: "cart", text: "Go on", cid: "c-1" });
    hub.goPlace({ base: "/p/shop", page: "record", task: "mail" });
    expect(hub.usePendingSends.getState().sends).toEqual([]);
    answerSend!({ ok: false, error: { code: "x", message: "no room" } });
    await vi.advanceTimersByTimeAsync(100);
    expect(hub.useRecordNotice.getState().text).toBeNull();
    expect(hub.usePendingSends.getState().sends).toEqual([]);
    hub.goBack();
    expect(hub.usePendingSends.getState().sends).toMatchObject([{ id: "c-1", failed: "no room" }]);
  });
});
