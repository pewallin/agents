// The project agent a command runs under, if one does. For what only the user does: a link that lets
// whoever opens it act as the user, a yes to what an agent asks. It holds for an agent that follows
// its tools; one that may run anything is held by its own approvals.
import { paneOfProcessTree } from "./panes.js";
import { coordinationPaneRecords } from "./program.js";

export function projectAgent(): string | undefined {
  const { paneID } = paneOfProcessTree();
  const pane = paneID ? coordinationPaneRecords().find((record) => record.paneID === paneID) : undefined;
  return pane && (pane.task || pane.role || pane.program) ? pane.title || pane.task || pane.role : undefined;
}
