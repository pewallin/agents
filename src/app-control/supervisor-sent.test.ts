import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queueNames, readQueued } from "./messages.js";
import { readJSON } from "./program.js";
import { ENTER_AGAIN_MS, followSentLines } from "./supervisor-sent.js";
import type { SupervisorTick } from "./supervisor-tick.js";
import { recordDir } from "./record.js";
import { keepSent, MAX_TRIES, sentLines, takenMs } from "./taken.js";
import type { PaneRecord, QueuedMessage, TrackedWorker } from "./types.js";

const LEAD = "lead-uuid";
const PANE = "%999999";
const LINE = '<agents-event kind="message">Go on</agents-event>';

describe("what becomes of a line given to an agent", () => {
  let program: string;
  let workers: Map<string, TrackedWorker>;
  let record: PaneRecord;

  beforeEach(() => {
    program = fs.mkdtempSync(path.join(os.tmpdir(), "sent-"));
    workers = new Map([["w-uuid", { status: "idle" }]]);
    record = {
      paneID: PANE, sessionName: "", sessionID: "", windowID: "", windowName: "", uuid: "w-uuid", parent: LEAD, task: "till", role: "worker", program,
      reportState: "progress", reportAt: 0, tabOf: "", currentCommand: "cat", inMode: false, dead: false, panePid: 0, title: "The till",
    };
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    // A tmux that says yes and notes what it was asked: none of these panes is a real one.
    const bin = path.join(program, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\necho "$@" >> '${program}/tmux.log'\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(program, { recursive: true, force: true });
  });

  function give({ age = 1000, tries = 0, uuid = "w-uuid", fresh, mark, typist }: { age?: number; tries?: number; uuid?: string; fresh?: boolean; mark?: string; typist?: number } = {}) {
    const entry = { id: "m-1", text: "Go on" } as QueuedMessage;
    fs.mkdirSync(path.join(program, ".run", "messages"), { recursive: true });
    fs.writeFileSync(path.join(program, ".run", "messages", "m-1.json"), JSON.stringify({ id: "m-1", state: "delivered" }));
    keepSent(program, uuid, { paneID: PANE, fresh, mark, typist, queued: [{ name: "1-m-1.txt", entry, tries }] }, Date.now() - age);
  }
  const tick = (status: string | undefined, { text = "", records = [record] }: { text?: string; records?: PaneRecord[] } = {}) => followSentLines({
    program, now: Date.now(), records, programWorkers: [record], statuses: new Map(), statusOf: () => status, panes: new Map([[PANE, { text }]]), workers, notified: {}, notifiedChanged: false,
  } satisfies SupervisorTick);
  const state = () => readJSON<{ state?: string }>(path.join(program, ".run", "messages", "m-1.json"), {}).state;
  const queued = (uuid: string) => queueNames(program, uuid, ".txt").map(name => readQueued(path.join(program, ".queue", uuid, name))?.text || "");
  const asked = () => { try { return fs.readFileSync(path.join(program, "tmux.log"), "utf8"); } catch { return ""; } };

  it("is begun once its agent works, and followed no more", async () => {
    give();
    expect(await tick("working")).toBe(1);
    expect(state()).toBe("begun");
    expect(sentLines(program)).toEqual([]);
    expect(await tick("working")).toBe(0);
  });

  it("is not given again when its agent went with it in its session, which the next one goes on in", async () => {
    const mark = "20261201T080434-ab12.md";
    fs.mkdirSync(recordDir(program, "till"), { recursive: true });
    fs.writeFileSync(path.join(recordDir(program, "till"), "runs.jsonl"), `${JSON.stringify({ id: "r1", uuid: "w-uuid", startedAt: "2026-12-01T12:00:00Z" })}\n`);
    const states = path.join(program, "states");
    fs.mkdirSync(states);
    vi.stubEnv("AGENTS_STATE_DIR", states);
    fs.writeFileSync(path.join(states, `claude-${PANE}.json`), JSON.stringify({ state: "working", agent: "claude", externalSessionId: "s-1234" }));
    const session = path.join(program, "session.jsonl");
    fs.writeFileSync(path.join(program, "bin", "agents"), `#!/bin/sh\necho '{"file":"${session}"}'\n`, { mode: 0o755 });
    vi.stubEnv("AGENTS_APP_AGENTS_BIN", path.join(program, "bin", "agents"));
    fs.writeFileSync(session, "an earlier turn\n");
    give({ mark });
    await tick(undefined, { records: [] });
    expect(queued("w-uuid")).toEqual(["Go on"]);
    fs.rmSync(path.join(program, ".queue"), { recursive: true });
    fs.appendFileSync(session, `read messages/${mark}\n`);
    give({ mark });
    await tick(undefined, { records: [] });
    expect(queued("w-uuid")).toEqual([]);
    expect(state()).toBe("begun");
  });

  it("is undelivered when its pane went and no record has it", async () => {
    give();
    await tick(undefined, { records: [] });
    expect(state()).toBe("undelivered");
    expect(sentLines(program)).toEqual([]);
  });

  it("gets its Enter once more while it still lies in the prompt, and only once", async () => {
    give({ age: ENTER_AGAIN_MS - 2000 });
    await tick("idle", { text: LINE });
    expect(asked()).not.toContain("send-keys");
    fs.rmSync(path.join(program, ".run", "sent"), { recursive: true });
    give({ age: ENTER_AGAIN_MS + 1000 });
    await tick("idle", { text: LINE });
    await tick("idle", { text: LINE });
    expect(asked().match(/send-keys/g)).toHaveLength(1);
    expect(sentLines(program)).toHaveLength(1);
  });

  it("goes back to the queue when its agent refused it, until it was tried enough", async () => {
    // Typed while the TUI was starting: it shows nowhere.
    give({ age: 20_000, fresh: true, mark: "20261201T080434-ab12.md" });
    await tick("idle", { text: "Welcome" });
    expect(state()).toBe("queued");
    expect(queued("w-uuid")).toEqual(["Go on"]);
    expect(queued(LEAD)).toEqual([]);
    give({ age: 20_000, fresh: true, mark: "20261201T080434-ab12.md", tries: MAX_TRIES });
    await tick("idle", { text: "Welcome" });
    expect(state()).toBe("notTaken");
    expect(queued(LEAD)).toHaveLength(1);
  });

  it("is given again when whoever typed it died before it was in, whatever its agent does", async () => {
    const mark = "20261201T080434-ab12.md";
    // The one that types it lives: it is left to it.
    give({ age: 20_000, mark, typist: process.ppid });
    await tick("idle");
    expect(sentLines(program)).toHaveLength(1);
    fs.rmSync(path.join(program, ".run", "sent"), { recursive: true });
    // Gone (no process has this pid), and the agent works on something else.
    give({ age: 1000, mark, typist: 2 ** 30 });
    await tick("working");
    expect(queued("w-uuid")).toEqual([]);
    fs.rmSync(path.join(program, ".run", "sent"), { recursive: true });
    give({ age: 7000, mark, typist: 2 ** 30 });
    await tick("working");
    expect(queued("w-uuid")).toEqual(["Go on"]);
    expect(sentLines(program)).toEqual([]);
  });

  it("is not given twice when whoever typed it died after it was in", async () => {
    const mark = "20261201T080434-ab12.md";
    give({ age: 7000, mark, typist: 2 ** 30 });
    await tick("idle", { text: `> <agents-event kind="message">Go on · read /p/messages/${mark}</agents-event>` });
    expect(queued("w-uuid")).toEqual([]);
    await tick("working", { text: "a long answer" });
    expect(state()).toBe("begun");
    expect(queued("w-uuid")).toEqual([]);
  });

  it("nobody began on is told of: a thread's to its coordinator, a coordinator's to the user", async () => {
    give({ age: takenMs() + 1000 });
    await tick("idle");
    expect(state()).toBe("notTaken");
    expect(queued(LEAD)).toHaveLength(1);
    expect(workers.get("w-uuid")?.notTakenAt).toBeGreaterThan(0);
    give({ age: takenMs() + 1000, uuid: LEAD });
    await tick("idle", { records: [{ ...record, uuid: LEAD, role: "coordinator", task: "", parent: "" }] });
    expect(asked()).toContain("@agents_notify");
    expect(queued(LEAD)).toHaveLength(1);
  });

  it("is let go of when the coordinator's pane closes in the middle of its look, and the next is followed", async () => {
    fs.writeFileSync(path.join(program, "bin", "tmux"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    give({ age: takenMs() + 1000, uuid: LEAD });
    give();
    expect(await tick("idle", { records: [{ ...record, uuid: LEAD, role: "coordinator", task: "", parent: "" }, record] })).toBe(2);
    expect(sentLines(program).map(line => line.uuid)).toEqual(["w-uuid"]);
  });
});
