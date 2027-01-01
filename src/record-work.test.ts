import { describe, expect, it } from "vitest";
import { inTime, NO_AGENT_MS, workUnderWay, type WorkEntry } from "./record-work.js";

const at = (seconds: number) => new Date(Date.parse("2026-12-17T10:00:00.000Z") + seconds * 1000).toISOString();
const ms = (seconds: number) => Date.parse(at(seconds));
const start = (seconds: number, run = "r1", woke = false): WorkEntry => ({ kind: "turn", phase: "start", run, at: at(seconds), ...(woke ? { woke } : {}) });
const end = (seconds: number, run = "r1", outcome = "ok"): WorkEntry => ({ kind: "turn", phase: "end", run, outcome, at: at(seconds) } as WorkEntry);
const message = (seconds: number, extra: Partial<WorkEntry> = {}): WorkEntry => ({ kind: "message", text: "Gör så här", at: at(seconds), ...extra });
const live = [{ id: "r1" }];

describe("work under way on a record", () => {
  it("is a turn that began and has not ended, in a subagent that runs", () => {
    expect(workUnderWay([message(0), start(1)], live, ms(60))).toEqual({ working: true, turn: "r1" });
    expect(workUnderWay([message(0), start(1), end(30)], live, ms(60))).toEqual({ working: false });
  });

  it("is a new thread whose agent starts on its brief, until its first turn or a minute without one", () => {
    const started = [{ id: "r1", startedAt: at(0) }];
    expect(workUnderWay([], started, ms(5))).toEqual({ working: true, until: ms(60) });
    expect(workUnderWay([], started, ms(61))).toEqual({ working: false });
    expect(workUnderWay([], [{ id: "r1", startedAt: at(0), endedAt: at(3) }], ms(5))).toEqual({ working: false });
    // One that has said something and waits for the user starts nothing.
    expect(workUnderWay([{ kind: "post", at: at(1) }], started, ms(5))).toEqual({ working: false });
    expect(workUnderWay([], undefined, ms(5))).toEqual({ working: false });
  });

  it("is over when the turn's subagent ended, whether or not its end was written", () => {
    // Its window closed or it rested mid-turn: the page showed nothing working, the row spun on.
    expect(workUnderWay([message(0), start(1)], [{ id: "r1", endedAt: at(40) }], ms(60))).toEqual({ working: false });
  });

  it("is no agent's message that waits with its record for a usage limit to open again, but the user's own is", () => {
    const waits: WorkEntry = { kind: "notice", notice: "n1", reason: "resume", at: at(31) };
    const stopped = [message(0), start(1), end(30, "r1", "failed"), waits];
    expect(workUnderWay([...stopped, message(40, { from: "coordinator" })], live, ms(41))).toEqual({ working: false, stale: "resume" });
    expect(workUnderWay([...stopped, message(40, { from: "user" })], live, ms(41))).toMatchObject({ working: true });
    // It went on: the message is work again.
    expect(workUnderWay([...stopped, message(40, { from: "coordinator" }), { ...waits, ended: true, at: at(50) }], live, ms(51))).toMatchObject({ working: true });
  });

  it("waits for nothing on a message sent only for knowing", () => {
    expect(workUnderWay([message(0), start(1), end(30), message(40, { from: "agent", rides: true })], live, ms(41))).toEqual({ working: false });
  });

  it("takes no message steered into the turn as one waiting after it", () => {
    // Peter, 2026-12-17: ⌥⏎ into a turn, the turn ended, and the row said Working until the next turn.
    const entries = [message(0), start(1), message(10, { steer: true }), end(30)];
    expect(workUnderWay(entries, live, ms(31))).toEqual({ working: false });
    expect(workUnderWay(entries, live, ms(3600))).toEqual({ working: false });
  });

  it("takes an answer given while the turn that asks runs into that turn", () => {
    const entries: WorkEntry[] = [message(0), start(1), { kind: "answer", text: "SQLite", at: at(10) }, end(30)];
    expect(workUnderWay(entries, live, ms(31)).working).toBe(false);
  });

  it("lets a message written while a turn ran wait for a while after it, then counts it taken", () => {
    const entries = [message(0), start(1), message(10), end(30)];
    expect(workUnderWay(entries, live, ms(31))).toEqual({ working: true, waitsSince: at(30), until: ms(30) + NO_AGENT_MS });
    expect(workUnderWay(entries, live, ms(30) + NO_AGENT_MS)).toEqual({ working: false, stale: "taken" });
    // The turn that starts on it in time is its own.
    expect(workUnderWay([...entries, start(35)], live, ms(3600))).toEqual({ working: true, turn: "r1" });
  });

  it("waits behind a turn under way, and waits on after it while its subagent runs", () => {
    expect(workUnderWay([message(0), start(1), message(10)], live, ms(20))).toEqual({ working: true, turn: "r1", stale: "behind" });
    expect(workUnderWay([message(0), start(1), end(5), message(10)], live, ms(3600))).toEqual({ working: true, waitsSince: at(10) });
  });

  it("stops waiting when no subagent runs for it, or its agent said it has not begun on it", () => {
    const entries = [message(0), start(1), end(5), message(10)];
    const rested = [{ id: "r1", endedAt: at(6) }];
    expect(workUnderWay(entries, rested, ms(12))).toEqual({ working: true, waitsSince: at(10), until: ms(10) + NO_AGENT_MS });
    expect(workUnderWay(entries, rested, ms(10) + NO_AGENT_MS)).toEqual({ working: false, stale: "no-agent" });
    const unbegun: WorkEntry = { kind: "notice", notice: "n1", reason: "unbegun", run: "r1", at: at(40) };
    expect(workUnderWay([...entries, unbegun], live, ms(41))).toEqual({ working: false, stale: "unbegun" });
    expect(workUnderWay([...entries, unbegun, { kind: "notice", notice: "n1", reason: "unbegun", ended: true, at: at(50) }], live, ms(51)).working).toBe(true);
  });

  it("waits on nothing written before it was resolved, and on what is written after", () => {
    const resolved: WorkEntry = { kind: "resolved", at: at(20) };
    expect(workUnderWay([message(0), resolved], [], ms(3600))).toEqual({ working: false });
    expect(workUnderWay([message(0), resolved, message(30)], live, ms(31))).toEqual({ working: true, waitsSince: at(30) });
  });

  it("does not wait on a message whose start failed", () => {
    expect(workUnderWay([message(0), end(2, "r1", "failed")], live, ms(3)).working).toBe(false);
  });

  it("lets a message wait beside a turn a wake began, which is not its own", () => {
    expect(workUnderWay([start(0, "r1", true), message(5)], live, ms(6))).toEqual({ working: true, turn: "r1", waitsSince: at(5) });
  });

  it("knows no subagent as ended while its runs are not known", () => {
    expect(workUnderWay([message(0), start(1)], undefined, ms(3600)).working).toBe(true);
    expect(workUnderWay([message(0)], undefined, ms(3600)).working).toBe(true);
  });
});

