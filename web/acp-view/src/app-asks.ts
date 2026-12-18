// An agent's asks for Agents Next commands (agent-control spec, M6): the app hands the view the
// asks its pane's agent waits on (PAGE_ENTRIES.applyAppConsent), and they show as the view's own
// permission cards, with the app's words: "Codex wants to close vim · app", and Allow / Always
// Allow / Deny, or Show / Not Now for an offer to show the user something (rule A1). A press goes
// back to the app (APP_HANDLERS.appConsent), which runs the command or tells the agent no. A
// thread's or coordinator's page shows its subagent's asks the same way (record-view.tsx): the
// app shows no pane of an agent in its project's own session.
import { create } from "zustand";
import { APP_HANDLERS, appHandler } from "./bridge";
import type { PermissionRequest } from "./session-state";

/** One ask as the app hands it. */
export interface AppAsk {
  id: string;
  /** What the agent wants, in the app's words. */
  line: string;
  /** The command as the agent wrote it, or the text it would type. */
  detail?: string;
  /** An offer to show the user something (A1): Show, Not Now. */
  offer: boolean;
  choices: Array<{ answer: AppAnswer; title: string }>;
}

export type AppAnswer = "allow" | "always" | "deny";

/** The prefix that tells an app ask's card from the agent's own permission requests. */
const PREFIX = "app-ask:";

export function isAppAsk(id: string): boolean {
  return id.startsWith(PREFIX);
}

/** The asks the app handed, read defensively: what is not an ask is left out. */
export function readAppAsks(value: unknown): AppAsk[] {
  const asks = (value as { asks?: unknown } | null)?.asks;
  if (!Array.isArray(asks)) return [];
  return asks.flatMap((ask): AppAsk[] => {
    if (!ask || typeof ask !== "object") return [];
    const { id, line, detail, offer, choices } = ask as Record<string, unknown>;
    if (typeof id !== "string" || typeof line !== "string" || !Array.isArray(choices)) return [];
    const read = choices.flatMap((choice) => {
      const { answer, title } = (choice ?? {}) as Record<string, unknown>;
      return (answer === "allow" || answer === "always" || answer === "deny") && typeof title === "string" ? [{ answer, title } as const] : [];
    });
    if (read.length === 0) return [];
    return [{ id, line, detail: typeof detail === "string" && detail ? detail : undefined, offer: offer === true, choices: read }];
  });
}

/** The asks as permission cards: each choice an option of the kind its keys go by (⏎ the first,
 *  ⌘⏎ Always Allow, Esc Deny or Not Now). */
export function appAskRequests(asks: AppAsk[]): PermissionRequest[] {
  return asks.map((ask) => ({
    id: PREFIX + ask.id,
    toolCall: { toolCallId: PREFIX + ask.id, title: ask.line, kind: "other", rawInput: {} },
    options: ask.choices.map((choice) => ({
      optionId: choice.answer,
      name: choice.title,
      kind: choice.answer === "allow" ? "allow_once" : choice.answer === "always" ? "allow_always" : "reject_once",
    })),
    app: { line: ask.line, detail: ask.detail, offer: ask.offer },
  }));
}

/** The app's answer for a press on an app ask's card: its id and choice; null for any other card. */
export function appAnswer(requestId: string, optionId: string | null): { id: string; answer: AppAnswer } | null {
  if (!isAppAsk(requestId)) return null;
  const answer: AppAnswer = optionId === "allow" || optionId === "always" ? optionId : "deny";
  return { id: requestId.slice(PREFIX.length), answer };
}

/** The app commands the page's agent waits for the user's yes on, as the app hands them
 *  (PAGE_ENTRIES.applyAppConsent): an ACP view's pane's agent, or a record page's subagent. */
export const useAppAsks = create<{ requests: PermissionRequest[] }>(() => ({ requests: [] }));

export function applyAppAsks(value: unknown): void {
  useAppAsks.setState({ requests: appAskRequests(readAppAsks(value)) });
}

/** Answers an app ask's card: the app runs the command or tells the agent no. A pressed card goes
 *  at once; the app's next hand-over agrees. False for any other card. */
export function answerAppAsk(requestId: string, optionId: string | null): boolean {
  const app = appAnswer(requestId, optionId);
  if (!app) return false;
  appHandler(APP_HANDLERS.appConsent)?.postMessage(app);
  useAppAsks.setState((state) => ({ requests: state.requests.filter((request) => request.id !== requestId) }));
  return true;
}
