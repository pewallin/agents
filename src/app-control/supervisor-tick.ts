// One look of a program's supervisor (supervisor.ts), as each of its steps reads it, and its log.

import type { WatchedScreen } from "./delivery.js";
import type { AgentStatus } from "./supervisor-control.js";
import type { PaneRecord, TrackedWorker } from "./types.js";

export function supervisorLog(message: string) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

export interface SupervisorTick {
  program: string;
  /** When the tick began (ms): every step counts from the same time. */
  now: number;
  /** Every pane of the tmux server that runs an agent, and of them this program's workers. */
  records: PaneRecord[];
  programWorkers: PaneRecord[];
  statuses: Map<string, AgentStatus>;
  /** An agent's status by its hooks, else by its screen. */
  statusOf: (paneID: string) => string | undefined;
  /** The screens looked at, by pane, and what is known of each worker, by uuid: kept between ticks. */
  panes: Map<string, WatchedScreen>;
  workers: Map<string, TrackedWorker>;
  /** What each task's coordinator was last told of (notified.json), and whether a step added to it. */
  notified: Record<string, any>;
  notifiedChanged: boolean;
}
