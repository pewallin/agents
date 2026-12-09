// @ts-nocheck
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { activityLine, awaitAnswer, pendingAsk, readActivityLog, settledResponse, stillPending, takeWaitSeconds } from "./consent.js";
import { parseCommand } from "./command.js";

const asked = { id: "cli-1", ok: true, result: { pending: { id: "ask-1a2b3c4d", line: "Codex wants to close vim · beryl", detail: "agents app pane close --pane local:%5", choices: ["Allow", "Always Allow", "Deny"] } } };

// A clock that a nap moves on, and the answers the app gives in turn.
function rig(answers) {
  let clock = 0;
  const reads = [];
  return {
    reads,
    now: () => clock,
    nap: async (ms) => { clock += ms; },
    read: async (_socket, _token, id) => { reads.push(id); return answers.length > 1 ? answers.shift() : answers[0]; },
  };
}

describe("an agent's command that asks the user first", () => {
  it("waits 50 seconds by default, --wait otherwise, and keeps --wait from the app", () => {
    expect(takeWaitSeconds({})).toBe(50);
    const params = { pane: "local:%5", wait: "0" };
    expect(takeWaitSeconds(params)).toBe(0);
    expect(params).toEqual({ pane: "local:%5" });
  });

  it("knows a pending answer from one that ran", () => {
    expect(pendingAsk(asked)?.id).toBe("ask-1a2b3c4d");
    expect(pendingAsk({ id: "cli-1", ok: true, result: { output: "ok" } })).toBeUndefined();
    expect(pendingAsk({ id: "cli-1", ok: false, error: { code: "youOnly" } })).toBeUndefined();
  });

  it("goes on with the command's result once the user allowed it", async () => {
    const waiting = { ok: true, result: { id: "ask-1a2b3c4d", state: "waiting", line: "Codex wants to close vim · beryl" } };
    const allowed = { ok: true, result: { id: "ask-1a2b3c4d", state: "allowed", result: { accepted: true } } };
    const app = rig([waiting, waiting, allowed]);
    const answer = await awaitAnswer("sock", "token", asked, 50, app);
    expect(answer).toEqual({ id: "cli-1", ok: true, result: { accepted: true }, asked: { id: "ask-1a2b3c4d", answer: "allowed" } });
    expect(app.reads).toHaveLength(3);
  });

  it("fails with the app's words when the user denied it", async () => {
    const denied = { ok: true, result: { id: "ask-1a2b3c4d", state: "denied", error: { code: "denied", message: "The user denied it." } } };
    const answer = await awaitAnswer("sock", "token", asked, 50, rig([denied]));
    expect(answer.ok).toBe(false);
    expect(answer.error.code).toBe("denied");
  });

  it("says it is still pending, with the id, when nobody answered within the wait", async () => {
    const waiting = { ok: true, result: { id: "ask-1a2b3c4d", state: "waiting", line: "Codex wants to close vim · beryl" } };
    const app = rig([waiting]);
    const answer = await awaitAnswer("sock", "token", asked, 2, app);
    expect(answer.ok).toBe(true);
    expect(answer.result.pending).toEqual({ id: "ask-1a2b3c4d", line: "Codex wants to close vim · beryl" });
    expect(answer.note).toContain("agents app pending ask-1a2b3c4d");
    expect(app.reads.length).toBeLessThanOrEqual(5);
    // --wait 0: pending at once, without asking the app again.
    const now = rig([waiting]);
    expect((await awaitAnswer("sock", "token", asked, 0, now)).result.pending.id).toBe("ask-1a2b3c4d");
    expect(now.reads).toHaveLength(0);
  });

  it("passes a command that ran at once through untouched", async () => {
    const ran = { id: "cli-1", ok: true, result: { output: "ok" } };
    expect(await awaitAnswer("sock", "token", ran, 50, rig([]))).toBe(ran);
  });

  it("reads a lapsed ask as failed", () => {
    expect(settledResponse("cli-1", { id: "ask-1", state: "expired" }).error.code).toBe("expired");
    expect(settledResponse("cli-1", { id: "ask-1", state: "waiting" })).toBeUndefined();
    expect(stillPending("cli-1", { id: "ask-1", line: "x" }).result.pending.id).toBe("ask-1");
  });

  it("parses pending and activity", () => {
    expect(parseCommand(["pending", "ask-1a2b3c4d"])).toEqual({ kind: "pending", ask: "ask-1a2b3c4d", params: {} });
    expect(parseCommand(["pending", "ask-1a2b3c4d", "--wait", "20"]).params).toEqual({ wait: "20" });
    expect(parseCommand(["activity", "--json"])).toEqual({ kind: "activity", params: { json: true } });
    expect(parseCommand(["activity", "--limit", "5"])).toEqual({ kind: "activity", params: { json: false, limit: 5 } });
    expect(parseCommand(["setting", "terminal.theme", "--value", "light", "--wait", "0"]))
      .toEqual({ kind: "socket", method: "settings.set", params: { key: "terminal.theme", value: "light" }, wait: "0" });
  });
});

describe("what agents ran", () => {
  it("reads the app's log: an answer takes its ask's place, and what is older than 30 days is left out", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activity-"));
    const file = path.join(dir, "activity.jsonl");
    const now = Date.parse("2026-12-09T12:00:00Z");
    const lines = [
      { id: "old", at: "2026-10-01T12:00:00Z", agent: "Codex · beryl", command: "pane.split", outcome: "ran" },
      { id: "ask-1", at: "2026-12-09T11:00:00Z", agent: "Codex · beryl", command: "pane.close", target: "vim", outcome: "asked" },
      { id: "cli-2", at: "2026-12-09T11:01:00Z", agent: "Claude · product-hub", command: "pane.split", outcome: "ran" },
      { id: "ask-1", at: "2026-12-09T11:02:00Z", agent: "Codex · beryl", command: "pane.close", target: "vim", outcome: "denied" },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\nnot json\n");
    const entries = readActivityLog(file, now);
    expect(entries.map((entry) => [entry.id, entry.outcome])).toEqual([["cli-2", "ran"], ["ask-1", "denied"]]);
    expect(activityLine(entries[1])).toMatch(/Codex · beryl {2}pane\.close → vim {2}\(denied\)$/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
