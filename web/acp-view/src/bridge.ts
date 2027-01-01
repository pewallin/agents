// The ACP view and Agents Next talk through these channels and no others. Agents Next has the
// same names in ACPViewBridge (AgentsNext/UI/ACPViewBridge.swift); a page tells the app which
// version it speaks (data-acp-bridge on <html>), so a view and an app of different releases are
// noticed in the pane's log instead of failing quietly. Bump BRIDGE_VERSION when a channel or its
// message changes.
export const BRIDGE_VERSION = 20;

/** The app's message handlers (window.webkit.messageHandlers.<name>.postMessage). */
export const APP_HANDLERS = {
  link: "agentsNextACPLink",
  resolve: "agentsNextACPResolve",
  quickLook: "agentsNextACPQuickLook",
  conversation: "agentsNextConversation",
  dictation: "agentsNextDictation",
  menu: "agentsNextACPMenu",
  /** The title of a ticket the view links, read by the app with the user's logins (a reply). */
  ticketTitle: "agentsNextACPTicketTitle",
  /** A thread's own page closes its thread or keeps it open (its coordinator proposed closing it). */
  threadAction: "agentsNextThreadAction",
  /** The thread a coordinator's pane has open beside it (a reply: { task, title } or {}), named
   *  with what the user writes to the coordinator. */
  beside: "agentsNextBeside",
  /** A page drawn from a record (record-page.ts) asks the app to act: {action: send | resolve |
   *  reopen | open | subagents | back, task?, text?, steer?, address?, tab?}. */
  record: "agentsNextRecord",
  /** What the pasteboard holds, read by the app for a paste that came empty (a reply:
   *  { text?, files?: [{ name, path }], images?: [{ name, mimeType, data }] }). Asked with
   *  { files: "paste" | "drag" | "picked" } it says only where those files are, for ones too
   *  big for the page to read ({ files: [{ name, path, size }], largest? }). */
  pasteboard: "agentsNextPasteboard",
  /** The user's press on a card for an app command the agent asked for (app-asks.ts):
   *  { id, answer: allow | always | deny }. */
  appConsent: "agentsNextAppConsent",
} as const;
export type AppHandler = (typeof APP_HANDLERS)[keyof typeof APP_HANDLERS];

/** What the app calls in the page (window.<name>(…)). */
export const PAGE_ENTRIES = {
  applyLook: "__agentsNextApplyLook",
  applyCoordination: "__agentsNextApplyCoordination",
  /** A project's Threads page: its rows (threads-list.ts). */
  applyThreads: "__agentsNextApplyThreads",
  /** A page drawn from a record: the record and what the page shows of it (record-page.ts). */
  applyRecord: "__agentsNextApplyRecord",
  /** A subagent's transcript page: its session's updates from `from` on (record-page.ts). */
  applyTranscript: "__agentsNextApplyTranscript",
  /** What the app could not do for a record page (a setting, Stop): said quietly above its field. */
  recordNotice: "__agentsNextRecordNotice",
  openBeside: "__agentsNextOpenBeside",
  conversationFailed: "__agentsNextConversationFailed",
  /** Puts text in the prompt field without sending it (Welcome's start prompt). The app calls it
   *  until it says true: the field is there. What the user typed meanwhile stays, and the text is
   *  not added. */
  setDraft: "__agentsNextSetDraft",
  /** Puts the caret in the prompt field, when the app gives the pane the keys itself and nothing
   *  else in the page has them. */
  focusField: "__agentsNextFocusField",
  /** The app commands the pane's agent waits for the user's yes on, as permission cards
   *  (app-asks.ts): { asks: [{ id, line, detail?, offer, choices: [{ answer, title }] }] }. */
  applyAppConsent: "__agentsNextApplyAppConsent",
  /** The Agent Activity page (activity.ts): { groups: [{ agent, rows: [{ id, at, line, mark?, state?, why? }] }] }. */
  applyActivity: "__agentsNextApplyActivity",
} as const;

/** What the iPhone app and a page a record host serves talk through (record-host-client.ts): the
 *  page is the host's own there, and the app around it has only what a page alone cannot do. The
 *  Mac and Windows apps have none of these, so they are no part of BRIDGE_VERSION. */
