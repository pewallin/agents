import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectHub, eventLines, FollowedRecord, followHub, hubBase, hubInvitation, hubKey, hubName, pastedInvitation, retryDelay, SAY_AWAY_MS, type Connection, type Line } from "./hub-client";

const entry = (id: string, more: Record<string, unknown> = {}): Line => ({ type: "entry", record: "a", entry: { id, at: "2026-12-22T10:00:00.000Z", kind: "message", from: "user", text: id, ...more } });
const hello = (resumed: boolean): Line => ({ type: "hello", record: "", contract: 5, project: "Shop", resumed });
const ready: Line = { type: "ready", record: "a" };
const ids = (record: FollowedRecord) => (record.page().entries as Array<{ id: string }>).map((each) => each.id);

describe("where a hub's page is", () => {
  it("is known from its address", () => {
    expect(hubBase({ pathname: "/p/shop/", search: "?page=record" })).toBe("/p/shop");
    expect(hubBase({ pathname: "/", search: "?page=projects" })).toBe("");
    expect(hubBase({ pathname: "/", search: "?page=record&program=x" })).toBeUndefined();
  });
  it("names the hub by its computer", () => {
    expect(hubName("mini.example.ts.net")).toBe("mini");
    expect(hubName("127.0.0.1")).toBe("The hub");
    expect(hubName("[::1]")).toBe("The hub");
  });
});

describe("a hub's lines", () => {
  it("are read whole, whatever pieces they come in", () => {
    const text = `data: ${JSON.stringify(hello(false))}\n\n: beat\n\ndata: {broken\n\ndata: ${JSON.stringify(entry("å"))}\n\n`;
    for (const size of [1, 7, text.length]) {
      const lines: Line[] = [];
      const take = eventLines((line) => lines.push(line));
      for (let at = 0; at < text.length; at += size) take(text.slice(at, at + size));
      expect(lines).toEqual([hello(false), entry("å")]);
    }
  });
});

describe("a record a page follows", () => {
  function first(): FollowedRecord {
    const record = new FollowedRecord("shop", "a");
    expect(record.take(hello(false))).toBeUndefined();
    for (const line of [{ type: "window", record: "a", more: true }, entry("1"), entry("2"), { type: "meta", record: "b", title: "Other" }] as Line[]) expect(record.take(line)).toBeUndefined();
    expect(record.ready).toBe(false);
    expect(record.take(ready)).toBe("draw");
    return record;
  }

  it("is drawn once what the host held has come, then at each change", () => {
    const record = first();
    expect(ids(record)).toEqual(["1", "2"]);
    expect(record.page()).toMatchObject({ project: "Shop", more: true });
    expect(record.last).toBe("2");
    expect(record.take(entry("3"))).toBe("draw");
    expect(ids(record)).toEqual(["1", "2", "3"]);
  });

  it("goes on with what it has when the connection comes back, and takes nothing twice", () => {
    const record = first();
    record.take(hello(true));
    record.take(entry("2"));
    record.take(entry("3"));
    // Until all has come the page stands as it was.
    expect(ids(record)).toEqual(["1", "2"]);
    record.take(ready);
    expect(ids(record)).toEqual(["1", "2", "3"]);
    expect(record.before).toBe("1");
  });

  it("drops a connection's half-told lines when it goes before they are all there", () => {
    const record = first();
    record.take(hello(true));
    record.take(entry("3"));
    record.take(hello(true));
    record.take(entry("3"));
    record.take(entry("4"));
    record.take(ready);
    expect(ids(record)).toEqual(["1", "2", "3", "4"]);
  });

  it("starts over when the host says its place is gone", () => {
    const record = first();
    for (const line of [hello(false), entry("8"), entry("9"), ready]) record.take(line);
    expect(ids(record)).toEqual(["8", "9"]);
  });

  it("starts over when the user purged some of it, and holds none of it meanwhile", () => {
    const record = first();
    expect(record.take(entry("4", { kind: "purged", deleted: "3" }))).toBe("over");
    expect(record.last).toBeUndefined();
    expect(JSON.stringify(record.kept())).not.toContain('"id":"1"');
  });

  it("takes older entries only for the place it asked from", () => {
    const record = first();
    record.earlier("other", [{ id: "x", at: "t", kind: "post", text: "x" }], false);
    expect(ids(record)).toEqual(["1", "2"]);
    record.earlier("1", [{ id: "0", at: "2026-12-22T09:00:00.000Z", kind: "message", from: "user", text: "0" }], false);
    expect(ids(record)).toEqual(["0", "1", "2"]);
    expect(record.before).toBeUndefined();
  });

  it("opens again from what it kept", () => {
    const record = first();
    const again = new FollowedRecord("shop", "a");
    for (const line of JSON.parse(JSON.stringify(record.kept())) as Line[]) again.take(line);
    expect(again.ready).toBe(true);
    expect(again.page()).toEqual(record.page());
    expect(again.last).toBe("2");
  });
});

