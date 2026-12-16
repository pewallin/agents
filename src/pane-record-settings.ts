// What a pane's project record chose for its agent (Project Agent Settings), for the pane's ACP
// host. Imported when a host starts (await import): its app-control modules, imported with the
// host's, would have the CLI's entry wait on itself.
import { agentOf, effectiveSettings, noEffortReason } from "./app-control/agent-settings.js";
import type { RecordSettings } from "./acp-host.js";
import { paneOption } from "./session-log-pane.js";

/** What the pane's project record chose for its agent (Project Agent Settings): the model,
 *  effort and approval level of the thread the pane is (a worker) or of the project it
 *  coordinates, when the record runs this agent (`stateAgent`, "claude", "copilot"). Its host sets
 *  them on each session as it opens or wakes, so a choice made while the agent ran or rested is
 *  the one its next turn has. The pane's role is read at most every 10 s, the record each time. */
export function paneRecordSettings(paneId: string, stateAgent: string): () => RecordSettings | undefined {
  let checkedAt = 0;
  let record: { program: string; task?: string } | undefined;
  return () => {
    if (Date.now() - checkedAt > 10_000) {
      checkedAt = Date.now();
      const role = paneOption(paneId, "@agents_role");
      const program = role === "worker" || role === "coordinator" ? paneOption(paneId, "@agents_program") : undefined;
      const task = role === "worker" && program ? paneOption(paneId, "@agents_task") : undefined;
      record = program && (role === "coordinator" || task) ? { program, ...(task ? { task } : {}) } : undefined;
    }
    if (!record) return undefined;
    const chosen = effectiveSettings(record.program, record.task);
    if (agentOf(chosen.agent) !== stateAgent) return undefined;
    const effort = chosen.effort && !noEffortReason(chosen.agent, chosen.model, "") ? chosen.effort : undefined;
    return {
      ...(chosen.model ? { model: chosen.model } : {}),
      ...(effort ? { effort } : {}),
      ...(chosen.approvals ? { approvals: chosen.approvals } : {}),
    };
  };
}