export const HOSTED_APP = {
  /** With a reply: { ask: "act" } is a one-time act for what the user just did (src/record-host/
   *  vouch.ts); { ask: "device" } is the device it is on ({ device, name?, app? }), for a send's and a reaction's
   *  `sentFrom`; { ask: "open", action, task?, run?, … } goes to another page, an agent or a pane,
   *  true when the app took it; { ask: "bar", bar } is what the app's own bar over the page says;
   *  { ask: "waiting", sends } is what has not gone yet ([{ at, request }]), which the app sends when
   *  the page is left; { ask: "silent" } has the app see whether its connections still answer;
   *  { ask: "feel", what } is a light tap for the hand (send, hold, answer); { ask: "emoji" } opens the
   *  emoji keyboard for one sign, which the app then gives to `emoji`. */
  handler: "agentsNextHosted",
  /** The app calls it when the page's host started again: its new token. The page keeps what it
   *  shows and what is written in its field, and follows the new host. */
  reconnected: "__agentsNextHostReconnected",
  emoji: "__agentsNextEmoji",
  /** The app calls it with how many points of the page's top its bar covers; an app before
   *  2026-12-24 also with those out of sight while the page rides on its keyboard whole. They are
   *  added above its first line. `data-page-edges` on the page's html says that it keeps clear of the bar and
   *  of the screen's end (--page-bottom) itself; without it the app lays the page between them. */
  coveredTop: "__agentsNextCoveredTop",
  /** The app calls it as the keyboard comes and goes: how many points of the page's end it covers
   *  beyond --page-bottom. The page stays where it is and makes that much room below its last line;
   *  the field stands on the keyboard. The app moves the field's view along with the keyboard
   *  itself, to the frame, and finds it by its depth (`.dock` in view.css).
   *  `data-page-edges="keyboard"` on the page's html says that it knows this. */
  keyboard: "__agentsNextKeyboard",
  /** What the user chose in the app's bar or menu, done as the page's own control does it. */
  act: "__agentsNextPageAct",
} as const;

/** Events the app dispatches on the page's window. */
export const PAGE_EVENTS = {
  quote: "agents-next-quote",
  dictation: "agents-next-dictation",
  reviewConversation: "agents-next-review-conversation",
  /** The app is about to take a picture of the window (app control's window.snapshot): a page it
   *  does not show draws what it holds back (visibility.ts), so the picture is current. */
  snapshot: "agents-next-snapshot",
  /** Send Again under a message of ours that was not sent (the page's own): its words and files. */
  resend: "agents-next-resend",
} as const;

/** Actions the page asks of the app by navigating to agents-next-action://<action>. */
export const APP_ACTIONS = {
  backToTerminal: "agents-next-action://back-to-terminal",
  /** The pane's terminal asks something: the app shows it, and comes back once it is answered. */
  terminalQuestion: "agents-next-action://back-to-terminal?question=1",
  /** Answer in terminal, the user's click on a question a thread's terminal asks (P5): the app shows
   *  the terminal, and the thread page again once it is answered. */
  answerInTerminal: "agents-next-action://back-to-terminal?question=1&answer=1",
  restartViewHost: "agents-next-action://restart-view-host",
  /** The pane's agent starts again on its session, under the CLI's current host. */
  restartInACPMode: "agents-next-action://restart-acp",
  copyDiagnostics: "agents-next-action://copy-acp-diagnostics",
} as const;

/** The app's scheme for thumbnails of files it draws. */
export const THUMBNAIL_SCHEME = "agents-next-thumbnail";

/** A handler of the app, when the page runs in it. */
export function appHandler(name: AppHandler): { postMessage: (body: unknown) => unknown } | undefined {
  const handlers = (window as unknown as { webkit?: { messageHandlers?: Record<string, { postMessage: (body: unknown) => unknown } | undefined> } }).webkit?.messageHandlers;
  return handlers?.[name];
}

/** Defines what the app calls in the page. */
export function definePageEntry<T>(name: (typeof PAGE_ENTRIES)[keyof typeof PAGE_ENTRIES], entry: T): void {
  (window as unknown as Record<string, unknown>)[name] = entry;
}

/** Says which bridge version this page speaks. */
export function announceBridge(): void {
  if (typeof document !== "undefined") document.documentElement.dataset.acpBridge = String(BRIDGE_VERSION);
}
