import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { conversationFromLogs } from "./app-control/conversation.js";
import { replayTimed, transcriptPath, transcriptTurns, withReplayTimes } from "./replay-times.js";

const NOW = "2026-11-29T19:37:14.691Z";
const transcript = [
  { type: "user", timestamp: "2026-11-13T11:14:33.000Z", message: { content: [{ type: "text", text: "Läs  koden" }] } },
  { type: "user", isMeta: true, timestamp: "2026-11-13T11:14:34.000Z", message: { content: "a skill's text" } },
  { type: "assistant", timestamp: "2026-11-13T11:14:38.000Z", message: { content: [{ type: "text", text: "Läst." }] } },
  { type: "user", timestamp: "2026-11-13T11:15:00.000Z", message: { content: [{ type: "tool_result", content: "x" }] } },
  { type: "user", timestamp: "2026-11-13T11:20:00.000Z", message: { content: "Läs koden" } },
  { type: "assistant", timestamp: "2026-11-13T11:21:00.000Z", message: { content: [] } },
].map((line) => JSON.stringify(line)).join("\nnot json\n");

const line = (kind: string, text: string, replay = true) => ({ kind, text, at: NOW, ...(replay ? { replay: true } : {}) });

test("a replayed conversation has the transcript's times, the same words twice in their order", () => {
  const lines = [line("user", "Läs koden"), line("agent", "Läst."), line("user", "Läs koden"), line("agent", "Igen.")];
  expect(withReplayTimes(lines, transcriptTurns(transcript), undefined).map((entry) => entry.at)).toEqual([
    "2026-11-13T11:14:33.000Z", "2026-11-13T11:15:00.000Z", "2026-11-13T11:20:00.000Z", "2026-11-13T11:21:00.000Z",
  ]);
  const entries = conversationFromLogs([withReplayTimes(lines, transcriptTurns(transcript), undefined)]);
  expect(entries.every((entry) => entry.at.startsWith("2026-11-13"))).toBe(true);
  // An answer is from when its turn ended, not from the next prompt.
  expect(entries.filter((entry) => entry.kind === "turn").map((entry) => entry.at)).toEqual(["2026-11-13T11:15:00.000Z", "2026-11-13T11:21:00.000Z"]);
});

test("the transcript is found where the agent keeps it, else the session's own record gives the time", () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-times-"));
  try {
    const env = { HOME: dir } as NodeJS.ProcessEnv;
    const lines = [line("user", "Läs koden"), line("agent", "Läst.")];
    writeFileSync(join(dir, "coordinators.jsonl"), `${JSON.stringify({ session: "s1", agent: "claude", at: "2026-11-07T09:00:00.000Z" })}\n`);
    // No transcript: when the program first knew the session, never the time of the replay.
    expect(replayTimed(lines, "s1", { program: dir }, env).map((entry) => entry.at)).toEqual(["2026-11-07T09:00:00.000Z", "2026-11-07T09:00:00.000Z"]);
    mkdirSync(join(dir, ".claude", "projects", "-elsewhere"), { recursive: true });
    writeFileSync(join(dir, ".claude", "projects", "-elsewhere", "s1.jsonl"), transcript);
    expect(replayTimed(lines, "s1", { program: dir }, env)[0].at).toBe("2026-11-13T11:14:33.000Z");
    // Nothing known of it, and a log that was written as it happened.
    expect(replayTimed(lines, "s2", { program: dir }, env)).toEqual(lines);
    const live = [line("user", "Nu", false)];
    expect(replayTimed(live, "s1", { program: dir }, env)).toBe(live);
    mkdirSync(join(dir, ".codex", "sessions", "2026", "11", "01"), { recursive: true });
    writeFileSync(join(dir, ".codex", "sessions", "2026", "11", "01", "rollout-x-s3.jsonl"), "");
    expect(transcriptPath("codex", "s3", undefined, env)).toContain("rollout-x-s3.jsonl");
    expect(transcriptPath("claude", "../s1", undefined, env)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a prompt the transcript does not have takes the time before it, and lines written live stay", () => {
  const lines = [line("user", "Läs koden"), line("user", "Okänd"), line("user", "Nu", false)];
  expect(withReplayTimes(lines, transcriptTurns(transcript), undefined).map((entry) => entry.at)).toEqual(["2026-11-13T11:14:33.000Z", "2026-11-13T11:15:00.000Z", NOW]);
});

test("Codex's rollout gives times too", () => {
  const rollout = [
    { timestamp: "2026-11-01T08:00:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Bygg" }] } },
    { timestamp: "2026-11-01T08:05:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Klart" }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n");
  expect(transcriptTurns(rollout)).toEqual([{ text: "Bygg", startedAt: "2026-11-01T08:00:00.000Z", endedAt: "2026-11-01T08:05:00.000Z" }]);
});
