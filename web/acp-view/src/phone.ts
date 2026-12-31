// A hosted page in the iPhone app (record-host-client.ts): the app's own bar stands over it in the
// place of the page's top line, and the page is laid out for a finger (`:root[data-phone]` in
// view.css). Everything else is the page the Mac shows.
import { useEffect } from "react";
import { HOSTED_APP } from "./bridge";
import { askApp, coverTop, fingerOnPage, keyboardCovers, hostedAct, hostedApp, isHosted } from "./record-host-client";
import { keyboardComes } from "./keyboard-wait";
import { isHub } from "./hub-client";
import type { RecordPageData } from "./record-page";
import { agentMarkID, agentMarkName, latestTurnAgent } from "./agent-marks";
import { subagentsLabel } from "./record-page";

/** Whether the page is on a phone, a project's or an agent's chat view: known as it loads, before
 *  anything is drawn. */
export const PHONE = typeof window !== "undefined" && hostedApp() !== undefined;
/** A hub's page in a phone's own browser: laid out for a finger as in the app, with the page's own
 *  top line, since no app's bar is over it. */
export const PHONE_BROWSER = !PHONE && typeof window !== "undefined" && isHub && window.matchMedia("(pointer: coarse), (max-width: 600px)").matches;
/** Whether the page is laid out for a finger. */
export const FINGER = PHONE || PHONE_BROWSER;
/** What is pressed, by a finger still on it: what was held for its menu counts as pressed until the
 *  next touch, and stayed lit after the menu closed. */
const PRESSED = ":active:where(:root:not([data-let-go]) *)";
if (FINGER) {
  document.documentElement.dataset.phone = PHONE ? "app" : "browser";
  for (const sheet of document.styleSheets) pressForHover(sheet.cssRules);
  // Whatever the system takes a touch for (a held link's menu), the page is told only that it ended.
  const root = document.documentElement;
  window.addEventListener("touchcancel", () => { root.dataset.letGo = ""; }, { capture: true, passive: true });
  window.addEventListener("touchstart", () => { delete root.dataset.letGo; }, { capture: true, passive: true });
}
if (PHONE) {
  (window as unknown as Record<string, unknown>)[HOSTED_APP.coveredTop] = coverTop;
  (window as unknown as Record<string, unknown>)[HOSTED_APP.keyboard] = keyboardCovers;
  window.addEventListener("focusin", (event) => {
    if ((event.target as Element | null)?.closest?.(".dock textarea") && !(parseFloat(document.documentElement.style.getPropertyValue("--keyboard")) > 0)) keyboardComes();
  }, { capture: true });
  for (const type of ["touchstart", "touchend", "touchcancel"]) window.addEventListener(type, (event) => fingerOnPage((event as TouchEvent).touches.length > 0), { capture: true, passive: true });
}
if (PHONE && isHosted()) {
  // What a row's menu in Threads does to its thread; a record's page takes over its own (usePageBar).
  (window as unknown as Record<string, unknown>)[HOSTED_APP.act] = (action: unknown, task: unknown) => {
    if (typeof action === "string" && typeof task === "string") hostedAct({ action, task });
  };
}

/** What lights up under the pointer does so under a press instead: a finger leaves its hover on what
 *  it tapped last, which then looks pressed. What only shows on hover (a post's time) still does. */
export function pressForHover(rules: CSSRuleList | CSSRule[]): void {
  for (const rule of rules) {
    if ("cssRules" in rule) pressForHover(rule.cssRules as CSSRuleList);
    const { selectorText, style } = rule as CSSStyleRule;
    if (!selectorText) continue;
    const showsOnly = [...style].every((property) => property === "opacity" || property === "visibility");
    const pressed = selectorText.replaceAll(showsOnly ? ":active" : /:hover|:active/g, PRESSED);
    if (pressed !== selectorText) (rule as CSSStyleRule).selectorText = pressed;
  }
}

/** What the phone's hand feels: a message that goes, the hold that offers Queue, an answer chosen.
 *  The app leaves it to the system's settings, and one that does not know the ask does nothing. */
export function feel(what: "send" | "hold" | "answer"): void {
  if (PHONE) void askApp({ ask: "feel", what });
}

/** What a chip names, as far as the app opens it: a file, a picture or a web page, not a folder. */
type Named = { kind: string; path?: string; rel?: string; line?: number; url?: string };

/** The address a chip has as a link on the phone, which the app reads for the menu of a held one. */
export function phoneHref(target: Named): string | undefined {
  if (target.kind === "url" || target.kind === "ticket") return target.url;
  if ((target.kind === "file" || target.kind === "image") && target.path) return `agents-file:${encodeURIComponent(target.path)}${target.line ? `#${target.line}` : ""}`;
  return undefined;
}

/** Opens what a chip names in the app; false when it is nothing the app opens. */
export function openOnPhone(target: Named): boolean {
  const href = phoneHref(target);
  if (!href) return false;
  void askApp({ ask: "open", action: "link", href });
  return true;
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
}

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
  };
}

/** Keeps the app's bar at what the page shows, and does what is chosen there. */
export function usePageBar(data: RecordPageData | null, act: (body: Record<string, unknown>) => void): void {
  const bar = PHONE && data ? JSON.stringify(pageBar(data)) : null;
  useEffect(() => { if (bar) void askApp({ ask: "bar", bar: JSON.parse(bar) }); }, [bar]);
  const task = data?.task;
  const run = data ? subagentsLabel(data.runs).opens : undefined;
  useEffect(() => {
    if (!PHONE) return;
    (window as unknown as Record<string, unknown>)[HOSTED_APP.act] = (action: unknown) => {
      if (typeof action === "string") act({ action, task, ...(action === "open-agent" ? { run } : {}) });
    };
  }, [task, run]);
}