describe("a record another computer wrote in later", () => {
  const e = (id: string, kind: string, at: string, more: Partial<WorkEntry> = {}): WorkEntry => ({ id, kind, at: `2026-12-22T${at}.000Z`, ...more });
  const message = e("m", "message", "10:00:00", { from: "user" });
  const elsewhere = [{ id: "r", on: "Laptop" }];
  const turn = [e("s", "turn", "09:58:00", { phase: "start", run: "r" }), e("p", "post", "09:59:00"), e("t", "turn", "09:59:30", { phase: "end", run: "r" })];

  it("is read in the order things happened: a turn that was over is not the message's", () => {
    const after = e("s2", "turn", "10:05:00", { phase: "start", run: "r" });
    expect(inTime([message, ...turn, after], elsewhere).map((entry) => entry.id)).toEqual(["s", "p", "t", "m", "s2"]);
    expect(workUnderWay([message, ...turn], elsewhere, Date.parse("2026-12-22T10:00:05Z"))).toMatchObject({ working: true, waitsSince: message.at });
  });

  it("is left as it is otherwise, also where the clocks differ a little", () => {
    const plain = [...turn, message, e("s2", "turn", "09:59:59", { phase: "start", run: "r" })];
    expect(inTime(plain, elsewhere)).toBe(plain);
    // One whose runs were all on this computer is not looked through at all.
    const late = [message, ...turn];
    expect(inTime(late, [{ id: "r" }])).toBe(late);
    expect(inTime(late, undefined)).toBe(late);
  });
});
