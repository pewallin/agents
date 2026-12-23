// A step the agent only began to write and dropped before it ran, as Claude does when a message
// comes into its turn: it takes the message in and writes the step again. ACP v1 has no status for
// that, so Claude's adapter ends the step as failed at the end of the turn, with this text
// (claude-agent-acp, AcpToolCallRenderer.unfinished). Nothing ran, so nothing of it is shown or
// kept. Pure: the web view imports it as it is.

const NEVER_RAN = "Claude stopped this tool call before it ran.";

/** Whether this update ends a step that never ran. */
export function neverRan(update: { status?: unknown; content?: unknown }): boolean {
  if (update.status !== "failed" || !Array.isArray(update.content) || update.content.length !== 1) return false;
  const block = update.content[0] as { content?: { text?: unknown } } | null;
  return block?.content?.text === NEVER_RAN;
}
