// A hosted page in the iPhone app (record-host-client.ts): the app's own bar stands over it in the
// place of the page's top line, and the page is laid out for a finger (`:root[data-phone]` in
// view.css). Everything else is the page the Mac shows.
import { useEffect } from "react";
import { HOSTED_APP } from "./bridge";
import { askApp, hostedAct, hostedApp, isHosted } from "./record-host-client";
import type { RecordPageData } from "./record-page";
import { agentMarkID, agentMarkName, latestTurnAgent } from "./agent-marks";
import { subagentsLabel } from "./record-page";

/** Whether the page is on a phone: known as it loads, before anything is drawn. */
export const PHONE = isHosted() && hostedApp() !== undefined;
if (PHONE) {
  document.documentElement.dataset.phone = "true";
  // What a row's menu in Threads does to its thread; a record's page takes over its own (usePageBar).
  (window as unknown as Record<string, unknown>)[HOSTED_APP.act] = (action: unknown, task: unknown) => {
    if (typeof action === "string" && typeof task === "string") hostedAct({ action, task });
  };
}

/** What the app's bar over a record's page says and offers. */
export interface PageBar {
  project: string;
  /** A thread's title; none on the coordinator's page. */
  title?: string;
  /** needs-you, working, failed, idle or resolved. */
  state: string;
  /** The project's open threads, and how many of them wait on the user or could not go on. */
  threads: number;
  waiting: number;
  /** The agent of the latest turn: its mark and name, and its run when a tap opens that at once. */
  agent?: { mark: string; name: string; run?: string };
  /** How many subagents run or have run. */
  agents: number;
  /** What a thread's page has at its top to open. */
  brief: boolean;
  report: boolean;
}

/** The app's menu opens the brief or the report at the page's top (ThreadHead). */
export const OPEN_HEAD = "agents-next-open-head";

export function pageBar(data: RecordPageData): PageBar {
  const open = (data.threads ?? []).filter((thread) => thread.state !== "resolved");
  const latest = latestTurnAgent(data.entries, data.runs);
  const mark = latest && agentMarkID(latest.agent);
  const { opens } = subagentsLabel(data.runs);
  return {
    project: data.project,
    ...(data.task ? { title: data.title ?? data.task } : {}),
    state: data.state,
    threads: open.length,
    waiting: open.filter((thread) => thread.state === "needs-you" || thread.state === "failed").length,
    ...(latest && mark ? { agent: { mark, name: agentMarkName(latest.agent), ...(opens ? { run: opens } : {}) } } : {}),
    agents: data.runs.length,
    brief: Boolean(data.brief),
    report: Boolean(data.report),
  };
}

/** Keeps the app's bar at what the page shows, and does what is chosen there. */
export function usePageBar(data: RecordPageData | null, act: (body: Record<string, unknown>) => void): void {
  const bar = PHONE && data ? JSON.stringify(pageBar(data)) : null;
  useEffect(() => { if (bar) void askApp({ ask: "bar", bar: JSON.parse(bar) }); }, [bar]);
  const task = data?.task;
  useEffect(() => {
    if (!PHONE) return;
    (window as unknown as Record<string, unknown>)[HOSTED_APP.act] = (action: unknown) => {
      if (action === "brief" || action === "report") window.dispatchEvent(new CustomEvent(OPEN_HEAD, { detail: action }));
      else if (typeof action === "string") act({ action, task });
    };
  }, [task]);
}
