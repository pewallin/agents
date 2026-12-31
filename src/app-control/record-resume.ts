// A thread's or coordinator's new run goes on in its last session (Peter, 2026-12-04): the agent
// keeps what it knew, and the context warning on its page lets the user compact or start afresh.
// A fresh session, seeded from the record (freshPrompt), only when there is none to go on in: no
// earlier session, its agent switched, or its session is gone from disk.
import { normalizeAgentName, sameAgent } from "../agent-registry.js";
import { shellCommand } from "../command-words.js";
import { agentResumeInvocation } from "../resume.js";
import { programMeta } from "./program.js";
import { readRuns, recordDir } from "./record.js";
import { transcriptLookup, type TranscriptOf } from "./threads.js";

/** A command that resumes a session, and that session. */
export interface ResumedLaunch { command: string; session: string }

/** The command a new run resumes its last session with, and that session; undefined to start
 *  fresh. `command` is what the record's agent settings say it runs now. */
export function resumeLaunch(program: string, task: string | undefined, command: string, { transcriptOf = transcriptLookup(), session = undefined }: { transcriptOf?: TranscriptOf; session?: string } = {}): ResumedLaunch | undefined {
  // readRuns lists the newest first; a session asked for by name (an agent opened from its row) is
  // that one.
  const last = readRuns(recordDir(program, task || undefined)).find((run) => (run.session || run.freshNext) && (!session || run.session === session));
  if (!last) return undefined;
  // Delete From Here could not cut its session (an agent that cannot fork): it starts afresh,
  // told the record without what was deleted.
  if (last.freshNext && !session) return undefined;
  if (!last.session) return undefined;
  const argv = String(command).trim().split(/\s+/);
  // Another agent than the session's cannot open it.
  if (!sameAgent(argv[0], last.agent)) return undefined;
  const agent = normalizeAgentName(argv[0])!;
  const cwd = programMeta(program)?.folder || process.env.HOME;
  if (!transcriptOf(agent, last.session, cwd)) return undefined;
  const invocation = agentResumeInvocation(agent, { targetKind: "session-id", target: last.session }, { profile: { command: String(command).trim() } });
  if (!invocation?.argv?.length) return undefined;
  return { command: shellCommand(invocation.argv), session: last.session };
}