describe("following a hub", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const answer = (lines: Line[], hold = false) => new Response(new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(line)}\n\n`));
      if (!hold) controller.close();
    },
  }), { status: 200 });

  it("connects again where it was, and says it is away only after a while", async () => {
    const states: Connection[] = [];
    const asked: string[] = [];
    const answers = [() => answer([entry("1")]), () => Promise.reject(new Error("no network")), () => Promise.reject(new Error("no network")), () => Promise.reject(new Error("no network")), () => Promise.reject(new Error("no network")), () => answer([entry("2")], true)];
    let last = "none";
    const following = followHub({
      address: () => `/events?after=${last}`, key: () => "id.secret",
      take: (line) => { last = (line.entry as { id: string }).id; },
      state: (state) => { if (states.at(-1) !== state) states.push(state); },
      fetcher: (async (at: string, init: RequestInit) => { asked.push(at); expect(init.headers).toEqual({ Authorization: "Bearer id.secret" }); return answers.shift()!(); }) as unknown as typeof fetch,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(states).toEqual(["on"]);
    await vi.advanceTimersByTimeAsync(SAY_AWAY_MS);
    expect(states).toEqual(["on", "away"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(states).toEqual(["on", "away", "on"]);
    expect(asked[0]).toBe("/events?after=none");
    expect(asked.slice(1).every((at) => at === "/events?after=1")).toBe(true);
    expect(last).toBe("2");
    following.stop();
  });

  it("stops asking when its key was taken back", async () => {
    const states: Connection[] = [];
    let asked = 0;
    followHub({ address: () => "/events", key: () => "x", take: () => {}, state: (state) => states.push(state), fetcher: (async () => { asked += 1; return new Response("", { status: 401 }); }) as unknown as typeof fetch });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(states).toEqual(["refused"]);
    expect(asked).toBe(1);
  });

  it("drops a connection that has gone silent", async () => {
    let asked = 0;
    const following = followHub({ address: () => "/events", key: () => "x", take: () => {}, state: () => {}, fetcher: ((_at: string, { signal }: RequestInit) => {
      asked += 1;
      return Promise.resolve(new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": beat\n\n")); signal!.addEventListener("abort", () => controller.error(new Error("aborted"))); } })));
    }) as unknown as typeof fetch });
    await vi.advanceTimersByTimeAsync(39_000);
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(asked).toBe(2);
    following.stop();
  });

  it("keeps the connection it has just asked for as the page has loaded", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    try {
      const signals: AbortSignal[] = [];
      const following = followHub({ address: () => "/events", key: () => "x", take: () => {}, state: () => {}, fetcher: ((_at: string, { signal }: RequestInit) => {
        signals.push(signal!);
        return Promise.resolve(new Response(new ReadableStream({ start(controller) { signal!.addEventListener("abort", () => controller.error(new Error("aborted"))); } })));
      }) as unknown as typeof fetch });
      // A browser tells of `pageshow` on every page, right after it has loaded.
      page.dispatchEvent(new Event("pageshow"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(signals.map((signal) => signal.aborted)).toEqual([false]);
      following.stop();
    } finally { vi.unstubAllGlobals(); }
  });

  it("asks at once for a new connection when the page is back after a silence", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    try {
      let asked = 0;
      const following = followHub({ address: () => "/events", key: () => "x", take: () => {}, state: () => {}, fetcher: ((_at: string, { signal }: RequestInit) => {
        asked += 1;
        return Promise.resolve(new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": beat\n\n")); signal!.addEventListener("abort", () => controller.error(new Error("aborted"))); } })));
      }) as unknown as typeof fetch });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(asked).toBe(1);
      page.dispatchEvent(new Event("pageshow"));
      await vi.advanceTimersByTimeAsync(600);
      expect(asked).toBe(2);
      following.stop();
    } finally { vi.unstubAllGlobals(); }
  });

  it("waits longer between tries, never more than about ten seconds", () => {
    expect(retryDelay(0, 0.5)).toBe(400);
    expect(retryDelay(3, 0.5)).toBe(3200);
    for (const tries of [5, 50]) expect(retryDelay(tries, 1)).toBeLessThanOrEqual(12_500);
  });
});

describe("a link opened in a browser", () => {
  const kept = new Map<string, string>();
  beforeEach(() => {
    kept.clear();
    vi.stubGlobal("localStorage", { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => { kept.set(name, value); } });
    vi.stubGlobal("location", { hostname: "mini.example.ts.net", hash: "#pair=a.b" });
  });
  afterEach(() => vi.unstubAllGlobals());
  const answering = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("gives the browser a key of its own, which no address carries", async () => {
    const fetcher = answering(200, { key: "id.secret", name: "Phone" });
    expect(hubInvitation()).toBe("a.b");
    expect(await connectHub(hubInvitation()!, fetcher)).toBeUndefined();
    expect(vi.mocked(fetcher).mock.calls[0]).toMatchObject(["/api/pair", { body: expect.stringMatching(/^\{"invitation":"a\.b","device":"[^"]+"\}$/) }]);
    expect(hubKey()).toBe("id.secret");
  });

  it("says why it does not work, and offers another try only when one can help", async () => {
    expect(await connectHub("a.b", answering(403, { message: "This link has been used." }))).toEqual({ text: "This link has been used. Make a new one on that computer.", again: false });
    expect(await connectHub("a.b", vi.fn(async () => { throw new TypeError("Load failed"); }) as unknown as typeof fetch)).toEqual({ text: "mini does not answer.", again: true });
    expect(hubKey()).toBeNull();
  });
});

describe("a link pasted in an app on a Home Screen", () => {
  it("is taken whole or by its end, and only when it is this hub's", () => {
    const host = "mini.example.ts.net:7717";
    for (const text of ["http://mini.example.ts.net:7717/?page=projects#pair=a1.b-2_c", "  #pair=a1.b-2_c\n", "pair=a1.b-2_c", "a1.b-2_c"]) expect(pastedInvitation(text, host)).toEqual({ invitation: "a1.b-2_c" });
    expect(pastedInvitation("https://laptop.example.ts.net/?page=projects#pair=a.b", host)).toEqual({ wrong: "This link is for laptop.example.ts.net, and this is mini.example.ts.net:7717." });
    for (const text of ["http://mini.example.ts.net:7717/?page=projects", "hello there", "http://"]) expect(pastedInvitation(text, host)).toEqual({ wrong: "This is not a link to connect a device with." });
  });
});

describe("a page the hub does not have", () => {
  it("says so with the hub's words, and comes when the hub has it", async () => {
    vi.useFakeTimers();
    try {
      let has = false;
      const states: Array<[Connection, string | undefined]> = [];
      const fetcher = vi.fn(async () => (has
        ? new Response(new ReadableStream({ start: (stream) => { stream.enqueue(new TextEncoder().encode('data: {"type":"ready"}\n\n')); } }))
        : new Response(JSON.stringify({ ok: false, error: { code: "unknownRecord", message: "The project has no such thread." } }), { status: 404 }))) as unknown as typeof fetch;
      const following = followHub({ address: () => "/x", key: () => "k", take: () => {}, state: (state, why) => states.push([state, why]), fetcher });
      await vi.advanceTimersByTimeAsync(5000);
      expect(states).toEqual([["gone", "The project has no such thread."]]);
      has = true;
      await vi.advanceTimersByTimeAsync(6000);
      expect(states.at(-1)![0]).toBe("on");
      following.stop();
    } finally { vi.useRealTimers(); }
  });
});
