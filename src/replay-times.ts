// When a session the log did not write happened. A session from before its log is written into it
// from the agent's replay (session-log.ts, `replay: true`), which carries no times: every line
// would be from the moment of the replay, and a conversation seeded from it looked like today's.
// The agent's own transcript has the times: each replayed prompt is found there, in order.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

interface TimedLine { kind: string; at?: string; text?: unknown; replay?: unknown }

interface TranscriptTurn { text: string; startedAt: string; endedAt: string }

const said = (text: string) => text.replace(/\s+/g, " ").trim();

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" && (part as { type?: unknown }).type !== "tool_result" ? (part as { text: string }).text : ""))
    .filter(Boolean)
    .join("\n");
}

/** The prompts of a transcript (Claude's and Codex's JSON lines), with when each turn began and
 *  when its last line was written; none for a transcript of another kind. */
export function transcriptTurns(text: string): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let line: { type?: unknown; timestamp?: unknown; isMeta?: unknown; message?: { content?: unknown }; payload?: { type?: unknown; role?: unknown; content?: unknown } };
    try { line = JSON.parse(raw); } catch { continue; }
    if (typeof line?.timestamp !== "string" || Number.isNaN(Date.parse(line.timestamp))) continue;
    const prompt = line.type === "user" && !line.isMeta ? textOf(line.message?.content)
      : line.type === "response_item" && line.payload?.type === "message" && line.payload.role === "user" ? textOf(line.payload.content)
      : "";
    if (prompt.trim()) turns.push({ text: said(prompt), startedAt: line.timestamp, endedAt: line.timestamp });
    else if (turns.length > 0) turns.at(-1)!.endedAt = line.timestamp;
  }
  return turns;
}

/** A log's replayed lines with the times its transcript has for them. A replayed line the
 *  transcript does not know takes the time before it, and the first ones `since`, when the session
 *  is known from: never the time of the replay. Lines the log wrote as they happened stay. */
export function withReplayTimes<T extends TimedLine>(lines: T[], turns: TranscriptTurn[], since: string | undefined): T[] {
  if (!lines.some((line) => line.replay === true)) return lines;
  let next = 0;
  let at = since;
  return lines.map((line) => {
    if (line.replay !== true) return line;
    if (line.kind === "user" && typeof line.text === "string") {
      const text = said(line.text);
      const found = turns.findIndex((turn, index) => index >= next && turn.text === text);
      if (found < 0) return at ? { ...line, at } : line;
      next = found + 1;
      at = turns[found].endedAt;
      return { ...line, at: turns[found].startedAt };
    }
    return at ? { ...line, at } : line;
  });
}

/** Where an agent keeps the session's transcript, if it is there. */
export function transcriptPath(harness: string | undefined, sessionId: string, cwd: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(sessionId)) return undefined;
  const home = env.HOME || homedir();
  if (harness === "claude") {
    const projects = join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects");
    const names = [...(cwd ? [cwd.replace(/[^A-Za-z0-9]/g, "-")] : []), ...entriesOf(projects)];
    return names.map((name) => join(projects, name, `${sessionId}.jsonl`)).find((file) => existsSync(file));
  }
  if (harness === "codex") {
    // ~/.codex/sessions/<year>/<month>/<day>/rollout-<time>-<session>.jsonl
    const folders = (depth: number, dir: string): string[] => (depth === 0 ? [dir] : entriesOf(dir).flatMap((name) => folders(depth - 1, join(dir, name))));
    for (const dir of folders(3, join(env.CODEX_HOME || join(home, ".codex"), "sessions"))) {
      const name = entriesOf(dir).find((entry) => entry.endsWith(`-${sessionId}.jsonl`));
      if (name) return join(dir, name);
    }
  }
  return undefined;
}

function entriesOf(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

/** A coordinator session's log with the times it really had: from its transcript, else from when
 *  its program first recorded the session (coordinators.jsonl). */
export function replayTimed<T extends TimedLine>(lines: T[], sessionId: string, at: { program: string; harness?: string; cwd?: string }, env: NodeJS.ProcessEnv = process.env): T[] {
  if (!lines.some((line) => line.replay === true)) return lines;
  let known: { at?: unknown; cwd?: unknown; agent?: unknown } = {};
  try {
    for (const raw of readFileSync(join(at.program, "coordinators.jsonl"), "utf8").split("\n")) {
      if (!raw.trim()) continue;
      const entry = JSON.parse(raw) as { session?: unknown; at?: unknown; cwd?: unknown; agent?: unknown };
      if (entry.session === sessionId) { known = entry; break; }
    }
  } catch { /* none, or a torn line */ }
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  let turns: TranscriptTurn[] = [];
  const file = transcriptPath(text(known.agent) ?? at.harness, sessionId, text(known.cwd) ?? at.cwd, env);
  try { if (file) turns = transcriptTurns(readFileSync(file, "utf8")); } catch { /* unreadable */ }
  return withReplayTimes(lines, turns, text(known.at));
}
