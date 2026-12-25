// A runner's connection to a hub (docs/runner.md): made from here, so this computer opens no port
// and needs no address, held for as long as it can be, and made again when it is lost. What happens
// here meanwhile waits in the working copy and goes once it is back.
import { createReadStream, createWriteStream, mkdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { carried, CLOCK_HEADER, CLOCK_MS, HERE_MS, RUNNER_PROTOCOL, SILENT_MS, type Down, type Up } from "./carry.js";
import type { WorkingCopy } from "./copy.js";
import { asking, PROOF_HEADER } from "./proof.js";
import { dialled } from "../hub/address.js";

/** How long to wait before the next try, by how many failed in a row. */
export const RETRY_MS = [500, 1000, 2000, 5000, 10_000, 15_000];
const LOOK_MS = 300;
const LARGEST_LINE = 64 * 1024 * 1024;

/** The hub does not know this runner's key any more: trying again changes nothing. */
export class KeyRefused extends Error {}

/** A file bigger than any that is sent in a thread. */

/** Ends what makes no progress for `ms`, however long it may take in all: `moved` says it did. */
function progress(ms: number, over?: AbortSignal): { signal: AbortSignal; moved: () => void; end: () => void } {
  const own = new AbortController();
  const stop = () => own.abort(new Error("it went silent"));
  let timer = setTimeout(stop, ms);
  return {
    signal: over ? AbortSignal.any([over, own.signal]) : own.signal,
    moved: () => { clearTimeout(timer); timer = setTimeout(stop, ms); },
    end: () => clearTimeout(timer),
  };
}

/** `work`, or the signal's reason as soon as it is ended. Never left to `fetch` alone: Node forgets
 *  the signal of a request it has collected, and a body being read then goes on after the end, so a
 *  connection that was over was held for good and nothing crossed any more. */
export async function orEnded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let ended = () => {};
  const end = new Promise<never>((_resolve, reject) => {
    ended = () => reject(signal.reason instanceof Error ? signal.reason : new Error("ended"));
    if (signal.aborted) ended(); else signal.addEventListener("abort", ended, { once: true });
  });
  work.catch(() => { /* told by the race, or too late */ });
  try { return await Promise.race([end, work]); } finally { signal.removeEventListener("abort", ended); }
}

/** What a body says, piece by piece, until it or the signal ends. */
export async function* pieces(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await orEnded(reader.read(), signal);
      if (done) return;
      yield value;
    }
  } finally {
    // Its socket goes with it.
    void reader.cancel().catch(() => { /* gone already */ });
  }
}

export type State = "connected" | "lost";

export interface HubAddress { /** `<hub>/p/<project>` */ at: string; key: string }

export class Connection {
  private stopped = false;
  private stream: AbortController | undefined;
  private wake: (() => void) | undefined;
  /** When the hub was last told anything. */
  private toldAt = 0;

  constructor(private readonly hub: HubAddress, private readonly copy: WorkingCopy, private readonly said: (state: State, why?: string) => void, private readonly times: { retry: number[]; silent: number; good: number } = { retry: RETRY_MS, silent: SILENT_MS, good: HERE_MS }) {}

  stop(): void { this.stopped = true; this.stream?.abort(); this.wake?.(); }

  /** Holds the connection until it is stopped, or its key is refused. */
  async hold(): Promise<void> {
    const look = setInterval(() => { try { this.copy.gather(); } catch { /* the next look */ } }, LOOK_MS);
    try {
      let failed = 0;
      let told: State | undefined;
      while (!this.stopped) {
        let since = Infinity;
        try {
          await this.once(() => { since = Date.now(); if (told !== "connected") this.said("connected"); told = "connected"; });
        } catch (error) {
          if (error instanceof KeyRefused) throw error;
          if (told !== "lost" && !this.stopped) this.said("lost", reason(error));
          told = "lost";
        }
        if (this.stopped) return;
        // One that held for a while was a good one; one lost at once (another computer has this key
        // too, a file that never comes whole) is tried ever more seldom, as if nothing answered.
        if (Date.now() - since > this.times.good) failed = 0;
        const wait = this.times.retry[Math.min(failed++, this.times.retry.length - 1)];
        // Not all at once when a hub is back: several runners lost it at the same moment.
        await new Promise<void>((resolve) => { this.wake = resolve; setTimeout(resolve, wait * (0.8 + Math.random() * 0.4)); });
      }
    } finally {
      clearInterval(look);
    }
  }

  /** One connection, from its start to its end. */
  private async once(connected: () => void): Promise<void> {
    const stream = new AbortController();
    this.stream = stream;
    let heard = Date.now();
    const watch = setInterval(() => { if (Date.now() - heard > this.times.silent) stream.abort(new Error("it went silent")); }, Math.min(1000, this.times.silent / 4));
    try {
      const response = await orEnded(this.ask("POST", "work", { body: JSON.stringify({ protocol: RUNNER_PROTOCOL, have: this.copy.have() }), signal: stream.signal }), stream.signal);
      connected();
      const sending = this.send(stream).catch((error) => { stream.abort(error); throw error; });
      sending.catch(() => { /* told below */ });
      let rest = "";
      const words = new TextDecoder();
      for await (const chunk of pieces(response.body as ReadableStream<Uint8Array>, stream.signal)) {
        heard = Date.now();
        if (rest.length > LARGEST_LINE) throw new Error("the hub said something endless");
        const events = (rest + words.decode(chunk, { stream: true })).split("\n\n");
        rest = events.pop() ?? "";
        for (const event of events) if (event.startsWith("data: ")) void this.copy.apply(JSON.parse(event.slice(6)) as Down, stream);
      }
      stream.abort(new Error("the hub ended it"));
      await sending;
      throw new Error("the hub ended it");
    } catch (error) {
      throw stream.signal.aborted && stream.signal.reason instanceof Error ? stream.signal.reason : error;
    } finally {
      clearInterval(watch);
      stream.abort();
    }
  }

  /** Sends what happens here, as it happens, while the connection holds. */
  private async send(stream: AbortController): Promise<void> {
    await this.tell([{ type: "place", record: "", folder: homely(this.copy.places.folder), ...(this.copy.onlyNo ? { onlyNo: true } : {}) }], stream.signal);
    while (!stream.signal.aborted) {
      const bundle = this.copy.up();
      if (bundle) {
        for (const { record, file } of bundle.uploads) await this.upload(record, file, stream.signal);
        await this.tell(bundle.lines, stream.signal);
        bundle.done();
        continue;
      }
      if (Date.now() - this.toldAt > HERE_MS) await this.tell([{ type: "here" }], stream.signal);
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
    }
  }

  private async tell(lines: Up[], signal: AbortSignal): Promise<void> {
    const going = progress(this.times.silent, signal);
    try {
      await orEnded(this.ask("POST", "up", { body: JSON.stringify({ behind: this.copy.behind, lines }), signal: going.signal }).then((response) => response.arrayBuffer()), going.signal);
    } finally { going.end(); }
    this.toldAt = Date.now();
  }

  private async upload(record: string, file: string, signal: AbortSignal): Promise<void> {
    const going = progress(this.times.silent, signal);
    const body = Readable.toWeb(createReadStream(file).on("data", going.moved)) as ReadableStream;
    try {
      await orEnded(this.ask("PUT", `file?${new URLSearchParams({ record, path: carried(file, this.copy.places) })}`, { body, signal: going.signal }).then((response) => response.arrayBuffer()), going.signal);
    } finally { going.end(); }
  }

  private async ask(method: string, name: string, options: { body?: string | ReadableStream; signal: AbortSignal }): Promise<Response> {
    const asked = Date.now();
    const response = await askHub(this.hub, method, name, options);
    const now = Date.now();
    const hubs = Number(response.headers.get(CLOCK_HEADER));
    // By an answer that came quickly: a slow one (a big file) says little of the hub's clock.
    if (hubs > 0 && now - asked < CLOCK_MS) this.copy.behind = Math.round(hubs - (asked + now) / 2);
    return response;
  }
}

async function askHub({ at, key }: HubAddress, method: string, name: string, { body, signal, orNone }: { body?: string | ReadableStream; signal: AbortSignal; /** Answers a 404 as it is. */ orNone?: boolean }): Promise<Response> {
  // Each over a connection of its own: one kept from before the network went (a computer that slept,
  // another Wi-Fi) looks whole and carries nothing, and what is sent over it waits for minutes.
  const url = new URL(`${at}/api/runner/${name}`);
  const { authorization, proven } = asking(key, method, `${url.pathname}${url.search}`);
  const response = await fetch(await dialled(url), { method, headers: { Authorization: authorization, Connection: "close" }, signal, redirect: "error", ...(body === undefined ? {} : { body }), ...(typeof body === "object" ? { duplex: "half" } : {}) } as RequestInit);
  // Not the hub: nothing it says is taken, not that the key was taken back either.
  if (!proven(response.headers.get(PROOF_HEADER))) {
    await response.body?.cancel();
    throw new Error("what answers there is not the hub");
  }
  if (response.ok) return response;
  // Its version is not this one's: it says which to update.
  const old = response.status === 409 ? (await response.json().catch(() => ({})) as { message?: string }).message : undefined;
  if (old) throw new Error(old);
  await response.body?.cancel();
  if (orNone && response.status === 404) return response;
  if (response.status === 401 || response.status === 403) throw new KeyRefused("The hub no longer takes this runner's key.");
  throw new Error(response.status === 404 ? "the hub does not serve the project now" : `the hub answered ${response.status}`);
}

/** Fetches a file sent in a thread from the hub into this computer's copy of the project. One the
 *  hub does not have is passed over: the message names it, and its agent says that it is not there.
 *  Whatever its size, as the user attaches it: it goes to the disk as it comes. */
export async function fetchFile(hub: HubAddress, record: string, name: string, target: string, over?: AbortSignal, silent = SILENT_MS): Promise<void> {
  const going = progress(silent, over);
  try { await fetchInto(hub, record, name, target, going); } finally { going.end(); }
}

async function fetchInto(hub: HubAddress, record: string, name: string, target: string, { signal, moved }: ReturnType<typeof progress>): Promise<void> {
  const response = await orEnded(askHub(hub, "GET", `file?${new URLSearchParams({ record, path: name })}`, { signal, orNone: true }), signal);
  if (!response.ok) return;
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    const measured = new Transform({ transform(chunk: Buffer, _encoding, done) { moved(); done(null, chunk); } });
    await pipeline(pieces(response.body as ReadableStream<Uint8Array>, signal), measured, createWriteStream(temporary, { mode: 0o600 }), { signal });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** A folder as a person writes it: ~ for their home. */
function homely(folder: string): string {
  const below = path.relative(homedir(), folder);
  return !below ? "~" : below.startsWith("..") || path.isAbsolute(below) ? folder : path.join("~", below);
}

/** Why a connection was lost, in a few words: fetch says it in its cause. */
function reason(error: unknown): string {
  const cause = (error as { cause?: { code?: string } })?.cause?.code ?? (error as { code?: string })?.code;
  if (cause === "ECONNREFUSED" || cause === "ConnectionRefused") return "nothing answers there";
  if (cause === "ENOTFOUND" || cause === "EAI_AGAIN") return "its address is not known here now";
  return error instanceof Error && !["fetch failed", "terminated"].includes(error.message) ? error.message : "the network went";
}

