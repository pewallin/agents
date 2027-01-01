// The ACP view of one agent pane, for any agent. The page address names the session
// (/thread/<id>) and carries the pane's token in its fragment (#token=...); the page asks the
// host which agent it serves, connects to the adapter the host starts for this client, loads
// that session and shows it. No agent or session picker and no header: the pane decides what is
// shown, and the app's pane header names the agent.
//
// The look: a reading column, the agent's text straight on the page, its work as quiet gray lines
// that open on demand, one floating field to write in.
import { Fragment, StrictMode, createContext, lazy, memo, Suspense, useCallback, type ComponentProps, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import { ComposerBox, useComposer } from "./composer";
import { askPlaces, type AskPlace } from "./ask-hold";
import { AskCard } from "./ask-card";
import { QuestionCard } from "./question-card";
import { askedByTool } from "../../../src/elicitation";
import { picksOf } from "../../../src/asked";
import { commandOf } from "../../../src/permission-ask";
import { createRoot } from "react-dom/client";
import { byHand, fingerDown, useHandledAt } from "./scroll-hand";
import { filledHeight, sentRoom } from "./end-room";
import { glide, isSending, placeTop, placesLost, placesMoved, sendsFrom } from "./glide";
import { followsAfterScroll, isPastEnd, toPageEnd } from "./page-follow";
import { AllowedList, ApprovalsMenu, usePlacedWhole, type AlwaysAllowed } from "./approvals-menu";
import { act as recordAct, agentGesture, followEnd, LiveContext, PageBoundary, RecordApp, SubagentsApp, type LiveParts } from "./record-view";
import { agentLabel, useRecordPage, useTranscript } from "./record-page";
import { AgentMark, agentMarkName } from "./agent-marks";
import { create } from "zustand";
import { LatestSaid } from "./latest-said";
import type { ContentBlock, SessionConfigOption } from "@agentclientprotocol/sdk";
import { applyChoices, CannotLoadSession, OpenElsewhere, connectSession, type AcpSession, type AllowAll, type FirstTurnChoices } from "./acp-connection";
import { choicesOf, currentName, modesLabel, settingLabel, settingTitle, splitOptions, withModels } from "./session-options";
import { errorDetail } from "./errors";
import { answerAppAsk, applyAppAsks, useAppAsks } from "./app-asks";
import { activityTime, readActivity, useActivity } from "./activity";
import { applyUpdate, attention, emptySession, reduce, shownMessage, type PermissionRequest, type QuestionRequest, type SentAttachment, type SessionAction, type SessionState, type ToolCall } from "./session-state";
import { workFolders } from "./paths";
import { pageHidden, usePageVisible, whenShown } from "./visibility";
import { drawnFrom, earlierFrom, trimmedFrom } from "./drawn-turns";
import { buildTurns, liveTurnIsSince, stepsSince, latestSaid, changesOf, ranQuiet, withoutQuietMark, saidBelow, keepUnchanged, withTurnTimes, type TurnTimes, conversationChanges, describeCall, duration, exitCode, groupSteps, groupSummary, mergeChanges, oneLine, pageName, shortPath, thoughtSummary, toolOutput, webStep, type FileChange, type GitChange, type Step, type StepGroup, type Turn } from "./turns";
import { ApprovalsIcon, changeFor, Chip, ChipHostContext, fileTarget, NamedChip, PeekLayer, PlanMark, ShimmerText, prefetchResults, resultNames, ResultStrip, StateMark, TurnChangesContext, type ChipHost, type ChipTarget } from "./chips";
import { ReviewPane } from "./review";
import { LinkedText } from "./blocks";
import { quoted } from "./compose";
import { attachedPaths, attachmentBlocks, type Attachment } from "./attachments";
import { KeysHint, keysTitle, MarkIcon } from "./you-mark";
import { AgentEventLine, BriefRow, DeliveryRow, StartRow, threadHref, useUserWords } from "./coordination-view";
import { besideContext, isTurnLine, parseAgentCommand, parseDelivery, isBeforeFirstMessage, parseWorkerPrompt, useCoordination, withoutContext, workerState } from "./coordination";
import { usePageSize } from "./fold";
import { fieldTurns } from "./field-form";
import { ToEnd } from "./to-end";
import { allCommands, choiceFor, filterChoices, filterCommands, needsInput, optionTarget, slashDraft, viewCommandPicks, viewCommands, type Choice, type SlashCommand, type ViewCommandId } from "./slash";
import { filterConversations, openInLabel, pickConversation, relativeTime, type PaneConversation, type PaneHistory } from "./conversations";
import { canExpand, DETAIL_TITLES, endingFailure, failedCalls, lastLines, useOpenedSteps, nextDetailLevel, setOpened as setOpenedStep, storeDetailLevel, storedDetailLevel, turnSummary, type DetailLevel } from "./detail";
import { coveredTop, openHostedLink } from "./record-host-client";
import { FINGER, openOnPhone, PHONE } from "./phone";
import { useDraft } from "./kept";
import { isHub } from "./hub-client";
import { HubBar } from "./hub-bar";
import { HubOpening, HubPages, HubProjectsPage, useHubRefusal } from "./hub-pages";
import { useKeptState, type Place } from "./hub-place";
import { announceBridge, APP_ACTIONS, APP_HANDLERS, appHandler, definePageEntry, HOSTED_APP, PAGE_ENTRIES, PAGE_EVENTS, type AppHandler } from "./bridge";
import { gateFromHost, historyArriving, HISTORY_SETTLED_MS, initialGate, nextViewPhase, SessionWait, type GatePhase, type HostSession, type ViewPhase } from "./opening";
import { typedTicketTokens, useTicketRules } from "./tickets";
import { YouBubble, YouFoldContext } from "./you-bubble";
import { YouText } from "./you-text";
import { Usage } from "./usage-ring";
import { planShown, planSummary, shownPlan, storedPlanOpen, storePlanOpen } from "./plan";
import type { PlanEntry } from "@agentclientprotocol/sdk";
import { hostOutdated, outdatedHostAction, triedKey, viewBuild } from "./host-build";
import { type DrawnFold, firstRows, foldIdle, heldSections, pageOf, placedSections, type PlacedSection, RESOLVED_SHOWN, type RowMark, type ThreadRow, rowsFromListing, shortAge, splitRows, threadSections, timeGroups, useThreadsList } from "./threads-list";
import { useSoftMoves } from "./soft-moves";
import { followOwnThread, PAGE_OPTIONS, useOwnThread, workLine, type OwnThread } from "./thread-page";
import "./view.css";
import { commandKey, isMac, keyNames } from "./keys";

announceBridge();

// Markdown (Streamdown) and code highlighting load beside the session, after the first paint:
// a conversation shows once both are there, so its text and code never show raw first.
let markdownModule: typeof import("./markdown") | null = null;
const markdownReady = import("./markdown").then(async (module) => { await module.ready; markdownModule = module; return module; });
const LazyMarkdown = lazy(() => markdownReady);
/** Markdown at once when it has loaded (no Suspense fallback for a frame), lazily before. */
function Markdown(props: ComponentProps<typeof LazyMarkdown>) {
  const Loaded = markdownModule?.default;
  return Loaded ? <Loaded {...props} /> : <LazyMarkdown {...props} />;
}

const started = performance.now();
const timings: Record<string, number> = {};
(window as unknown as { __acpTimings: typeof timings }).__acpTimings = timings;
function mark(name: string) {
  if (timings[name] === undefined) timings[name] = Math.round(performance.now() - started);
}

export interface HostInfo {
  cwd: string;
  agent: { id: string; name: string };
}

// What an agent streams is reduced here as it comes and shown once a frame, or, while the page is
// hidden, in one render when it is seen again (visibility.ts): the view rendered every chunk.
let waiting: SessionState | null = null;
let frame: number | null = null;
// A frame that does not come (WebKit holds them back in a window it thinks nobody sees, while
// the page may still count as visible) does not hold the conversation back for long.
let late: ReturnType<typeof setTimeout> | null = null;
const LATE_FRAME_MS = 50;
const useSession = create<SessionState & { dispatch: (action: SessionAction) => void }>((set, get) => ({
  ...emptySession(),
  dispatch: (action) => {
    const current = waiting ?? get();
    const next = reduce(current, action);
    const when = whenShown(current, action, pageHidden());
    if (when !== "now") {
      waiting = next;
      if (when === "frame") {
        frame ??= requestAnimationFrame(showWaiting);
        late ??= setTimeout(showWaiting, LATE_FRAME_MS);
      }
      return;
    }
    waiting = null;
    cancelFrame();
    set(next);
  },
}));
function cancelFrame() {
  if (frame !== null) { cancelAnimationFrame(frame); frame = null; }
  if (late !== null) { clearTimeout(late); late = null; }
}
function showWaiting() {
  cancelFrame();
  if (!waiting) return;
  const shown = waiting;
  waiting = null;
  useSession.setState(shown);
}
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => { if (!pageHidden()) showWaiting(); });
  // A picture of a window nobody sees (a locked screen) shows the conversation as it is.
  window.addEventListener(PAGE_EVENTS.snapshot, showWaiting);
}
/** The session as it is, with what waits to be shown. */
const sessionState = (): SessionState => waiting ?? useSession.getState();
// For inspection and tests: the session's state, and a way to put a state in front of the view.
(window as unknown as { __acpState: () => SessionState }).__acpState = sessionState;
(window as unknown as { __acpDispatch: (action: SessionAction) => void }).__acpDispatch = (action) => useSession.getState().dispatch(action);

function readToken(): string | null {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get("token");
  try {
    if (fromHash) sessionStorage.setItem("acp-token", fromHash);
    return fromHash ?? sessionStorage.getItem("acp-token");
  } catch {
    return fromHash;
  }
}

const sessionId = decodeURIComponent(location.pathname.match(/^\/thread\/([^/]+)/)?.[1] ?? "") || null;
const token = readToken();
/** The agent's name as the host serves the page (acp-host.ts withAgentName): the first frame has it. */
const AGENT_NAME = document.querySelector<HTMLMetaElement>('meta[name="acp-agent"]')?.content || null;
/** The app showed its own "opening" frame before this page (waited=1): the page goes on showing
 *  it as it was, without fading its line in again. */
if (new URLSearchParams(location.hash.slice(1)).get("waited") === "1") document.documentElement.dataset.waited = "true";
const themeParam = new URLSearchParams(location.search).get("theme");
const darkQuery = window.matchMedia?.("(prefers-color-scheme: dark)");
/** In Agents Next the app sets the look (data-theme and the rest, see view.css) before the page
 *  loads and on every change; in a browser the page follows the system. */
const IN_APP = () => document.documentElement.dataset.agentsNext === "native";
const applyTheme = () => {
  if (IN_APP()) return;
  document.documentElement.dataset.theme = themeParam === "dark" || themeParam === "light"
    ? themeParam
    : darkQuery?.matches ? "dark" : "light";
};
applyTheme();
darkQuery?.addEventListener?.("change", applyTheme);

/** A clock for what is shown while the agent works; ticks once a second only while needed. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  // Not while the page is hidden: it is right again the moment the page is shown.
  const visible = usePageVisible();
  useEffect(() => {
    if (!active || !visible) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, visible]);
  return now;
}

function Chevron({ className = "chev" }: { className?: string }) {
  return <svg className={className} viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>;
}
function Down() {
  return <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 4l2.5 2.5L7.5 4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>;
}

/** The scroll position as a thumb that shows while the page scrolls and fades a second after,
 *  and can be dragged. The native one stays on screen where scroll bars always show. */
function ScrollThumb({ target }: { target: React.RefObject<HTMLDivElement | null> }) {
  const thumb = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState<{ top: number; height: number } | null>(null);
  const [shown, setShown] = useState(false);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const element = target.current;
    if (!element) return;
    let hide: ReturnType<typeof setTimeout> | undefined;
    const measure = () => {
      const { scrollTop, scrollHeight, clientHeight } = element;
      if (scrollHeight <= clientHeight + 1) { setGeometry(null); return; }
      // Pulled past an end it gets shorter there, as the native one.
      const past = Math.max(0, -scrollTop, scrollTop - (scrollHeight - clientHeight));
      // On a phone it runs between the app's bar and the field, which lie over the page.
      const above = PHONE ? coveredTop() : 0;
      const style = PHONE ? getComputedStyle(element) : undefined;
      const below = style ? (parseFloat(style.getPropertyValue("--dock-space")) || 0) + (parseFloat(style.getPropertyValue("--keyboard")) || 0) : 0;
      const track = clientHeight - above - below;
      const height = Math.max(8, Math.max(28, (clientHeight / scrollHeight) * track) - past);
      const top = above + Math.min(1, Math.max(0, scrollTop / (scrollHeight - clientHeight))) * (track - height);
      setGeometry({ top, height });
    };
    // The view opens at the end of the conversation: that first scroll shows no thumb.
    const quietUntil = performance.now() + 600;
    const onScroll = () => {
      measure();
      if (performance.now() < quietUntil) return;
      setShown(true);
      clearTimeout(hide);
      hide = setTimeout(() => setShown(false), 1000);
    };
    measure();
    element.addEventListener("scroll", onScroll, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => { element.removeEventListener("scroll", onScroll); observer.disconnect(); clearTimeout(hide); };
  }, [target]);
  if (!geometry) return null;
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const element = target.current;
    if (!element) return;
    event.preventDefault();
    const startY = event.clientY;
    const startTop = element.scrollTop;
    const ratio = (element.scrollHeight - element.clientHeight) / (element.clientHeight - geometry.height);
    setDragging(true);
    const move = (moveEvent: PointerEvent) => { element.scrollTop = startTop + (moveEvent.clientY - startY) * ratio; };
    const up = () => { setDragging(false); window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <div ref={thumb} className={`scroll-thumb${shown ? " on" : ""}${dragging ? " drag" : ""}`}
      style={{ top: geometry.top, height: geometry.height }} onPointerDown={onPointerDown} aria-hidden="true" />
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <div className="notice">{children}</div>;
}

/** What the view says while it opens: the session it loads, or the agent it starts. */
function openingText(name: string | null = AGENT_NAME): string {
  return sessionId && sessionId !== "current" ? "Loading the session…" : `Starting ${name ?? "the agent"}…`;
}

/** How long an opening waits before its spinner and line fade in (view.css .opening-state), so a
 *  quick open shows none; and one turn of the spinner (--duration-spin). */
const OPENING_SHOWS_AFTER_MS = 300;
const SPIN_MS = 900;
/** When the opening on screen began. The view draws its opening again as it learns more (the
 *  host's info, the pane's session, the connection), each time as a new element: the next one goes
 *  on from there, its line not hidden and faded in again, its spinner not turned back. */
let openingSince: number | null = null;
let openingsShown = 0;
function useOpeningSince(): number {
  const [since] = useState(() => (openingSince ??= performance.now()));
  useEffect(() => {
    openingsShown += 1;
    return () => {
      openingsShown -= 1;
      // The opening that replaces this one has counted itself by then.
      setTimeout(() => { if (openingsShown === 0) openingSince = null; }, 0);
    };
  }, []);
  return since;
}

/**
 * The view while it opens: the field where it will be, empty, and above it, centred where the
 * conversation will be, the working spinner with one quiet line saying what the view waits for
 * (the design system's loading state). The conversation then comes in above the field and the
 * field does not move. Agents Next shows the same frame before the host is up
 * (WorkspaceACPViewOpening.swift), so its page and this one meet without a jump.
 */
function Opening({ text = openingText() }: { text?: string }) {
  const elapsed = performance.now() - useOpeningSince();
  // In the form the field then has (field-form.ts): nothing changes as it comes.
  const low = usePageSize((state) => state.slim);
  return (
    <div className="view opening" data-acp-opening="true">
      <div className="main">
        <div className="scroll-wrap"><div className="scroll" /></div>
        <div className="opening-state" role="status" style={{ animationDelay: `${OPENING_SHOWS_AFTER_MS - elapsed}ms` }}>
          <i className="opening-spin" aria-hidden="true" style={{ animationDelay: `${-(elapsed % SPIN_MS)}ms` }} /><span>{text}</span>
        </div>
        <div className={low && !FINGER ? "dock slim" : "dock"}><div className="inner">
          <div className={low || FINGER ? "box slim" : "box"}>
            <textarea className="input" rows={1} disabled tabIndex={-1}
              placeholder={AGENT_NAME ? `Ask ${AGENT_NAME}` : ""} />
            <div className="row">
              <span className="icon attach" aria-hidden="true">
                <svg viewBox="0 0 14 14"><path d="M7 2.5v9M2.5 7h9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
              </span>
              <span className="sp" />
              <span className="go off" aria-hidden="true">
                <svg viewBox="0 0 14 14"><path d="M7 11.5v-9M3 6.5l4-4 4 4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </span>
            </div>
          </div>
        </div></div>
      </div>
    </div>
  );
}

interface HostDiagnosticsReport {
  agent?: { id: string; name: string };
  agentInfo?: unknown;
  agentsCLI?: string;
  log?: string[];
  messages?: string[];
  [key: string]: unknown;
}

/** What went wrong, as the agent and the host say it, with the diagnostics to send on. */
function ErrorNotice({ title, error, agentName, onRetry, showsTerminal = false }: {
  title: string;
  error: { message: string; data?: string };
  agentName: string;
  onRetry?: () => void;
  /** In Agents Next, a link to the pane's terminal (where an agent that ended left its words). */
  showsTerminal?: boolean;
}) {
  const [report, setReport] = useState<HostDiagnosticsReport | null>(null);
  const [hostGone, setHostGone] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    hostJson<HostDiagnosticsReport>("/api/diagnostics").then(
      (value) => { setReport(value); setHostGone(false); },
      () => { setReport(null); setHostGone(true); },
    );
  }, [error]);
  // The agent's own last words: what its adapter printed on stderr (logged as "agent <pid>: …").
  const stderr = (report?.log ?? []).filter((line) => / agent \d+: /.test(line)).slice(-12)
    .map((line) => line.replace(/^\S+ agent \d+: /, ""));
  const copy = async () => {
    const latest = await hostJson<HostDiagnosticsReport>("/api/diagnostics").catch(() => report);
    const text = JSON.stringify({
      view: { page: `${location.origin}${location.pathname}`, at: new Date().toISOString(), userAgent: navigator.userAgent },
      error: { title, ...error },
      ...(latest ?? { host: "did not answer" }),
    }, null, 2);
    // A host that does not answer has nothing to add; in the app, the app adds what the host
    // left on disk (its log, its metadata) and copies the lot.
    if (!latest && OPEN_REVIEW_BESIDE) {
      location.href = `${APP_ACTIONS.copyDiagnostics}#${btoa(unescape(encodeURIComponent(text)))}`;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      document.body.append(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div className="notice error-notice">
      <div className="err">
        <strong>{title}</strong>
        <div>{error.message}</div>
        {error.data && <pre>{error.data}</pre>}
        {stderr.length > 0 && (<><div className="d">Last output from {agentName}:</div><pre>{stderr.join("\n")}</pre></>)}
        <div className="acts">
          {showsTerminal && inMacApp() && (
            <button type="button" className="link" onClick={() => { window.location.href = APP_ACTIONS.backToTerminal; }}>Show terminal</button>
          )}
          {hostGone && OPEN_REVIEW_BESIDE && (
            <button type="button" className="link" onClick={() => { location.href = APP_ACTIONS.restartViewHost; }}>Restart view</button>
          )}
          {onRetry && <button type="button" className="link" onClick={onRetry}>Reconnect</button>}
          <button type="button" className="link" onClick={() => void copy()}>{copied ? "Copied" : "Copy diagnostics"}</button>
        </div>
      </div>
    </div>
  );
}

const PRESENT: Record<string, string> = {
  "Read": "Reading", "Edited": "Editing", "Searched": "Searching", "Ran": "Running", "Fetched": "Fetching",
  "Thought": "Thinking", "Compacted": "Compacting", "Deleted": "Deleting", "Moved": "Moving", "Switched mode": "Switching mode",
};

/** How much of the work shows (⌃O): the level, and opening a command's output beside the pane. */
const DetailContext = createContext<{ level: DetailLevel; openOutput: (title: string, text: string) => void }>({ level: "steps", openOutput: () => {} });

/** How long a step or a run takes before its row says so. */
const NOTABLE_MS = 5000;

const FILE_KINDS = new Set(["read", "edit", "delete", "move"]);

function ToolLine({ call, cwd, failure = false }: { call: ToolCall; cwd: string; failure?: boolean }) {
  // An agent's own coordination command (spawn, send, report, close) shows as what it did.
  const agentEvent = call.kind === "execute" ? parseAgentCommand(commandOf(call) ?? "", toolOutput(call)) : null;
  if (agentEvent) return <AgentEventLine event={agentEvent} failed={call.status === "failed"} />;
  return <PlainToolLine call={call} cwd={cwd} failure={failure} />;
}

function PlainToolLine({ call, cwd, failure }: { call: ToolCall; cwd: string; failure: boolean }) {
  const { level, openOutput } = useContext(DetailContext);
  const host = useContext(ChipHostContext);
  const turnChanges = useContext(TurnChangesContext);
  // Open or closed is the reader's, kept by the step's id: updates and the step's end keep it.
  const chosen = useOpenedSteps((state) => state.opened[call.id]);
  const open = chosen ?? level === "everything";
  const setOpen = (value: boolean) => setOpenedStep(call.id, value);
  const { verb, target } = describeCall(call, cwd);
  const output = toolOutput(call);
  const diffCount = call.content.some((entry) => entry.type === "diff");
  const running = call.status === "pending" || call.status === "in_progress";
  let meta: ReactNode = null;
  const failed = call.status === "failed";
  if (failed) {
    const code = exitCode(call);
    meta = <span className="fail">failed{code !== null ? ` · exit ${code}` : ""}</span>;
  }
  else if (diffCount) {
    let added = 0;
    let removed = 0;
    const callChanges = changesForCall(call);
    for (const change of callChanges) { added += change.added; removed += change.removed; }
    const counts = <><span className="add">+{added}</span> <span className="del">−{removed}</span></>;
    // The counts open the changes, as a changed file's chip does (the turn's, which git counted
    // where it could, else this edit's); the file's chip in the row opens the file.
    const change = callChanges.length === 1 ? changeFor(turnChanges, callChanges[0].path) ?? callChanges[0] : undefined;
    meta = change && host
      ? <span className="counts" role="button" title="Show the changes" onClick={(event) => {
          event.stopPropagation();
          host.open(fileTarget(change.path, shortPath(change.path, cwd)), { alternate: false, change });
        }}>{counts}</span>
      : counts;
  } else if (call.startedAt !== undefined && call.endedAt !== undefined && call.kind === "execute") {
    // A time only where it says something: a step that took a while.
    if (call.endedAt - call.startedAt >= NOTABLE_MS) meta = duration(call.endedAt - call.startedAt);
  }
  // The row shows one line of the command or title; a longer one opens in full.
  const line = oneLine(target.replace(/`([^`]*)`/g, "$1"));
  const whole = line !== target.trim() ? target : null;
  const canOpen = canExpand(call, output, whole !== null);
  // The page a web step read, as a link's chip; the files a read or an edit acted on, as chips.
  const web = webStep(call);
  const page = web?.kind === "page" ? web.url : null;
  const files = !page && call.kind && FILE_KINDS.has(call.kind)
    ? [...new Set([...call.content.flatMap((entry) => (entry.type === "diff" ? [entry.path] : [])), ...call.locations.map((location) => location.path)])].slice(0, 3)
    : [];
  const title = call.kind === "execute" ? `${verb} ${line}` : line;
  return (
    <>
      <div className={`ln${canOpen ? " can-open" : ""}${failed ? " failed" : ""}${failure ? " failure" : ""}`} onClick={() => canOpen && setOpen(!open)} role={canOpen ? "button" : undefined} tabIndex={canOpen ? 0 : undefined}
        onKeyDown={(event) => { if (canOpen && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); setOpen(!open); } }}>
        {failed && <span className="fail-dot" aria-label="failed" />}
        {verb && <span className="v">{verb}</span>}
        {page
          ? <span className="t page"><Chip target={{ kind: "url", url: page }} label={pageName(page)} /></span>
          : files.length > 0
          ? <span className="t files">{files.map((path) => <NamedChip key={path} name={path} counts={false} fallback={<span>{shortPath(path, cwd)}</span>} />)}</span>
          : <span className="t" title={whole ? undefined : line}>{line}</span>}
        {canOpen && <Chevron />}
        {meta !== null && <span className="m">{meta}</span>}
      </div>
      {open && whole && <pre className="out cmd"><LinkedText text={whole} /></pre>}
      {open && output && <StepOutput text={output} running={running} onOpenBeside={() => openOutput(title, output)} />}
      {open && !output && <div className="out none">{running ? "Running · no output yet" : "No output"}</div>}
      {/* A failure is one line; its output opens on a click. The step under way shows its last lines
          on the running step's line below the steps, where they do not move the steps. */}
    </>
  );
}

/** A step's output, opened: while the step runs it grows as output comes and keeps its end in
 *  sight (unless the reader scrolled up in it); a click opens all of it beside the pane. */
function StepOutput({ text, running, onOpenBeside }: { text: string; running: boolean; onOpenBeside: () => void }) {
  const box = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  // A running step keeps its last 6000 characters in sight; a finished one its first.
  const shown = text.length <= 6000 ? text : running ? `…\n${text.slice(-6000)}` : `${text.slice(0, 6000)}\n…`;
  useLayoutEffect(() => {
    const element = box.current;
    if (element && running && atEnd.current) element.scrollTop = element.scrollHeight;
  }, [shown, running]);
  return (
    <pre ref={box} className={`out${OPEN_REVIEW_BESIDE ? " can-beside" : ""}`} title={OPEN_REVIEW_BESIDE ? "Open beside the pane" : undefined}
      onScroll={(event) => { const element = event.currentTarget; atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24; }}
      onClick={() => OPEN_REVIEW_BESIDE && !window.getSelection()?.toString() && onOpenBeside()}><LinkedText text={shown} /></pre>
  );
}

const REDUCED_MOTION = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** A running step's last lines. When the step ends they fold away over a quarter of a second
 *  rather than vanish, so what is below does not jump (at once with Reduce Motion). */
function LiveTail({ text, running }: { text: string; running: boolean }) {
  const [shown, setShown] = useState(running);
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    if (running) { setShown(true); setClosing(false); return; }
    if (!shown) return;
    if (REDUCED_MOTION) { setShown(false); return; }
    setClosing(true);
    const timer = setTimeout(() => { setShown(false); setClosing(false); }, 260);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);
  if (!shown) return null;
  return <pre className={`out tail${closing ? " closing" : ""}`} aria-hidden={closing}>{text}</pre>;
}

function changesForCall(call: ToolCall): FileChange[] {
  return changesOf([call]);
}

function StepLine({ step, cwd, live = false, whole = false }: { step: Step; cwd: string; live?: boolean; whole?: boolean }) {
  // Thinking and what the agent says along the way are markdown, as its answers are: Codex's
  // reasoning headers (**Checking row counts**) are a quiet bold line, `code` is code. Among the
  // steps both fold to one quiet line that opens on a click; Results (whole) shows only what the
  // agent says, so there it is shown whole.
  if (step.type === "thought") return <ThoughtLine step={step} live={live} />;
  if (step.type === "remark") {
    if (whole) {
      return (
        <div className="remark">
          <Suspense fallback={<p>{step.text}</p>}><Markdown text={step.text} streaming={live} fade={false} /></Suspense>
        </div>
      );
    }
    return <RemarkLine step={step} />;
  }
  return <ToolLine call={step.call} cwd={cwd} />;
}

/** Whether a one-line text is cut short (its ellipsis shows): then its row opens to show all of it. */
function useCutShort(text: string, shown = true): [React.RefObject<HTMLSpanElement | null>, boolean] {
  const element = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const span = element.current;
    if (!span) return;
    // Not laid out (a folded turn, a row opened that hides it): nothing to measure, keep the last.
    const measure = () => { if (span.isConnected && span.clientWidth > 0) setCut(span.scrollWidth > span.clientWidth + 1); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(span);
    return () => observer.disconnect();
  }, [text, shown]);
  return [element, cut];
}

/** What the agent said between its steps (Kiro and Claude narrate their work this way): one quiet
 *  line of its first words; a click shows all of it, a click on that folds it again. */
function RemarkLine({ step }: { step: Extract<Step, { type: "remark" }> }) {
  const { level } = useContext(DetailContext);
  const chosen = useOpenedSteps((state) => state.opened[step.id]);
  const { title } = thoughtSummary(step.text);
  const opened = chosen ?? level === "everything";
  const [line, cut] = useCutShort(title, !opened);
  const canOpen = step.text.includes("\n") || step.text !== title || cut;
  const open = canOpen && opened;
  const toggle = () => {
    // A drag that selected text is a selection, not a click.
    if (!canOpen || window.getSelection()?.toString()) return;
    setOpenedStep(step.id, !open);
  };
  const keys = (event: React.KeyboardEvent) => { if (canOpen && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); toggle(); } };
  if (open) {
    return (
      <div className="remark open" role="button" tabIndex={0} aria-expanded onClick={toggle} onKeyDown={keys}>
        <Suspense fallback={<p>{step.text}</p>}><Markdown text={step.text} streaming={false} fade={false} /></Suspense>
      </div>
    );
  }
  return (
    <div className="remark">
      <div className={`ln${canOpen ? " can-open" : ""}`} role={canOpen ? "button" : undefined} tabIndex={canOpen ? 0 : undefined}
        aria-expanded={canOpen ? false : undefined} onClick={toggle} onKeyDown={keys}>
        <span className="tp" ref={line}>{oneLine(title, 200)}</span>
        {canOpen && <Chevron />}
      </div>
    </div>
  );
}

/** Thinking, as Claude and Codex show it: one quiet line (Codex's header or the first words, and
 *  how long it took) that opens on a click. Everything (⌃O) shows it open; the reader's choice is
 *  kept by its id, as a step's is. */
function ThoughtLine({ step, live }: { step: Extract<Step, { type: "thought" }>; live: boolean }) {
  const { level } = useContext(DetailContext);
  const chosen = useOpenedSteps((state) => state.opened[step.id]);
  const { title, body } = thoughtSummary(step.text);
  // A thought of one line that shows whole has nothing more to show.
  const opened = chosen ?? level === "everything";
  const [line, cut] = useCutShort(title, !(opened && body === step.text));
  const canOpen = body.length > 0 && (body.includes("\n") || body !== title || cut);
  const open = canOpen && opened;
  const toggle = () => canOpen && setOpenedStep(step.id, !open);
  const writing = live && step.endedAt === undefined;
  return (
    <div className={`think${open ? " open" : ""}`}>
      <div className={`ln${canOpen ? " can-open" : ""}`} role={canOpen ? "button" : undefined} tabIndex={canOpen ? 0 : undefined}
        aria-expanded={canOpen ? open : undefined} onClick={toggle}
        onKeyDown={(event) => { if (canOpen && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); toggle(); } }}>
        {/* Open, the first words are the text's own first line: shown once, in the text. */}
        {!(open && body === step.text) && <span className="tp" ref={line}>{oneLine(title, 140)}</span>}
        {canOpen && <Chevron />}
      </div>
      {open && (
        <div className="think-body">
          <Suspense fallback={<p>{body}</p>}><Markdown text={body} streaming={writing} fade={false} /></Suspense>
        </div>
      )}
    </div>
  );
}

/** What the agent is writing after its last step, in a turn under way: where it will stay if
 *  another step follows (a remark), in the same element, so the next step changes nothing about
 *  it. It becomes the answer below the steps when the turn ends. */
function LiveText({ items }: { items: Turn["answer"] }) {
  return (
    <>
      {items.filter((item) => item.text.trim()).map((item) => (
        <div key={`remark-${item.id}`} className="remark writing">
          <Suspense fallback={<p>{item.text}</p>}><Markdown text={item.text} streaming fade /></Suspense>
        </div>
      ))}
    </>
  );
}

/** A tool call that joins a run of them on one line: what only looks (commands, reads, searches),
 *  not an edit, whose file and counts show on its row, nor a coordination command. */
function groupable(call: ToolCall): boolean {
  if (call.kind === "edit" || call.kind === "delete" || call.kind === "move" || call.kind === "switch_mode") return false;
  return !(call.kind === "execute" && parseAgentCommand(commandOf(call) ?? ""));
}

/** Many tool calls in a row as one line, "Ran 12 commands · read 3 files", that opens to their
 *  rows. It stays one line while the run grows, so the steps below it do not move. */
function GroupLine({ group, cwd }: { group: StepGroup; cwd: string }) {
  const { level } = useContext(DetailContext);
  const chosen = useOpenedSteps((state) => state.opened[group.id]);
  const open = chosen ?? level === "everything";
  const toggle = () => setOpenedStep(group.id, !open);
  const failed = group.calls.filter((call) => call.status === "failed").length;
  const starts = group.calls.flatMap((call) => (call.startedAt !== undefined ? [call.startedAt] : []));
  const ends = group.calls.flatMap((call) => (call.endedAt !== undefined ? [call.endedAt] : []));
  const took = starts.length && ends.length && Math.max(...ends) - Math.min(...starts) >= NOTABLE_MS ? duration(Math.max(...ends) - Math.min(...starts)) : null;
  return (
    <div className={`group${open ? " open" : ""}`}>
      <div className="ln can-open" role="button" tabIndex={0} aria-expanded={open} onClick={toggle}
        onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggle(); } }}>
        <span className="v">{groupSummary(group.calls)}</span>
        {failed > 0 && <span className="gf">· {failed} failed</span>}
        <Chevron />
        {took && <span className="m">{took}</span>}
      </div>
      {open && <div className="group-body">{group.steps.map((step) => <StepLine key={`${step.type}-${step.id}`} step={step} cwd={cwd} />)}</div>}
    </div>
  );
}

function Activity({ turn, working, stopped, cwd }: { turn: Turn; working: boolean; stopped: boolean; cwd: string }) {
  const { level } = useContext(DetailContext);
  const [open, setOpen] = useState(false);
  const timed = turn.startedAt !== undefined && turn.endedAt !== undefined && turn.endedAt - turn.startedAt >= 1000;
  if (turn.steps.length === 0) {
    return stopped && !working ? <div className="system-line">Stopped{timed ? ` after ${duration(turn.endedAt! - turn.startedAt!)}` : ""}</div> : null;
  }
  // While the agent works the steps stay as they are, whatever it says between them: what it
  // writes after a step shows below them and joins them when the next step starts, so nothing
  // folds and unfolds under the reader. Results shows only what it says; Steps everything it does;
  // a finished turn folds into one line (Everything keeps it open).
  if (working && level === "results") {
    // On a phone it is all in the turn's text (saidBelow).
    if (FINGER) return null;
    const remarks = turn.steps.filter((step) => step.type === "remark");
    return remarks.length > 0 || turn.answer.length > 0
      ? (
        <div className="trail remarks live-turn">
          {remarks.map((step) => <StepLine key={`${step.type}-${step.id}`} step={step} cwd={cwd} live whole />)}
          <LiveText items={turn.answer} />
        </div>
      )
      : null;
  }
  const isOpen = level === "everything" || (working && level === "steps") || open;
  const label = working
    ? "Working"
    : stopped ? `Stopped${timed ? ` after ${duration(turn.endedAt! - turn.startedAt!)}` : ""}` : turnSummary(turn);
  // Failures are counted on the folded line; only one the turn ended on shows outside it.
  const failedCount = working ? 0 : failedCalls(turn).length;
  const ending = isOpen || working ? null : endingFailure(turn);
  // Coordination (workers started, steered, reported to, closed) shows whatever the level.
  const coordinationCalls = isOpen ? [] : turn.steps.flatMap((step) =>
    step.type === "tool" && step.call.kind === "execute" && step.call.status !== "failed" && parseAgentCommand(commandOf(step.call) ?? "") ? [step.call] : []);
  return (
    <>
      <details className="quiet" open={isOpen} onToggle={(event) => { if (!working && level !== "everything") setOpen((event.target as HTMLDetailsElement).open); }}>
        <summary>{label}{failedCount > 0 && <span className="fail-count"> · {failedCount} failed</span>} <Chevron /></summary>
        <div className={`trail${working ? " live-turn" : ""}`}>
          {groupSteps(turn.steps, groupable, working).map((step) => step.type === "group"
            ? <GroupLine key={step.id} group={step} cwd={cwd} />
            : <StepLine key={`${step.type}-${step.id}`} step={step} cwd={cwd} live={working} />)}
          {working && !FINGER && <LiveText items={turn.answer} />}
        </div>
      </details>
      {coordinationCalls.length > 0 && (
        <div className="trail coordination">
          {coordinationCalls.map((call) => <ToolLine key={call.id} call={call} cwd={cwd} />)}
        </div>
      )}
      {ending && (
        <div className="trail failures">
          <ToolLine call={ending} cwd={cwd} failure />
        </div>
      )}
    </>
  );
}


/** After a turn: a check mark (drawn once, for a turn seen live), when it ended and what it
 *  changed (Peter, 2026-11-27: no Review, Commit and Undo buttons; a file's counts open its changes). */
function Receipt({ turn, cwd }: { turn: Turn; cwd: string }) {
  const changes = turn.changes;
  const added = changes.reduce((sum, change) => sum + change.added, 0);
  const removed = changes.reduce((sum, change) => sum + change.removed, 0);
  const live = turn.endedAt !== undefined;
  if (!live && changes.length === 0) return null;
  if (PAGE_OPTIONS.threadPresentation) return <ChangesAndFooter turn={turn} cwd={cwd} added={added} removed={removed} live={live} />;
  return (
    <div className={`receipt${live && Date.now() - turn.endedAt! < 4000 ? " draw" : ""}`}>
      <span className="done">
        <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3 7.4l2.6 2.6L11 4.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        {live ? clockTime(turn.endedAt!) : "Done"}
      </span>
      {changes.length > 0 && (
        <>
          <span className="delta">{changes.length === 1 ? "1 file" : `${changes.length} files`} <span className="add">+{added}</span> <span className="del">−{removed}</span></span>
          <span className="files">
            {changes.slice(0, 4).map((change) => <Chip key={change.path} target={fileTarget(change.path, shortPath(change.path, cwd))} />)}
            {changes.length > 4 && <span className="more">+{changes.length - 4}</span>}
          </span>
        </>
      )}
    </div>
  );
}

/** A project's page ends a turn with what changed, one row with each file a chip and its counts,
 *  then the footer, a check mark and the time (C1). */
function ChangesAndFooter({ turn, cwd, added, removed, live }: { turn: Turn; cwd: string; added: number; removed: number; live: boolean }) {
  const changes = turn.changes;
  return (
    <>
      {changes.length > 0 && (
        <div className="receipt changes-row">
          <span className="delta">{changes.length === 1 ? "1 file" : `${changes.length} files`} <span className="add">+{added}</span> <span className="del">−{removed}</span></span>
          {/* Each file's chip carries its own counts, which open its changes. */}
          {changes.map((change) => <Chip key={change.path} target={fileTarget(change.path, shortPath(change.path, cwd))} />)}
        </div>
      )}
      {/* A turn replayed from the session's history has no time: "Done". */}
      <div className={`receipt${live && Date.now() - turn.endedAt! < 4000 ? " draw" : ""}`}>
        <span className="done">
          <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3 7.4l2.6 2.6L11 4.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
          {live ? clockTime(turn.endedAt!) : "Done"}
        </span>
      </div>
    </>
  );
}

/** A time as the view shows it: HH:MM, local. */
function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Text you typed, with its inline Markdown drawn (you-text.tsx) and its ticket ids as their chips. */
function TypedText({ text }: { text: string }) {
  return <YouText text={text} plain={(part, key) => <TicketText key={key} text={part} />} />;
}

/** Text you typed, with its ticket ids as their chips (tickets.ts). */
function TicketText({ text }: { text: string }) {
  const rules = useTicketRules();
  const tokens = useMemo(() => typedTicketTokens(text, rules), [text, rules]);
  if (tokens.length === 0) return <>{text}</>;
  const parts: ReactNode[] = [];
  let at = 0;
  for (const token of tokens) {
    if (token.start > at) parts.push(text.slice(at, token.start));
    parts.push(<Chip key={token.start} target={{ kind: "ticket", id: token.id, url: token.href }} label={text.slice(token.start, token.end)} />);
    at = token.end;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
}

/** How a message of ours went, under its bubble (Peter, 2026-12-18): a sign for one steered into
 *  the turn under way, its word on hover; "Not sent" in words, with the agent's why when it gave
 *  one, Retry and Remove. Queued ones wait above the field (the dock), with the queue's sign. */
type YouMarkOf = { kind: "steered" | "steering" } | { kind: "unsent"; why?: string; detail?: string; onResend: () => void; onRemove: () => void };

function YouMark({ mark }: { mark: YouMarkOf }) {
  if (mark.kind !== "unsent") return <div className="you-mark"><MarkIcon sign={mark.kind} /></div>;
  return (
    <div className="you-mark unsent" role="alert">
      <span className="you-mark-text" title={mark.detail}>{mark.why ? `Not sent: ${mark.why}` : "Not sent"}</span>
      {" · "}<button type="button" className="link-button" onClick={mark.onResend}>Retry</button>
      {" · "}<button type="button" className="link-button" onClick={mark.onRemove}>Remove</button>
    </div>
  );
}

/** A message you sent, in the bubble a project's page draws too (you-bubble.tsx). */
function YouMessage({ text: written, pending, at, attachments: sent = [], mark }: { text: string; pending?: boolean; at?: number; attachments?: SentAttachment[]; mark?: YouMarkOf }) {
  // Files a message carries as @paths (queued, or sent into a thread) show as its attachments.
  const { text, attachments } = useMemo(() => {
    const found = attachedPaths(withoutContext(written));
    return found.attachments.length === 0 ? { text: found.text, attachments: sent } : { text: found.text, attachments: [...sent, ...found.attachments] };
  }, [written, sent]);
  return (
    <>
    {/* The time shows on hover, as in Claude; a message replayed from the session's history has
        none (the agent does not say when it was sent), so it shows none rather than a wrong one. */}
    <YouBubble text={text} attachments={attachments} className={pending ? "pending" : ""}
      head={at !== undefined && <span className="when you-when">{clockTime(at)}</span>}>
      <TypedText text={text} />
    </YouBubble>
    {mark && <YouMark mark={mark} />}
    </>
  );
}

/** What started a turn: your message, or what the coordination put there (a wake-up, a brief),
 *  or a turn started in the terminal (with its text when the agents CLI passed it on). */
function UserItem({ user }: { user: NonNullable<Turn["user"]> }) {
  // A thread page shows its brief under its top line (ThreadBrief), not again as a row.
  const briefOnTop = useOwnThread((state) => PAGE_OPTIONS.threadPresentation && Boolean(state.thread?.brief));
  const delivery = parseDelivery(user.text);
  const coordinator = useCoordination((state) => state.role === "coordinator");
  // Your own words the app sent for you (from a thread beside you): your message, as typed here.
  if (delivery?.from === "user" && delivery.words === "verbatim") return <UserWords file={delivery.file} summary={delivery.summary} at={user.at} steered={user.steered} />;
  if (delivery && coordinator && isTurnLine(delivery.summary)) return null;
  if (delivery && PAGE_OPTIONS.threadPresentation) {
    // A project's page (C1, C4): what started the turn is one event line, a chip and a plain verb,
    // never the message file behind it; a session starting ("Coordinator of …") never shows.
    if (delivery.kind === "start") return delivery.summary.startsWith("Coordinator of ") ? null : <StartRow file={delivery.file} at={user.at} />;
    return <DeliveryRow summary={delivery.summary} at={user.at} line />;
  }
  if (delivery?.kind === "start") return <StartRow file={delivery.file} at={user.at} />;
  if (delivery) return <DeliveryRow summary={delivery.summary} file={delivery.file} at={user.at} />;
  const brief = parseWorkerPrompt(user.text);
  // Its page has the brief on top, also while it is still read.
  if (brief) return (briefOnTop || PAGE_OPTIONS.threadPresentation) && !brief.respawn ? null : <BriefRow task={brief.task} brief={brief.brief} prompt={user.text} respawn={brief.respawn} />;
  if (user.external) {
    return user.text
      ? <div className="you external with-text"><span className="from">From the terminal</span><TypedText text={user.text} /></div>
      : <div className="you external">Sent from the terminal</div>;
  }
  return <SentMessage user={user} />;
}

function UserWords({ file, summary, at, steered }: { file?: string; summary: string; at?: number; steered?: boolean }) {
  return <YouMessage text={useUserWords(file, summary)} at={at} mark={steered ? { kind: "steered" } : undefined} />;
}

/** A message of ours, with what it attaches under it. */
function SentMessage({ user }: { user: NonNullable<Turn["user"]> }) {
  const shown = useMemo(() => shownMessage(user.text, user.attachments), [user.text, user.attachments]);
  const dispatch = useSession((s) => s.dispatch);
  const { unsent } = user;
  const mark: YouMarkOf | undefined = unsent
    ? {
      // A broken connection is said on hover; the agent's own words, where it refused it, in the line.
      kind: "unsent", ...(unsent.closed ? { detail: "The connection broke before it went" } : { why: unsent.why }),
      onRemove: () => dispatch({ type: "dropUnsent", id: user.id }),
      // Sent anew from the field's own way (a prompt, a steer or the queue, as the agent is now),
      // with its words and files, leaving what is written in the field as it is.
      onResend: () => {
        dispatch({ type: "dropUnsent", id: user.id });
        window.dispatchEvent(new CustomEvent(PAGE_EVENTS.resend, { detail: { text: withoutContext(user.text), attachments: user.attachments } }));
      },
    }
    : user.steered ? { kind: user.steering === undefined ? "steered" : "steering" } : undefined;
  return <YouMessage text={shown.text} pending={(user.local && !user.answered && !unsent) || user.steering !== undefined} at={user.at} attachments={shown.attachments} mark={mark} />;
}

/** One turn; drawn again only when its props change (a streamed chunk changes the last turn). */
const TurnView = memo(function TurnView({ turn: written, last, working, cwd }: { turn: Turn; last: boolean; working: boolean; cwd: string }) {
  const streaming = last && working;
  const stopped = useSession((s) => s.stoppedTurns?.includes(written.id) ?? false);
  // In a project's agent, and in any turn the agents' messages began, the "·" a quiet turn ends on is
  // a mark for the CLI: it does not show, and a turn of only that has no answer.
  const inProject = useCoordination((state) => state.role !== undefined);
  const delivery = useMemo(() => (written.user ? parseDelivery(written.user.text) : null), [written.user]);
  const woken = Boolean(delivery && delivery.from !== "user");
  const turn = useMemo(() => {
    const answer = inProject || woken ? withoutQuietMark(written.answer) : written.answer;
    return answer === written.answer ? written : { ...written, answer };
  }, [written, inProject, woken]);
  const answerText = useMemo(() => turn.answer.map((item) => item.text).join("\n"), [turn.answer]);
  const { level } = useContext(DetailContext);
  // What it asked with its question tool is a card of its own (TurnQuestions), not a step.
  const worked = useMemo(() => {
    const steps = turn.steps.filter((step) => step.type !== "tool" || !askedByTool(step.call));
    return steps.length === turn.steps.length ? turn : { ...turn, steps };
  }, [turn]);
  // A turn a wake or message of the agents began that answers nothing (a coordinator's wake that
  // needs nothing from you): not shown at Results, one quiet row at Steps (Peter, 2026-11-23); in
  // a coordinator's pane not at all, as it is woken for every message in its threads (2026-11-27).
  const coordinator = useCoordination((state) => state.role === "coordinator");
  // A coordinator's turn a wake began that it ended with `agents quiet` leaves no trace, whatever
  // its answer says (Peter, 2026-12-02), and one a wake began shows only once it ended with an
  // answer, so a turn that goes quiet never shows at all while it runs. An answer to the user's
  // own message always shows.
  const endedQuiet = coordinator && woken && ranQuiet(turn);
  if (coordinator && woken && (endedQuiet || (streaming && delivery?.kind !== "start"))) return null;
  const quiet = woken && !answerText.trim() && !streaming;
  if (quiet && (level === "results" || coordinator)) return null;
  if (quiet && level === "steps") return <UserItem user={turn.user!} />;
  // A thread page has no steps, so its answer shows as it comes.
  const said = PAGE_OPTIONS.threadPresentation ? turn.answer : saidBelow(turn, { working: streaming, phone: FINGER, results: level === "results" });
  return (
    <TurnChangesContext.Provider value={turn.changes}>
      {turn.user && <UserItem user={turn.user} />}
      {PAGE_OPTIONS.threadPresentation
        ? <WorkLine turn={worked} working={streaming} cwd={cwd} />
        : <Activity turn={worked} working={streaming} stopped={stopped} cwd={cwd} />}
      <TurnQuestions turn={turn} />
      {said.length > 0 && (
        <div className="say answer">
          {said.map((item, index) => (
            <Suspense key={item.id} fallback={<p className="plain">{item.text}</p>}>
              {item.text && <Markdown text={item.text} streaming={streaming && index === said.length - 1} />}
              {item.images && item.images.length > 0 && (
                <div className="sent-images">
                  {item.images.map((image, imageIndex) => <img key={imageIndex} alt="" src={`data:${image.mimeType};base64,${image.data}`} />)}
                </div>
              )}
            </Suspense>
          ))}
        </div>
      )}
      {!streaming && answerText && <ResultStrip answer={answerText} changes={turn.changes} version={String(turn.endedAt ?? "")} />}
      {!streaming && (turn.answer.length > 0 || turn.changes.length > 0) && <Receipt turn={turn} cwd={cwd} />}
    </TurnChangesContext.Provider>
  );
});

/** What the agent asked with its question tool in the turn, where it asked: to answer while it waits,
 *  then with what was chosen, as on a thread's page (question-card.tsx). */
function TurnQuestions({ turn }: { turn: Turn }) {
  const waiting = useSession((s) => s.questions);
  const answer = useContext(AnswerQuestionContext);
  const asked = turn.steps.flatMap((step) => {
    const found = step.type === "tool" ? askedByTool(step.call) : undefined;
    return found && step.type === "tool" ? [{ ...found, call: step.call }] : [];
  });
  return asked.map(({ call, questions, said }) => {
    const open = waiting.find((request) => request.toolCallId === call.id);
    // Asked, and the form has not come yet: it does in a moment.
    if (!open && !said && call.status !== "failed" && call.status !== "completed") return null;
    const picks = picksOf(questions, said);
    return (
      <Fragment key={call.id}>
        <QuestionCard head="Claude" questions={open?.asked ?? questions} send={(text) => open && answer(open.id, text)}
          answer={open ? undefined : { at: "", ...(picks ? { picks } : {}), ...(said ? {} : { closed: "Not answered" }) }} />
        {!open && said && !picks && <YouMessage text={said} />}
      </Fragment>
    );
  });
}

/** Those of an agent of the agent's own, whose calls are not in the conversation. */
function OtherQuestions({ requests }: { requests: QuestionRequest[] }) {
  const calls = useSession((s) => s.toolCalls);
  const answer = useContext(AnswerQuestionContext);
  return requests.filter((request) => !request.toolCallId || !calls[request.toolCallId] || !askedByTool(calls[request.toolCallId]))
    .map((request) => <QuestionCard key={request.id} head="Claude" questions={request.asked} send={(text) => answer(request.id, text)} />);
}

const AnswerQuestionContext = createContext<(id: string, said: string) => void>(() => {});

/** The step the agent is on, as one shimmering line. */
function CurrentStep({ turn, now, cwd }: { turn: Turn | undefined; now: number; cwd: string }) {
  const { openOutput } = useContext(DetailContext);
  const step = turn?.steps.at(-1);
  let text = "Thinking";
  let since = turn?.startedAt;
  // The step under way opens here as in the steps: one open state for both, by its id. One the
  // reader opened stays here, open, when it ends, until the agent takes its next step.
  const last = turn && turn.answer.length === 0 && step?.type === "tool" ? step.call : null;
  const lastRunning = last !== null && last.status !== "completed" && last.status !== "failed";
  const lastOpen = useOpenedSteps((state) => (last ? state.opened[last.id] === true : false));
  const call = last && (lastRunning || lastOpen) ? last : null;
  const open = call !== null && lastOpen;
  if (turn && turn.answer.length > 0) text = "Writing";
  else if (call) {
    const { verb, target } = describeCall(call, cwd);
    text = `${lastRunning ? PRESENT[verb] ?? verb : verb} ${target}`.trim();
    since = lastRunning ? call.startedAt ?? since : since;
  }
  const output = call ? toolOutput(call) : "";
  const toggle = () => call && setOpenedStep(call.id, !open);
  return (
    <>
      <div className={`current${call ? " can-open" : ""}`} role={call ? "button" : undefined} tabIndex={call ? 0 : undefined}
        aria-expanded={call ? open : undefined} title={call ? (open ? "Hide the output" : "Show the command's output") : undefined}
        onClick={toggle} onKeyDown={(event) => { if (call && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); toggle(); } }}>
        <span className="shim"><ShimmerText text={text} />{since !== undefined && <span className="m">{duration(now - since)}</span>}</span>
        {call && <Chevron />}
      </div>
      {/* A command that runs a while shows its last lines here, below the steps, so the steps
          above do not move as quick ones come and go. */}
      {call && !open && lastRunning && output && call.startedAt !== undefined && now - call.startedAt >= 2000 && (
        <div className="trail current-out tail-out"><LiveTail text={lastLines(output, 3).join("\n")} running /></div>
      )}
      {call && open && (
        <div className="trail current-out">
          {output
            ? <StepOutput text={output} running={lastRunning} onOpenBeside={() => openOutput(text, output)} />
            : <div className="out none">{lastRunning ? "Running · no output yet" : "No output"}</div>}
        </div>
      )}
    </>
  );
}

/** The open permission cards. One answered with the pointer over them leaves its space, so the next
 *  stays where it is; the space goes when the pointer leaves them, or the turn is over. */
function Asks({ requests, agentName, session, cwd, working, scroller, holding }: {
  requests: PermissionRequest[]; agentName: string; session: Pick<AcpSession, "answerPermission">; cwd: string;
  working: boolean; scroller: RefObject<HTMLDivElement | null>; holding: RefObject<boolean>;
}) {
  const list = useRef<HTMLDivElement>(null);
  const pointerIn = useRef(false);
  const heights = useRef(new Map<string, number>());
  // The request answered by a click: the pointer rests in its space.
  const resting = useRef<string | null>(null);
  const heldTop = useRef<number | null>(null);
  const places = useRef<AskPlace[]>([]);
  const [, redraw] = useState(0);
  places.current = askPlaces(places.current, requests.map((request) => request.id), pointerIn.current && working, heights.current, resting.current);
  const holds = places.current.some((place) => place.held !== undefined);
  // A second card comes below the first and the view does not follow it to the end: a card that
  // is drawn never moves (the pointer may be on its Allow).
  holding.current = holds || places.current.length > 1;
  useLayoutEffect(() => {
    const element = list.current;
    // Without a card nothing is measured: the conversation draws often while it streams.
    if (!element || places.current.length === 0) { heldTop.current = null; return; }
    for (const child of Array.from(element.children)) {
      const id = (child as HTMLElement).dataset.ask;
      if (id) heights.current.set(id, (child as HTMLElement).offsetHeight);
    }
    // What comes above the held space while it is held scrolls up instead of pushing it down. Its
    // place in the conversation is what is compared, so the user's own scrolling stays theirs.
    const box = scroller.current;
    if (!box) return;
    const place = placeTop(element) + box.scrollTop;
    if (holds && heldTop.current !== null && place !== heldTop.current) box.scrollTop += place - heldTop.current;
    heldTop.current = place;
  });
  return (
    <div className="asks" ref={list}
      onPointerEnter={() => { pointerIn.current = true; }}
      onPointerLeave={() => { pointerIn.current = false; redraw((count) => count + 1); }}>
      {places.current.map((place) => {
        const request = requests.find((candidate) => candidate.id === place.id);
        if (!request) return <div key={place.id} className="ask-space" style={{ height: place.held }} aria-hidden="true" />;
        return (
          <div key={place.id} data-ask={place.id} style={place.room === undefined ? undefined : { minHeight: place.room }}>
            <AskCard request={request} agentName={agentName} answer={(optionId) => answerAsk(session, request.id, optionId)} gitSummary={gitSummary} focused={request === requests[0]} cwd={cwd} onClicked={() => { resting.current = request.id; }} />
          </div>
        );
      })}
    </div>
  );
}

interface MentionHit { kind: "file" | "pane"; path: string; note?: string }

/** A host's answer other than 200, with its message when it gave one. */
class HostAnswer extends Error {
  constructor(readonly status: number, readonly hostMessage?: string) {
    super(`host answered ${status}`);
  }
}

/** What a git command does, in plain words, read from git by the host (a permission card's line). */
function gitSummary(command: string): Promise<string | null> {
  return hostJson<{ summary: string | null }>(`/api/git/summary?command=${encodeURIComponent(command)}`).then((value) => value.summary);
}

async function hostJson<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, body === undefined
    ? { headers: { Authorization: `Bearer ${token}` } }
    : { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) {
    const message = ((await response.json().catch(() => ({}))) as { message?: unknown }).message;
    throw new HostAnswer(response.status, typeof message === "string" ? message : undefined);
  }
  return response.json() as Promise<T>;
}

/** The host did not answer at all for a while: it ended. */
class HostSilent extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

// The app's context menu opens a link beside the pane through the view's host (Open Beside).
definePageEntry(PAGE_ENTRIES.openBeside, (url: string) => {
  void hostJson("/api/open-page", { url }).catch(() => window.open(url, "_blank"));
});

/** Sends a message to Agents Next, if the view is in it. */
function postToApp(handler: AppHandler, body: Record<string, unknown>): boolean {
  const target = appHandler(handler);
  if (!target) return false;
  target.postMessage(body);
  return true;
}

/** Whether the view is in Agents Next on the Mac, which takes the view's links and actions. */
function inMacApp(): boolean {
  return Boolean(appHandler(APP_HANDLERS.link));
}

/** Whether Agents Next opens another conversation in the pane for the view (/resume, /new): it
 *  runs the resume its Conversations runs, and the pane stays in the view. */
function conversationsInApp(): boolean {
  return Boolean(appHandler(APP_HANDLERS.conversation));
}

/** A conversation Agents Next is opening in the pane: the view says so, calmly, until the app
 *  shows the view of it (the pane's agent starts again, and its host with it). The app calls
 *  __agentsNextConversationFailed when it did not (with why, or null when it showed the pane that
 *  has the conversation), and the view is back as it was. */
const useOpeningConversation = create<{ text: string | null; failure: string | null }>(() => ({ text: null, failure: null }));
definePageEntry(PAGE_ENTRIES.conversationFailed, (message: string | null) => {
  useOpeningConversation.setState({ text: null, failure: message || null });
});

/** The app commands the page's agent waits for the user's yes on (app-asks.ts), as the app hands
 *  them; they show among the view's permission cards, and on a record page in its flow. */
definePageEntry(PAGE_ENTRIES.applyAppConsent, applyAppAsks);

/** Answers a card: an app ask's goes to the app (which runs the command or tells the agent no),
 *  the agent's own to its session. */
function answerAsk(session: Pick<AcpSession, "answerPermission">, requestId: string, optionId: string | null): void {
  if (!answerAppAsk(requestId, optionId)) session.answerPermission(requestId, optionId);
}

type SlashItem =
  | { kind: "command"; command: SlashCommand }
  | { kind: "choice"; choice: Choice; current: boolean }
  | { kind: "conversation"; conversation: PaneConversation }
  /** A line of the list that is not a choice: loading, nothing there. */
  | { kind: "status"; text: string };

/** The pane's conversations while /resume lists them, asked of the host each time it opens. */
function usePaneHistory(active: boolean): PaneHistory | { problem: string } | null {
  const [history, setHistory] = useState<PaneHistory | { problem: string } | null>(null);
  useEffect(() => {
    if (!active) { setHistory(null); return; }
    let cancelled = false;
    hostJson<PaneHistory>("/api/history?limit=50").then(
      (value) => { if (!cancelled) setHistory(value); },
      (error: unknown) => { if (!cancelled) setHistory({ problem: error instanceof Error ? error.message : String(error) }); },
    );
    return () => { cancelled = true; };
  }, [active]);
  return history;
}

/** What @ can add: the project's files, and the other panes of the pane's tmux session. */
function useMentionSearch(query: string | null): MentionHit[] {
  const [hits, setHits] = useState<MentionHit[]>([]);
  const panes = useRef<Promise<Array<{ id: string; command: string; title: string }>> | null>(null);
  useEffect(() => {
    if (query === null || !token) { setHits([]); panes.current = null; return; }
    panes.current ??= hostJson<{ panes: Array<{ id: string; command: string; title: string }> }>("/api/panes")
      .then((value) => value.panes, () => []);
    let cancelled = false;
    const timer = setTimeout(() => {
      const lower = query.toLowerCase();
      Promise.all([
        hostJson<{ files: string[] }>(`/api/files?q=${encodeURIComponent(query)}`).then((value) => value.files, () => [] as string[]),
        panes.current!,
      ]).then(([files, paneList]) => {
        if (cancelled) return;
        const paneHits = paneList
          .filter((pane) => !lower || `${pane.id} ${pane.command} ${pane.title}`.toLowerCase().includes(lower))
          .slice(0, 4)
          .map((pane): MentionHit => ({ kind: "pane", path: pane.id, note: pane.title && pane.title !== pane.command ? `${pane.command} · ${pane.title}` : pane.command }));
        setHits([...files.slice(0, paneHits.length > 0 ? 6 : 8).map((path): MentionHit => ({ kind: "file", path })), ...paneHits]);
      });
    }, 60);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query]);
  return hits;
}

/** The @ word under the caret, if the caret is in one. */
function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = before.match(/(^|\s)@([^\s@]*)$/);
  return match ? { start: caret - match[2].length - 1, query: match[2] } : null;
}

interface QueuedMessage { id: string; text: string; at: string; state: "queued" | "offered" }

/** The pane's queue of messages for after the turn, as its host keeps it, kept current. A message
 *  the agent took from its steer inbox shows in the conversation as what you sent. */
function useHostQueue(): QueuedMessage[] {
  const [items, setItems] = useState<QueuedMessage[]>([]);
  const dispatch = useSession((s) => s.dispatch);
  useEffect(() => {
    if (!token) return;
    let live = true;
    hostJson<{ items: QueuedMessage[] }>("/api/queue").then((value) => { if (live) setItems(value.items); }, () => {});
    const events = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
    events.addEventListener("queue", (event) => setItems((JSON.parse((event as MessageEvent<string>).data) as { items: QueuedMessage[] }).items));
    events.addEventListener("steered", (event) => {
      const { text } = JSON.parse((event as MessageEvent<string>).data) as { text: string };
      dispatch({ type: "steered", blocks: [{ type: "text", text }], at: Date.now() });
    });
    return () => { live = false; events.close(); };
  }, [dispatch]);
  return items;
}

/** How the agent takes a message during its turn: over ACP (Codex, Claude), through the pane's
 *  steer inbox (Pi, with the agents extension), or not at all (it waits for the turn's end). */
function useSteerWay(session: AcpSession): "acp" | "inbox" | "none" | undefined {
  const [way, setWay] = useState<"acp" | "inbox" | "none">();
  const working = useSession((s) => s.prompting || attention(s) === "working");
  useEffect(() => {
    let live = true;
    void session.steering().then(async (acp) => {
      if (acp) return "acp" as const;
      const inbox = await hostJson<{ inbox: boolean }>("/api/steer").then((value) => value.inbox, () => false);
      return inbox ? "inbox" as const : "none" as const;
    }).then((next) => { if (live) setWay(next); });
    return () => { live = false; };
    // The agent's extension says it takes steered messages once its session runs: look again
    // when a turn starts.
  }, [session, working]);
  return way;
}

/** The session's context, a ring of how full it is and its tokens, and what it has cost so far. */
function Dock({ session, info, now, onHeight, onSend, onEnd, scroller, level, onCycleLevel, opening, placeholder }: {
  session: AcpSession; info: HostInfo; now: number; onHeight: (height: number) => void; onSend: () => void; level: DetailLevel; onCycleLevel: () => void;
  /** The conversation, and what to do once the arrow has brought it to its end. */
  scroller: RefObject<HTMLDivElement | null>; onEnd: () => void;
  /** The agent still opens the session: what the row says meanwhile. */
  opening?: string;
  /** What the empty field asks while the agent rests, in place of its own words. */
  placeholder?: string;
}) {
  const [draft, setDraft] = useDraft();
  const [notice, setNotice] = useState<string | null>(null);
  // The field, its files, its microphone and Send: the composer every page shares (composer.tsx).
  const composer = useComposer({ draft, setDraft, onNotice: setNotice });
  const { attachments, setAttachments, input } = composer;
  const dock = useRef<HTMLDivElement>(null);
  // The conversation leaves room under its end for the field floating over it.
  useLayoutEffect(() => {
    const element = dock.current;
    if (!element) return;
    const observer = new ResizeObserver(() => onHeight(element.offsetHeight));
    observer.observe(element);
    onHeight(element.offsetHeight);
    return () => observer.disconnect();
  }, [onHeight]);
  // Quote in Reply, from the app's context menu: the selection goes into the field as a quote.
  useEffect(() => {
    const onQuote = (event: Event) => {
      const text = (event as CustomEvent<{ text?: string }>).detail?.text ?? "";
      setDraft((current) => quoted(text, current));
      requestAnimationFrame(() => {
        const element = input.current;
        if (!element) return;
        element.focus();
        element.setSelectionRange(element.value.length, element.value.length);
      });
    };
    window.addEventListener(PAGE_EVENTS.quote, onQuote);
    return () => window.removeEventListener(PAGE_EVENTS.quote, onQuote);
  }, []);
  // Welcome's start prompt, from the app: in the field, not sent, with the caret at its end.
  useEffect(() => {
    definePageEntry(PAGE_ENTRIES.setDraft, (text: unknown) => {
      const element = input.current;
      if (typeof text !== "string" || !element) return false;
      if (element.value) return true;
      setDraft(text);
      setCaret(text.length);
      session.wake();
      requestAnimationFrame(() => {
        element.focus();
        element.setSelectionRange(element.value.length, element.value.length);
      });
      return true;
    });
    return () => definePageEntry(PAGE_ENTRIES.setDraft, undefined);
  }, [session]);
  // The app gave the pane the keys itself (New Project, Open <project>): what is typed next is the
  // prompt. Something in the page that has the keys keeps them.
  useEffect(() => {
    const focusField = () => {
      const active = document.activeElement;
      if (active && active !== document.body) return active === input.current;
      input.current?.focus();
      return document.activeElement === input.current;
    };
    definePageEntry(PAGE_ENTRIES.focusField, focusField);
    // A phone's field opens as it is tapped: focused as the page comes, it would stand open over it.
    if (!FINGER && document.hasFocus()) focusField();
    return () => definePageEntry(PAGE_ENTRIES.focusField, undefined);
  }, []);
  const dictation = composer.dictation;
  // Messages for after the turn, kept by the pane's host (a reload keeps them, every view of the
  // pane shows the same), and how the agent takes a message during its turn.
  const queue = useHostQueue();
  const steerWay = useSteerWay(session);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [selectedHit, setSelectedHit] = useState(0);
  const prompting = useSession((s) => s.prompting);
  const working = useSession((s) => attention(s) === "working");
  const asking = useSession((s) => s.permissions.length > 0);
  // A question of the agent's tool waits: what is written answers it.
  const question = useSession((s) => s.questions[0]);
  const agentOptions = useSession((s) => s.configOptions);
  const models = useSession((s) => s.models);
  // An agent that offers its models in the session's `models` field (Kiro's v2 engine) gets the
  // same model picker as one with a model config option.
  const configOptions = useMemo(() => withModels(agentOptions, models), [agentOptions, models]);
  const modes = useSession((s) => s.modes);
  const usage = useSession((s) => s.usage);
  const turnStart = useSession((s) => {
    const last = [...s.items].reverse().find((item) => item.type === "user");
    return last?.at;
  });
  const hits = useMentionSearch(mention ? mention.query : null);
  const agentName = info.agent.name;

  // "/" at the start lists the agent's commands and the view's own; after a view command that
  // sets something, its choices.
  const agentCommands = useSession((s) => s.commands);
  const [caret, setCaret] = useState(0);
  const [slashClosed, setSlashClosed] = useState(false);
  const [selectedSlash, setSelectedSlash] = useState(0);
  const commands = useMemo(
    () => allCommands(agentCommands, viewCommands({ configOptions, modes, inApp: inMacApp(), conversations: conversationsInApp() })),
    [agentCommands, configOptions, modes],
  );
  const slash = slashDraft(draft, caret);
  const slashCommand = slash?.stage === "args" ? commands.find((command) => command.name === slash.name) : undefined;
  const slashTarget = slashCommand?.view ? optionTarget(slashCommand.view, configOptions, modes) : null;
  const pickingConversation = !slashClosed && slash?.stage === "args" && slashCommand?.view === "resume";
  const history = usePaneHistory(pickingConversation);
  const conversationItems = (args: string): SlashItem[] => {
    if (!history) return [{ kind: "status", text: "Loading conversations…" }];
    if ("problem" in history) return [{ kind: "status", text: `The conversations could not be listed: ${history.problem}` }];
    const found = filterConversations(history.sessions, args);
    if (found.length > 0) return found.map((conversation): SlashItem => ({ kind: "conversation", conversation }));
    return [{ kind: "status", text: args.trim() ? `No conversation matches "${args.trim()}".` : `No earlier conversations with ${agentName} in this folder.` }];
  };
  const slashItems: SlashItem[] = slashClosed || !slash ? []
    : slash.stage === "name" ? filterCommands(commands, slash.query).map((command): SlashItem => ({ kind: "command", command }))
    : pickingConversation ? conversationItems(slash.args)
    : slashTarget ? filterChoices(slashTarget.choices, slash.args).map((choice): SlashItem => ({ kind: "choice", choice, current: choice.value === slashTarget.current }))
    : [];
  // The app could not open a conversation: the view is back, and says why.
  const openFailure = useOpeningConversation((s) => s.failure);
  useEffect(() => {
    if (!openFailure) return;
    setNotice(openFailure);
    useOpeningConversation.setState({ failure: null });
  }, [openFailure]);
  const slashHint = !slashClosed && slash?.stage === "args" && !slash.args && !slashTarget ? slashCommand?.hint : undefined;
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  // @path names a file, @%3 a pane: a file goes as a link, a pane as what it shows now.
  const blocksFor = useCallback(async (text: string): Promise<ContentBlock[]> => {
    const blocks: ContentBlock[] = [{ type: "text", text }];
    for (const match of text.matchAll(/(?:^|\s)@([^\s@]+)/g)) {
      const path = match[1];
      if (/^%\d+$/.test(path)) {
        const shown = await hostJson<{ text: string }>(`/api/panes/${encodeURIComponent(path)}/text`).catch(() => null);
        if (shown) blocks.push({ type: "resource", resource: { uri: `tmux://pane/${path}`, mimeType: "text/plain", text: shown.text } });
      } else {
        const absolute = path.startsWith("/") ? path : `${info.cwd.replace(/\/$/, "")}/${path}`;
        blocks.push({ type: "resource_link", uri: `file://${absolute}`, name: path.split("/").pop() ?? path });
      }
    }
    return blocks;
  }, [info.cwd]);

  // A queued message goes once the turn ends, from the one view that takes it from the host.
  const taking = useRef(false);
  useEffect(() => {
    const next = queue.find((item) => item.state === "queued" && item.id !== editing?.id);
    if (prompting || working || !next || taking.current) return;
    taking.current = true;
    hostJson<{ item: QueuedMessage }>(`/api/queue/${next.id}/take`, {})
      .then(({ item }) => blocksFor(item.text).then((blocks) => session.prompt(blocks)), () => {})
      .finally(() => { taking.current = false; });
  }, [prompting, working, queue, editing, session, blocksFor]);

  const setField = (text: string) => {
    setDraft(text);
    setCaret(text.length);
    setSelectedSlash(0);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(text.length, text.length);
    });
  };

  /** Another conversation in the pane: the app opens it (as its Conversations does) and the pane
   *  stays in the view. An agent at work is not switched, as the view toggle does not. */
  const switchBlocked = prompting || working || asking || question !== undefined;
  const busyLine = `${agentName} is working – switch conversations when it is done.`;
  const openConversation = (conversation: PaneConversation) => {
    const pick = pickConversation(conversation);
    if (pick.kind === "current") { setField(""); setNotice("That conversation is the one open here."); return; }
    if (pick.kind === "show") { setField(""); setNotice(null); postToApp(APP_HANDLERS.conversation, { action: "show", pane: pick.pane }); return; }
    if (pick.kind === "elsewhere") { setNotice(`That conversation is ${pick.label}: close it there to open it here.`); return; }
    if (switchBlocked) { setNotice(busyLine); return; }
    setField("");
    setNotice(null);
    useOpeningConversation.setState({ text: `Opening ${conversation.title}…`, failure: null });
    postToApp(APP_HANDLERS.conversation, {
      action: "open",
      agent: history && !("problem" in history) ? history.agent : undefined,
      sessionId: conversation.sessionId,
      title: conversation.title,
      resumeTarget: conversation.resumeTarget ?? conversation.sessionId,
      resumeTargetKind: conversation.resumeTargetKind ?? "session-id",
    });
  };

  /** Runs one of the view's own commands; a failed one keeps the field and says why. */
  const runView = (id: ViewCommandId, arg: string) => {
    const done = () => { setField(""); setNotice(null); };
    if (id === "resume") {
      // Enter with nothing in the list to pick: the list shows what is there.
      if (!arg.trim()) { setField(`/${slashCommand?.name ?? "resume"} `); return; }
      setNotice(`No conversation matches "${arg.trim()}".`);
      return;
    }
    if (id === "new") {
      if (switchBlocked) { setNotice(busyLine); return; }
      done();
      useOpeningConversation.setState({ text: "Starting a new conversation…", failure: null });
      postToApp(APP_HANDLERS.conversation, { action: "new" });
      return;
    }
    if (id === "terminal") {
      done();
      window.location.href = APP_ACTIONS.backToTerminal;
      return;
    }
    if (id === "changes") {
      let count = 0;
      window.dispatchEvent(new CustomEvent(PAGE_EVENTS.reviewConversation, { detail: { answer: (found: number) => { count = found; } } }));
      if (count === 0) { setNotice("Nothing has changed in this conversation yet."); return; }
      done();
      return;
    }
    const target = optionTarget(id, configOptions, modes);
    if (!target) { setNotice(`${agentName} has no ${id} to set.`); return; }
    const choice = choiceFor(target.choices, arg);
    if (!choice) {
      setNotice(arg.trim() ? `No ${id} called "${arg.trim()}". Pick one from the list.` : `Pick a ${id} from the list.`);
      setField(`/${id} `);
      return;
    }
    done();
    void (target.kind === "config" ? session.setConfigOption(target.id, choice.value) : session.setMode(choice.value));
  };

  /** Tab on a command puts it in the field; Enter also runs it when it needs nothing more. */
  const pickSlash = (item: SlashItem, run: boolean) => {
    if (item.kind === "status") return;
    if (item.kind === "conversation") { openConversation(item.conversation); return; }
    if (item.kind === "choice") { if (slashCommand?.view) runView(slashCommand.view, item.choice.value); return; }
    const { command } = item;
    const needsMore = command.view ? viewCommandPicks(command.view, optionTarget(command.view, configOptions, modes)) : needsInput(command);
    if (run && !needsMore) {
      if (command.view) runView(command.view, "");
      else sendText(`/${command.name}`, "send");
      return;
    }
    const space = draft.search(/\s/);
    setField(`/${command.name} ${space < 0 ? "" : draft.slice(space + 1)}`);
  };

  const submit = (how: "send" | "queue") => {
    const text = draft.trim();
    if (!text && attachments.length === 0) return;
    const parsed = slashDraft(text, text.length);
    const command = parsed ? commands.find((entry) => entry.name === (parsed.stage === "name" ? parsed.query : parsed.name)) : undefined;
    if (command?.view) { runView(command.view, parsed?.stage === "args" ? parsed.args : ""); return; }
    // An agent's command waits for the turn to end: it is not something to steer the turn with.
    sendText(text, command ? "queue" : how);
  };

  /** `again`: the files of a message not sent that goes again (Send Again under it); what is in the
   *  field stays there. */
  const sendText = (typed: string, how: "send" | "queue", again?: Attachment[]) => {
    onSend();
    // To a coordinator: the thread you have open beside it goes before your words.
    const context = useCoordination.getState().role === "coordinator" ? threadBeside() : Promise.resolve("");
    const attached = again ?? attachments;
    if (!again) {
      setAttachments([]);
      setField("");
      setNotice(null);
      setMention(null);
      composer.fly();
    }
    const save = (attachment: Attachment) => hostJson<{ path: string }>("/api/attachment", { name: attachment.name, data: attachment.data ?? "" }).then((value) => value.path);
    // The message with its attachments: images as images when the agent takes them, the rest as links.
    const withAttachments = async (text: string) => {
      const blocks = (await blocksFor(`${await context}${text}`)).filter((block) => block.type !== "text" || block.text.trim());
      if (attached.length === 0) return blocks;
      return [...blocks, ...await attachmentBlocks(attached, await session.promptCapabilities(), save)];
    };
    // A queued or inboxed message is text: its attachments go as @paths.
    const withPaths = async () => {
      const paths = await Promise.all(attached.map((attachment) => attachment.path ?? save(attachment)));
      return `${await context}${[typed, ...paths.map((path) => `@${path}`)].filter(Boolean).join(" ")}`;
    };
    const failed = () => setNotice("The attachments could not be saved for the agent.");
    const enqueue = () => withPaths().then((text) => hostJson("/api/queue", { text })).catch(() => setNotice("The message could not be queued."));
    if (question && !again) { void withPaths().then((text) => session.answerQuestion(question.id, text), failed); return; }
    if (!(prompting || working)) { void withAttachments(typed).then((blocks) => session.prompt(blocks), failed); return; }
    if (how === "queue" || steerWay === "none") { void enqueue(); return; }
    if (steerWay === "acp") {
      // A message the agent would not take into its turn (Kiro takes no images there) waits for
      // the turn's end in the queue instead of being lost.
      void withAttachments(typed).then(async (blocks) => {
        if (await session.steer(blocks) !== "refused") return;
        setNotice(`${agentName} cannot take this message during its turn, so it is queued for when the turn is done.`);
        await enqueue();
      }, failed);
      return;
    }
    // Through the pane's steer inbox (Pi): what the agent cannot take now waits for the turn's end.
    void withPaths().then((text) => fetch("/api/steer", {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ text }),
    })).then(async (response) => {
      if (response.status === 409) {
        setNotice(`${agentName} cannot take a message during its turn, so it is queued for when the turn is done.`);
        await enqueue();
      } else if (!response.ok) {
        setNotice("The message could not be sent.");
      }
    }, () => setNotice("The message could not be sent."));
  };


  // Send Again under a message not sent: it goes the way the field sends now.
  const sendAgain = useRef(sendText);
  sendAgain.current = sendText;
  useEffect(() => {
    const again = (event: Event) => {
      const { text, attachments: sent } = (event as CustomEvent<{ text: string; attachments: SentAttachment[] }>).detail;
      sendAgain.current(text, "send", sent.map((attachment, index): Attachment => ({
        id: `again-${Date.now()}-${index}`, name: attachment.name || "image", kind: attachment.kind, mimeType: attachment.mimeType ?? "",
        ...(attachment.data ? { data: attachment.data } : {}), ...(attachment.path ? { path: attachment.path } : {}),
      })));
    };
    window.addEventListener(PAGE_EVENTS.resend, again);
    return () => window.removeEventListener(PAGE_EVENTS.resend, again);
  }, []);

  const pick = (path: string) => {
    if (!mention) return;
    const caret = input.current?.selectionStart ?? draft.length;
    const next = `${draft.slice(0, mention.start)}@${path} ${draft.slice(caret)}`;
    setDraft(next);
    setMention(null);
    requestAnimationFrame(() => {
      const position = mention.start + path.length + 2;
      input.current?.focus();
      input.current?.setSelectionRange(position, position);
    });
  };

  const { row: options, more: moreOptions } = splitOptions(configOptions);
  const allowAll = useAllowAll(session);
  const showModes = modes && modes.availableModes.length > 1 && !configOptions.some((option) => option.category === "mode");
  const allowed = useAlwaysAllowed();
  // The agent's own levels: the modes its session has, or Ask and Allow all where the host allows
  // for it. What is always allowed stands in the same menu, or in a chip of its own when it has neither.
  const agentsModes = modesLabel(info.agent.id) === "Agent";
  const listed = allowAll.offered ? "allow-all" : agentsModes ? "own" : options.some((option) => option.category === "mode") ? "option" : showModes ? "modes" : "own";
  const busy = prompting || working;
  // One row (field-form.ts): the field, which grows with what is written, its settings under ⋯ and
  // Send. In a lower pane yet a project's page has no top line, and its way to the threads is here.
  const slim = composer.form.slim && !FINGER;
  const lineless = usePageSize((state) => state.compact);
  const linkFirst = useHasPageLine() && lineless && !FINGER;
  const keys = steerWay === "none" ? { enter: "queue" as const } : { enter: "steer" as const, altEnter: "queue" as const };

  return (
    <div className={slim ? "dock slim" : "dock"} ref={dock}>
      <div className="inner">
        <ToEnd scroller={scroller} onEnd={onEnd} />
        <OutdatedHost agentName={info.agent.name} typed={draft.trim() !== "" || attachments.length > 0} />
        <PlanLine />
        {slashItems.length > 0 && (
          <div className="pop slash" role="listbox" aria-label="Commands">
            {slashItems.map((item, index) => {
              const groupOf = (entry: SlashItem) => entry.kind === "command" ? (entry.command.view ? "This view" : agentName) : `/${slashCommand?.name}`;
              const group = groupOf(item);
              const previous = slashItems[index - 1];
              const previousGroup = previous && groupOf(previous);
              const key = item.kind === "choice" ? `c-${item.choice.value}` : item.kind === "conversation" ? `s-${item.conversation.sessionId}`
                : item.kind === "status" ? "status" : `${item.command.view ? "v" : "a"}-${item.command.name}`;
              if (item.kind === "status") {
                return (
                  <div key={key} style={{ display: "contents" }}>
                    {group !== previousGroup && <div className="gh">{group}</div>}
                    <div className="it status" aria-live="polite">{item.text}</div>
                  </div>
                );
              }
              return (
                <div key={key} style={{ display: "contents" }}>
                  {group !== previousGroup && <div className="gh">{group}</div>}
                  <div role="option" aria-selected={index === selectedSlash} className={`it${item.kind === "conversation" ? " conv" : ""}${index === selectedSlash ? " sel" : ""}`}
                    ref={index === selectedSlash ? (element) => element?.scrollIntoView({ block: "nearest" }) : undefined}
                    onMouseDown={(event) => { event.preventDefault(); pickSlash(item, true); }} onMouseEnter={() => setSelectedSlash(index)}>
                    {item.kind === "choice"
                      ? <><span>{item.choice.name}</span>{item.current && <small>current</small>}</>
                      : item.kind === "conversation"
                        ? <><span className="ct" title={item.conversation.title}>{item.conversation.title}</span>
                          <small>{[
                            item.conversation.current ? "open here" : item.conversation.openIn ? openInLabel(item.conversation.openIn) : null,
                            relativeTime(item.conversation.updatedAt),
                          ].filter(Boolean).join(" · ")}</small></>
                        : <><span className="p">/{item.command.name}</span>{(item.command.description || item.command.hint) && <small title={item.command.description}>{item.command.description || item.command.hint}</small>}</>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {slashHint && slashItems.length === 0 && (
          <div className="pop slash" aria-live="polite"><div className="it"><span className="p">/{slashCommand!.name} {slashHint}</span></div></div>
        )}
        {notice && <div className="note-line" role="status">{notice}</div>}
        {slashItems.length === 0 && mention && hits.length > 0 && (
          <div className="pop" role="listbox" aria-label="Add">
            {hits.map((hit, index) => (
              <div key={`${hit.kind}-${hit.path}`} style={{ display: "contents" }}>
                {(index === 0 || hits[index - 1].kind !== hit.kind) && <div className="gh">{hit.kind === "file" ? "Files" : "Panes"}</div>}
                <div role="option" aria-selected={index === selectedHit} className={`it${index === selectedHit ? " sel" : ""}`}
                  onMouseDown={(event) => { event.preventDefault(); pick(hit.path); }} onMouseEnter={() => setSelectedHit(index)}>
                  <span className="p">{hit.path}</span>{hit.note && <small>{hit.note}</small>}
                </div>
              </div>
            ))}
          </div>
        )}
        {queue.map((item) => editing?.id === item.id
          ? (
            <textarea key={item.id} className="qd editing" value={editing.text} autoFocus rows={Math.min(6, editing.text.split("\n").length)}
              aria-label="Edit the queued message"
              onChange={(event) => setEditing({ id: item.id, text: event.target.value })}
              onBlur={() => setEditing(null)}
              onKeyDown={(event) => {
                if (event.key === "Escape") { event.preventDefault(); setEditing(null); }
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  const text = editing.text.trim();
                  setEditing(null);
                  if (text) void fetch(`/api/queue/${item.id}`, { method: "PATCH", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
                }
              }} />
          )
          : (
            <div className={`qd ${item.state}`} key={item.id}>
              <span className="qt" title={item.state === "queued" ? "Edit" : undefined}
                onClick={() => { if (item.state === "queued") setEditing({ id: item.id, text: item.text }); }}>{item.text}</span>
              {item.state === "offered"
                ? <MarkIcon sign="steering" title={`Steering: waits for ${agentName}'s next step`} />
                : <MarkIcon sign="queued" title="Queued: sent when the turn is done" />}
              <button type="button" className="qx" aria-label="Remove"
                onClick={() => void fetch(`/api/queue/${item.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }).then((response) => {
                  if (response.status === 409) setNotice(`${agentName} has that message already.`);
                })}>
                <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 2.5l5 5M7.5 2.5l-5 5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>
              </button>
            </div>
          ))}
        {/* Its room stays when the turn ends, so the conversation does not drop by a line under
            the reader as the reply lands (2026-12-16 user test). */}
        {!asking && (
          <div className={busy && !question ? "status" : "status at-rest"} aria-hidden={!busy || question !== undefined}>
            {/* A thread page says it in its turn's work line (WorkLine). */}
            {!PAGE_OPTIONS.threadPresentation && <span>{turnStart !== undefined ? `Working ${duration(now - turnStart)}` : "Working"}</span>}
            <span className="sp" />
            <KeysHint {...keys} />
          </div>
        )}
        <ComposerBox composer={composer} busy={busy} canStop={!asking} keys={busy ? keysTitle(keys) : undefined}
          sendLabel={question ? "Answer" : busy ? (steerWay === "none" ? "Queue" : "Steer") : "Send"} altLabel={busy && steerWay !== "none" ? "Queue" : undefined}
          placeholder={question ? "Answer the question" : busy ? (steerWay === "none" ? "Queue a message" : `Steer ${agentName}`) : placeholder ?? `Ask ${agentName}`}
          leading={linkFirst && <CompactPageLink />}
          onSubmit={(alt) => submit(alt ? "queue" : "send")}
          onStop={() => void session.cancel()}
          onChange={(event) => {
            // A resting agent starts as the user begins to write.
            if (event.target.value) session.wake();
            setCaret(event.target.selectionStart ?? event.target.value.length);
            setMention(mentionAt(event.target.value, event.target.selectionStart ?? event.target.value.length));
            setSelectedHit(0);
            setSelectedSlash(0);
            setSlashClosed(false);
            setNotice(null);
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
          onKeyDown={(event) => {
            if (slashItems.length > 0 && !event.nativeEvent.isComposing) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setSelectedSlash((index) => (index + (event.key === "ArrowDown" ? 1 : slashItems.length - 1)) % slashItems.length);
                return;
              }
              const item = slashItems[Math.min(selectedSlash, slashItems.length - 1)];
              if (event.key === "Tab") { event.preventDefault(); pickSlash(item, false); return; }
              if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); pickSlash(item, true); return; }
              if (event.key === "Escape") { event.preventDefault(); setSlashClosed(true); return; }
            }
            if (slashItems.length === 0 && mention && hits.length > 0) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setSelectedHit((index) => (index + (event.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length);
                return;
              }
              if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); pick(hits[selectedHit].path); return; }
              if (event.key === "Escape") { event.preventDefault(); setMention(null); return; }
            }
          }}
          chips={<>
          <button className="icon" type="button" title="Mention a file" aria-label="Mention a file" onClick={() => {
            const next = draft.endsWith(" ") || !draft ? `${draft}@` : `${draft} @`;
            setDraft(next);
            setMention({ start: next.length - 1, query: "" });
            input.current?.focus();
          }}>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM10.5 5.4v3.3a1.65 1.65 0 0 0 3.3 0V8a5.8 5.8 0 1 0-2.3 4.6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
          {/* While the agent still opens the session its history shows above, and the row says
              so where the session's choices come once it is open. */}
          {opening ? <span className="opening-line" role="status"><i className="pulse" />{opening}</span> : <>
            {showModes && listed === "modes" && allowed.rows && (
              <ApprovalsMenu label="Mode" value={modes!.currentModeId} levels={modes!.availableModes.map((mode) => ({ value: mode.id, name: mode.name }))}
                allowed={allowed} onOpen={allowed.read} title={modesLabel(info.agent.id)} onLevel={(value) => void session.setMode(value)} />
            )}
            {showModes && !(listed === "modes" && allowed.rows) && (
              <label className="opt" title={modesLabel(info.agent.id)}>
                <span className="lb">{modesLabel(info.agent.id)}</span>
                <span className="v">{modes!.availableModes.find((mode) => mode.id === modes!.currentModeId)?.name ?? modes!.currentModeId}</span> <Down />
                <select value={modes!.currentModeId} onChange={(event) => void session.setMode(event.target.value)} aria-label={modesLabel(info.agent.id)}>
                  {modes!.availableModes.map((mode) => <option key={mode.id} value={mode.id}>{mode.name}</option>)}
                </select>
              </label>
            )}
            {options.map((option) => listed === "option" && option.category === "mode" && allowed.rows ? (
              <ApprovalsMenu key={option.id} label={settingLabel(option, info.agent.id)} value={String(option.currentValue)} levels={choicesOf(option)}
                allowed={allowed} onOpen={allowed.read} title={`${settingTitle(option, info.agent.id)}: ${currentName(option)}`} onLevel={(value) => void session.setConfigOption(option.id, value)} />
            ) : (
              <label className={`opt${option.category === "model" ? " model" : ""}`} key={option.id} title={`${settingTitle(option, info.agent.id)}: ${currentName(option)}`}>
                <span className="lb">{settingLabel(option, info.agent.id)}</span> <span className="v">{currentName(option)}</span> <Down />
                <select value={String(option.currentValue)} aria-label={settingLabel(option, info.agent.id)}
                  onChange={(event) => void session.setConfigOption(option.id, event.target.value)}>
                  {choicesOf(option).map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
                </select>
              </label>
            ))}
            {allowAll.offered && (
              <ApprovalsMenu className=" fold" value={allowAll.on ? "all" : "ask"} levels={ALLOW_ALL_LEVELS} loosest={allowAll.on} icon title={allowAllTitle(allowAll.on)}
                allowed={allowed} onOpen={allowed.read} onLevel={(value) => void allowAll.set(value === "all")} />
            )}
            {listed === "own" && allowed.rows && allowed.rows.length > 0 && (
              <ApprovalsMenu className=" fold" levels={[]} icon title="Approvals" allowed={allowed} onOpen={allowed.read} onLevel={() => {}} />
            )}
            {/* A thread page has no Steps or Results (P9): every step is in its session (Show Agent). */}
            {!PAGE_OPTIONS.threadPresentation && (
              <button className="opt level fold" type="button" aria-label={`Detail: ${DETAIL_TITLES[level]}`} title={`How much of the work shows: ${DETAIL_TITLES[level]} (⌃O)`} onClick={onCycleLevel}>
                <LevelIcon level={level} />
                <span className="v">{DETAIL_TITLES[level]}</span>
              </button>
            )}
            <MoreOptions options={slim ? [...options, ...moreOptions] : moreOptions} session={session} agentId={info.agent.id}>
              {slim && showModes && (
                <label className="it" title={modesLabel(info.agent.id)}>
                  <span>{modesLabel(info.agent.id)}</span>
                  <span className="mv">{modes!.availableModes.find((mode) => mode.id === modes!.currentModeId)?.name ?? modes!.currentModeId} <Down /></span>
                  <select value={modes!.currentModeId} onChange={(event) => void session.setMode(event.target.value)} aria-label={modesLabel(info.agent.id)}>
                    {modes!.availableModes.map((mode) => <option key={mode.id} value={mode.id}>{mode.name}</option>)}
                  </select>
                </label>
              )}
              {/* What the row folds in when the field is too narrow for it (view.css). */}
              {allowAll.offered && (
                <button className="it folded" type="button" aria-pressed={allowAll.on} title={allowAllTitle(allowAll.on)} onClick={() => void allowAll.set(!allowAll.on)}>
                  <span>Approvals</span><span className={`mv${allowAll.on ? " on" : ""}`}>{allowAll.on ? "Allow all" : "Ask"}</span>
                </button>
              )}
              {(slim || listed === "allow-all" || listed === "own") && allowed.rows && allowed.rows.length > 0 && (
                <details className="allowed-fold"><summary className="it"><span>Always allowed</span><span className="mv">{allowed.rows.length} <Down /></span></summary><AllowedList allowed={allowed} /></details>
              )}
              {!PAGE_OPTIONS.threadPresentation && (
                <button className="it folded" type="button" title="How much of the work shows (⌃O)" onClick={onCycleLevel}>
                  <span>Detail</span><span className="mv"><LevelIcon level={level} /> {DETAIL_TITLES[level]}</span>
                </button>
              )}
            </MoreOptions>
          </>}
          </>}
          figures={usage && <Usage usage={usage} />} />
      </div>
    </div>
  );
}

const ALLOW_ALL_LEVELS = [{ value: "ask", name: "Ask" }, { value: "all", name: "Allow all" }];

/** What this agent may always do where it works, in its own view outside a project (acp-host.ts
 *  /api/allowed): read as the view opens, and again as the menu does. In a project it is the
 *  project's page that has it, and none is said here. */
function useAlwaysAllowed(): AlwaysAllowed & { read: () => void } {
  const [found, setFound] = useState<{ place: string; rows: AlwaysAllowed["rows"] }>();
  const take = (response: Response) => (response.ok ? response.json().then(setFound) : undefined);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const read = () => { if (token && !isHub) void fetch("/api/allowed", { headers }).then(take).catch(() => {}); };
  useEffect(read, []);
  const forget = (id: string) => {
    setFound((now) => now && { ...now, rows: now.rows?.filter((row) => row.id !== id) });
    void fetch("/api/allowed/forget", { method: "POST", headers, body: JSON.stringify({ id }) }).then(take, read);
  };
  return { place: found?.place ?? "", rows: found?.rows, forget, read };
}

/** The agent's other settings, under ⋯: each with what it sets and its choice. */
function MoreOptions({ options, session, agentId, children }: {
  options: SessionConfigOption[]; session: AcpSession; agentId: string; children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", escape); };
  }, [open]);
  const card = useRef<HTMLDivElement>(null);
  usePlacedWhole(card, open);
  return (
    // With no settings of its own it shows only when the row folds into it.
    <div className={`more${options.length === 0 ? " fold-only" : ""}`} ref={box}>
      <button className={`opt level${open ? " open" : ""}`} type="button" aria-label="More settings" aria-expanded={open}
        title={options.map((option) => `${settingLabel(option, agentId)}: ${currentName(option)}`).join("\n")}
        onClick={() => setOpen((value) => !value)}>
        <svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="2.5" cy="6" r="1.1" fill="currentColor" /><circle cx="6" cy="6" r="1.1" fill="currentColor" /><circle cx="9.5" cy="6" r="1.1" fill="currentColor" /></svg>
      </button>
      {open && (
        <div ref={card} className="pop more-pop" role="group" aria-label="More settings">
          {options.map((option) => (
            <label className="it" key={option.id} title={settingTitle(option, agentId)}>
              <span>{settingLabel(option, agentId)}</span>
              <span className="mv">{currentName(option)} <Down /></span>
              <select value={String(option.currentValue)} aria-label={settingLabel(option, agentId)}
                onChange={(event) => void session.setConfigOption(option.id, event.target.value)}>
                {choicesOf(option).map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
              </select>
            </label>
          ))}
          {children}
        </div>
      )}
    </div>
  );
}

function allowAllTitle(on: boolean): string {
  return on
    ? "Approvals: Allow all. Tool calls run without asking, as the agent's command says."
    : "Approvals: Ask. The agent asks before each tool call.";
}

/** A shield, with a check while every tool call is allowed. */

function LevelIcon({ level }: { level: DetailLevel }) {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true"><path d={level === "results" ? "M2 6h8" : level === "steps" ? "M2 4h8M2 8h5" : "M2 3h8M2 6h8M2 9h8"} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>
  );
}

/** Whether the host allows each tool call itself (Kiro's -a, OpenCode's --auto), and the switch. */
function useAllowAll(session: AcpSession): AllowAll & { set: (on: boolean) => Promise<void> } {
  const [state, setState] = useState<AllowAll>({ offered: false, on: false });
  useEffect(() => {
    let current = true;
    session.onAllowAll((next) => { if (current) setState(next); });
    void session.allowAll().then((next) => { if (current) setState(next); });
    return () => { current = false; };
  }, [session]);
  return {
    ...state,
    set: async (on) => {
      setState((previous) => ({ ...previous, on }));
      try {
        setState(await session.setAllowAll(on));
      } catch {
        setState((previous) => ({ ...previous, on: !on }));
      }
    },
  };
}

/** Send, in ink: grey until there is something to send; the arrow flies off when it sends. */
/** The agent's todo list above the field: the step under way and how many are done, which opens to
 *  every step with its mark. */
/** A host that runs an older agents CLI than this view (the CLI was updated while the agent ran):
 *  Codex's host starts again by itself while nothing goes on, the agent untouched; another agent
 *  offers to start again on its session, under the current host. */
function OutdatedHost({ agentName, typed }: { agentName: string; typed: boolean }) {
  // Asking or working: a restart now would cut the turn short.
  const busy = useSession((s) => s.prompting || attention(s) !== "idle");
  const [host, setHost] = useState<{ build: string; mode?: string } | null>(null);
  const view = viewBuild();
  useEffect(() => {
    if (!view) return;
    hostJson<{ agentsCLI?: string; mode?: string }>("/api/diagnostics").then((report) => {
      if (hostOutdated(view, report.agentsCLI)) setHost({ build: report.agentsCLI!, mode: report.mode });
    }, () => {});
  }, [view]);
  const tried = host ? readTried(host.build) : false;
  const action = host ? outdatedHostAction({ mode: host.mode, inApp: inMacApp(), idle: !busy && !typed, tried }) : null;
  useEffect(() => {
    if (action !== "restart-host" || !host) return;
    writeTried(host.build);
    window.location.href = APP_ACTIONS.restartViewHost;
  }, [action, host]);
  if (!host || !action || action === "restart-host") return null;
  const title = `Running ${host.build}; this page is ${view}.`;
  return (
    <div className="outdated-host" role="status" title={title}>
      <span className="oh-text">
        {action === "offer-host-restart" && "This view is out of date."}
        {action === "offer-agent-restart" && `${agentName}'s view is out of date.`}
        {action === "say" && `${agentName}'s view is out of date: start ${agentName} again from Agents Next to update it.`}
      </span>
      {action === "offer-host-restart" && (
        <button type="button" className="link" disabled={busy} title={busy ? `When ${agentName} is idle` : `Restarts the view; ${agentName} keeps working`}
          onClick={() => { writeTried(host.build); window.location.href = APP_ACTIONS.restartViewHost; }}>Update</button>
      )}
      {action === "offer-agent-restart" && (
        <button type="button" className="link" disabled={busy} title={busy ? `When ${agentName} is idle` : `Restart ${agentName} on this session`}
          onClick={() => { window.location.href = APP_ACTIONS.restartInACPMode; }}>Restart {agentName} to update</button>
      )}
    </div>
  );
}

function readTried(build: string): boolean {
  try { return sessionStorage.getItem(triedKey(build)) === "1"; } catch { return false; }
}

function writeTried(build: string): void {
  try { sessionStorage.setItem(triedKey(build), "1"); } catch { /* no storage */ }
}

/** The steps the page shows (shownPlan). */
function useShownPlan(): PlanEntry[] {
  const session = useSession((s) => s.plan);
  const thread = useOwnThread((state) => (PAGE_OPTIONS.threadPresentation ? state.thread?.steps : undefined));
  return useMemo(() => shownPlan(session, thread), [session, thread]);
}

function PlanLine() {
  const plan = useShownPlan();
  const working = useSession((s) => attention(s) !== "idle");
  const [open, setOpen] = useState(storedPlanOpen);
  const summary = planSummary(plan);
  if (!planShown(summary, working)) return null;
  const toggle = () => setOpen((value) => { storePlanOpen(!value); return !value; });
  const { current, done, total } = summary;
  // The next step's name may be shorter: under the pointer the line keeps its width, so the count
  // and the chevron stay where they are.
  const hold = (event: React.MouseEvent<HTMLButtonElement>) => { event.currentTarget.style.minWidth = `${event.currentTarget.offsetWidth}px`; };
  const release = (event: React.MouseEvent<HTMLButtonElement>) => { event.currentTarget.style.minWidth = ""; };
  return (
    <div className={`plan-line${open ? " open" : ""}`} aria-label="Plan">
      <button type="button" className="pl-head" onClick={toggle} onMouseEnter={hold} onMouseLeave={release} aria-expanded={open} title={open ? "Hide the plan" : "Show the plan"}>
        {open ? <span className="pl-now">Plan</span> : <>
          <PlanMark status={current?.status ?? "completed"} working={working} />
          <span className="pl-now">{current?.content ?? "All done"}</span>
        </>}
        <span className="pl-count">{done}/{total}</span>
        <Chevron />
      </button>
      {open && (
        <ol className="pl-list">
          {plan.map((entry, index) => (
            <li key={index} className={`pl-item ${entry.status}`}>
              <PlanMark status={entry.status} working={working} />
              <span className="pl-text">{entry.content}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}


/** Where the earlier turns of a long conversation begin: the view draws a batch more while this
 *  line is within a few screens of the top, and again after each batch while it still is. */
function EarlierTurns({ scroller, from, onReach }: { scroller: RefObject<HTMLDivElement | null>; from: number; onReach: (line: HTMLElement) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const reach = useRef(onReach);
  reach.current = onReach;
  useEffect(() => {
    const root = scroller.current;
    const line = ref.current;
    if (!root || !line) return;
    const observer = new IntersectionObserver((seen) => {
      if (seen.some((entry) => entry.isIntersecting)) reach.current(line);
    }, { root, rootMargin: "1600px 0px 0px 0px" });
    observer.observe(line);
    return () => observer.disconnect();
  }, [from, scroller]);
  return <div ref={ref} className="turns-earlier">Earlier messages</div>;
}

function Conversation({ session, info, opening }: { session: AcpSession; info: HostInfo; opening?: string }) {
  const items = useSession((s) => s.items);
  const toolCalls = useSession((s) => s.toolCalls);
  const title = useSession((s) => s.title);
  // A session the agents CLI began with a line of its own (a coordinator's start, a wake) is not
  // titled by that line (Peter, 2026-11-27: the header read "<agents-event kind=…"): a coordinator
  // goes by its program's name, anything else by what the line says.
  const programName = useCoordination((state) => state.role === "coordinator" ? state.programName : undefined);
  const shownTitle = title && title.trimStart().startsWith("<agents-event")
    ? programName ?? parseDelivery(title)?.summary ?? undefined
    : title;
  const permissions = useSession((s) => s.permissions);
  const questions = useSession((s) => s.questions);
  // The agent's own asks first, then those for app commands it waits on.
  const appAsks = useAppAsks((state) => state.requests);
  const asks = useMemo(() => appAsks.length === 0 ? permissions : [...permissions, ...appAsks], [permissions, appAsks]);
  const state = useSession((s) => attention(s));
  // A turn that waits on a question is still under way.
  const working = state === "working" || state === "needs-you";
  // A turn that did not change stays the object it was, so only the turns that changed draw again.
  const lastBuilt = useRef<Turn[]>([]);
  const builtTurns = useMemo(() => {
    const built = keepUnchanged(lastBuilt.current, buildTurns({ items, toolCalls }));
    lastBuilt.current = built;
    return built;
  }, [items, toolCalls]);
  // A turn the page saw begin has a time of its own; one replayed from history has none.
  const liveTurns = builtTurns.filter((turn) => turn.startedAt !== undefined).length;
  const { times: turnTimes, live: liveThen } = useTurnTimes(working, liveTurns);
  const gitTurns = useGitTurns(working, builtTurns.length);
  const merged = useRef(new WeakMap<Turn, { git: unknown; turn: Turn }>());
  const timedTurns = useMemo(() => withTurnTimes(builtTurns, turnTimes, Math.max(0, liveTurns - liveThen)), [builtTurns, turnTimes, liveTurns, liveThen]);
  const gitMerged = useMemo(() => timedTurns.map((turn, index) => {
    const git = gitTurns[index];
    if (!git) return turn;
    const known = merged.current.get(turn);
    if (known?.git === git) return known.turn;
    const withGit = { ...turn, changes: mergeChanges(turn.changes, git.files, { from: git.from, to: git.to }) };
    merged.current.set(turn, { git, turn: withGit });
    return withGit;
  }), [timedTurns, gitTurns]);
  const turns = gitMerged;
  const now = useNow(working);
  // A coordinator's page explains itself until the first message to it (Projects in the column).
  const role = useCoordination((state) => state.role);
  const firstMessage = useCoordination((state) => state.firstMessage);
  const beforeFirstMessage = role === "coordinator" && isBeforeFirstMessage(turns);
  // The app has not said yet whose page it is: nothing is written that would change under you.
  const awaitsRole = PAGE_OPTIONS.threadPresentation && !role;
  const [review, setReview] = useState<FileChange[] | null>(null);
  const myReviews = useRef(new Set<string>());
  // The conversation comes in with a motion only where it can be seen: a page that opens hidden (a
  // window behind others or a locked screen) keeps its animations at their first frame, and the
  // conversation stays invisible in any picture of the pane until the window is shown.
  const [arrives] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");

  // Comments sent from a review this view opened beside the pane come back here as a message.
  useEffect(() => {
    if (!token) return;
    const events = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
    // The agent's state as the app sees it (its hooks): a turn the TUI runs shows here too.
    const dispatch = useSession.getState().dispatch;
    const followAgentState = () => hostJson<{ agentState?: string | null }>("/api/state")
      .then((value) => dispatch({ type: "agentState", state: value.agentState ?? null }), () => {});
    void followAgentState();
    events.addEventListener("open", () => void followAgentState());
    // A line the agents CLI typed into the pane's terminal (a wake-up for a Codex coordinator):
    // the turn it starts shows its text, which Codex does not pass on.
    events.addEventListener("typed", (event) => {
      const { text } = JSON.parse((event as MessageEvent<string>).data) as { text: string };
      dispatch({ type: "typedInTerminal", text, at: Date.now() });
    });
    events.addEventListener("agent-state", (event) => {
      const { state } = JSON.parse((event as MessageEvent<string>).data) as { state: string | null };
      dispatch({ type: "agentState", state });
    });
    events.addEventListener("send", (event) => {
      const { review: id, text } = JSON.parse((event as MessageEvent<string>).data) as { review: string; text: string };
      if (!myReviews.current.has(id)) return;
      const busy = attention(sessionState()) === "working";
      // Sent from a review beside the view: at the conversation's end, as a message from the field.
      toEnd();
      void (busy ? session.steer : session.prompt)([{ type: "text", text }]);
    });
    return () => events.close();
  }, [session]);

  /** In the app the review opens as a pane beside this one (/api/open-review, through the app's
   *  app-control); elsewhere, or when the app cannot, it opens in the view. */
  const openReview = async (given: FileChange[]) => {
    // Files only git saw: their text before and after comes from the turn's snapshots.
    const changes = await Promise.all(given.map(async (change) => {
      if (change.edits.length > 0 || !change.snapshot) return change;
      const versions = await hostJson<{ oldText: string | null; newText: string }>(
        `/api/git/versions?from=${change.snapshot.from}&to=${change.snapshot.to}&path=${encodeURIComponent(change.path)}`,
      ).catch(() => null);
      return versions ? { ...change, edits: [versions] } : change;
    }));
    if (!OPEN_REVIEW_BESIDE) { setReview(changes); return; }
    try {
      const created = await fetch("/api/review", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ changes, cwd: info.cwd, agentName: info.agent.name }),
      });
      if (created.ok) {
        const { id } = await created.json() as { id: string };
        myReviews.current.add(id);
        const opened = await fetch("/api/open-review", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ id }),
        });
        if (opened.ok) return;
      }
    } catch {
      // Falls back to the review in the view.
    }
    setReview(changes);
  };
  const [level, setLevel] = useState<DetailLevel>(storedDetailLevel);
  const cycleLevel = useCallback(() => setLevel((current) => { const next = nextDetailLevel(current); storeDetailLevel(next); return next; }), []);
  // ⌃O cycles how much of the work shows, wherever the keyboard is in the view.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (PAGE_OPTIONS.threadPresentation) return;
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "o") { event.preventDefault(); cycleLevel(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cycleLevel]);
  const detail = useMemo(() => ({
    // A thread page shows what the agent says, never its steps (P9).
    level: PAGE_OPTIONS.threadPresentation ? "results" as DetailLevel : level,
    // A command's output opens in a pane beside, as a page of the host's.
    openOutput: (title: string, text: string) => {
      void hostJson("/api/output", { title, text }).catch(() => {});
    },
  }), [level]);
  const openReviewRef = useRef(openReview);
  openReviewRef.current = openReview;
  // /changes: one review of every file the conversation changed.
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  useEffect(() => {
    const onReview = (event: Event) => {
      const changes = conversationChanges(turnsRef.current);
      (event as CustomEvent<{ answer?: (count: number) => void }>).detail?.answer?.(changes.length);
      if (changes.length > 0) void openReviewRef.current(changes);
    };
    window.addEventListener(PAGE_EVENTS.reviewConversation, onReview);
    return () => window.removeEventListener(PAGE_EVENTS.reviewConversation, onReview);
  }, []);
  const chipHost = useMemo<ChipHost>(() => ({
    cwd: info.cwd,
    inApp: OPEN_REVIEW_BESIDE || PHONE,
    hostJson,
    rawURL: (path) => `${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(token ?? "")}`,
    near: nearFolders,
    open: (target, options) => openChip(target, options, (changes) => void openReviewRef.current(changes)),
  }), [info.cwd]);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastTop = useRef(0);
  const touched = useRef(false);
  const onTouch = (event: React.TouchEvent) => fingerDown(event, (down) => {
    touched.current = down;
    if (!down) follow.current({});
  });
  const handledAt = useHandledAt();
  const lastRoom = useRef(0);
  // A message of yours opened or folded: the end is followed only if it still shows.
  const youFolded = useCallback((shown: boolean) => { pinned.current = shown; }, []);
  // The line goes or comes with the pane's height: what is read higher up stays where it is.
  const pageSize = usePageSize();
  const scrollerTop = useRef<number | null>(null);
  // Noted when the size changes, before the page draws it.
  useEffect(() => usePageSize.subscribe(() => { scrollerTop.current = scroller.current?.getBoundingClientRect().top ?? null; }), []);
  useLayoutEffect(() => {
    const element = scroller.current;
    const before = scrollerTop.current;
    scrollerTop.current = null;
    if (!element || before === null) return;
    if (pinned.current) follow.current({ still: true });
    else element.scrollTop -= before - element.getBoundingClientRect().top;
  }, [pageSize]);
  // An answered card's space is held under the pointer: the conversation does not scroll to its end.
  const asksHold = useRef(false);
  const lastTurn = turns.at(-1);
  // Follows the conversation's end. An answer being written glides up as its lines come (glide.ts),
  // as on a thread's page (Peter, 2026-12-23); a turn that begins, ends or folds its steps is
  // drawn anew, and is at its place at once.
  const writes = useRef<{ turn: string | undefined; height: number }>({ turn: undefined, height: 0 });
  const follow = useRef((_: { still?: boolean }) => {});
  // The room a long message leaves as the field shrinks stays until the reply fills it, as on a
  // thread's page: nothing sinks as you send (end-room.ts).
  const sentHeld = useRef<{ height: number; width: number } | null>(null);
  const keepSentRoom = (element: HTMLElement): void => {
    const col = column.current;
    if (!col) return;
    const held = sentHeld.current;
    if (held && (held.width !== element.clientWidth || filledHeight(col) >= held.height - 0.5)) {
      sentHeld.current = null;
      col.style.minHeight = "";
    }
    const height = isSending(element) ? sentRoom(element, col) : undefined;
    if (height === undefined) return;
    sentHeld.current = { height, width: element.clientWidth };
    col.style.minHeight = `${height}px`;
  };
  follow.current = ({ still = false }) => {
    const element = scroller.current;
    if (!element || !pinned.current) return;
    const before = writes.current;
    const now = { turn: working ? lastTurn?.id : undefined, height: element.scrollHeight };
    writes.current = now;
    keepSentRoom(element);
    // Under a finger the page is the reader's; what came is followed once it is gone.
    if (touched.current) return;
    const writesOn = now.turn !== undefined && now.turn === before.turn && now.height >= before.height;
    glide(element, () => toPageEnd(element), { still: still || !writesOn });
  };
  const main = useRef<HTMLDivElement>(null);
  const onDockHeight = useCallback((height: number) => {
    main.current?.style.setProperty("--dock-space", `${Math.round(height + 18)}px`);
    // As the field opens or closes the lines over it glide; as it grows under what is written they
    // are at their place at once.
    follow.current({ still: !fieldTurns() });
  }, []);
  // Brought to its end by the arrow, the conversation follows it again.
  const followsAgain = useCallback(() => { atEnd.current(); pinned.current = true; follow.current({ still: true }); }, []);
  // Sending brings the conversation to its end, where the message and the reply to it show,
  // however far up it was read.
  const atEnd = useRef(() => {});
  const toEnd = useCallback(() => {
    atEnd.current();
    pinned.current = true;
    const element = scroller.current;
    if (!element) return;
    sendsFrom(element);
    element.scrollTop = element.scrollHeight;
  }, []);

  useEffect(() => {
    document.title = shownTitle ? `${shownTitle} – ${info.agent.name}` : info.agent.name;
  }, [shownTitle, info.agent.name]);
  // Follow the conversation while it is read at the bottom; stay put while reading higher up.
  useEffect(() => {
    if (!asksHold.current) follow.current({});
  });

  // What is shown also grows after it was drawn (Markdown's first draw, a chip found to be a file, the
  // changed files read from git): the end is followed then too, as when the room for it changes (a
  // phone's keyboard comes up).
  const column = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const content = column.current;
    const room = scroller.current;
    if (!content || !room) return;
    const observer = new ResizeObserver((changes) => {
      if (!asksHold.current) follow.current({ still: changes.some((change) => change.target === room) });
    });
    observer.observe(content);
    observer.observe(room);
    return () => observer.disconnect();
  }, []);

  // Only the latest turns are drawn (drawn-turns.ts); earlier ones come in as the reader scrolls
  // up to them, and what is read stays where it is meanwhile (Peter's rule: nothing jumps).
  const [takenFrom, setTakenFrom] = useState<number | null>(null);
  const from = drawnFrom(turns.length, takenFrom);
  const drawnTurns = from > 0 ? turns.slice(from) : turns;
  const held = useRef<{ element: Element; top: number } | null>(null);
  const stepUp = (line: HTMLElement) => {
    const next = line.nextElementSibling;
    held.current = next ? { element: next, top: next.getBoundingClientRect().top } : null;
    setTakenFrom(earlierFrom(from));
  };
  useLayoutEffect(() => {
    const kept = held.current;
    held.current = null;
    const element = scroller.current;
    if (!kept || !element || !kept.element.isConnected) return;
    element.scrollTop += kept.element.getBoundingClientRect().top - kept.top;
  }, [from]);
  // Back at the end (scrolled there, or sent from higher up), the turns drawn go back to the latest
  // ones: what goes is far above what is in view, so nothing in view moves.
  const backAtEnd = () => {
    const trimmed = trimmedFrom(turns.length, from);
    if (trimmed !== null) setTakenFrom(trimmed);
  };
  atEnd.current = backAtEnd;

  return (
    <ChipHostContext.Provider value={chipHost}>
    <DetailContext.Provider value={detail}>
    <PeekLayer>
    <div className={`view${review ? " reviewing" : ""}`} data-acp-ready="true" data-attention={state}>
      <div className="main" ref={main}>
        {/* The page's top line (a thread beside you, a worker's or a coordinator's pane) stays
            above the conversation as it scrolls. */}
        <PageLine />
        <div className="scroll-wrap">
        <ScrollThumb target={scroller} />
        <div className="scroll under-dock" ref={scroller} onScroll={(event) => {
          const element = event.currentTarget;
          const wasPinned = pinned.current;
          const cameBack = isPastEnd(element, lastTop.current) && !touched.current;
          // Only the user's own move up leaves the end: as a page opens or changes size its lines
          // move by themselves, and more can have come between that and the word of it.
          const room = element.scrollHeight - element.clientHeight;
          const byItself = room !== lastRoom.current && !byHand(handledAt.current);
          lastRoom.current = room;
          pinned.current = followsAfterScroll(wasPinned, element, lastTop.current, byItself, touched.current);
          // Back from past the end: what came meanwhile is followed now.
          if (pinned.current && cameBack) follow.current({ still: true });
          else if (pinned.current && byItself && !asksHold.current) follow.current({});
          if (pinned.current) placesMoved(element); else placesLost(element);
          lastTop.current = element.scrollTop;
          if (pinned.current && !wasPinned) backAtEnd();
        }} onTouchStart={onTouch}>
          <div className={arrives ? "col arrive" : "col"} ref={column}>
            <AnswerQuestionContext.Provider value={session.answerQuestion}>
            <YouFoldContext.Provider value={youFolded}>
            <ThreadBrief />
            {beforeFirstMessage && firstMessage ? <YouMessage text={firstMessage} pending />
              : beforeFirstMessage ? <CoordinatorIntro cwd={info.cwd} />
              : turns.length === 0 && !awaitsRole && <div className="empty">Nothing in the session yet. Write to {info.agent.name} below.</div>}
            {from > 0 && <EarlierTurns scroller={scroller} from={from} onReach={stepUp} />}
            {drawnTurns.map((turn, index) => (
              <TurnView key={turn.id} turn={turn} last={from + index === turns.length - 1} working={working && from + index === turns.length - 1} cwd={info.cwd} />
            ))}
            </YouFoldContext.Provider>
            {/* A thread page's work line is in its turn (WorkLine). */}
            {working && asks.length === 0 && questions.length === 0 && !PAGE_OPTIONS.threadPresentation && <CurrentStep turn={lastTurn} now={now} cwd={info.cwd} />}
            <Asks requests={asks} agentName={info.agent.name} session={session} cwd={info.cwd} working={working} scroller={scroller} holding={asksHold} />
            <OtherQuestions requests={questions} />
            </AnswerQuestionContext.Provider>
            {PAGE_OPTIONS.inlineQuestions && <TerminalQuestionCard agentName={info.agent.name} />}
          </div>
        </div>
        </div>
        <Dock session={session} info={info} now={now} onHeight={onDockHeight} onSend={toEnd} onEnd={followsAgain} scroller={scroller} level={level} onCycleLevel={cycleLevel} opening={opening}
          placeholder={beforeFirstMessage && !firstMessage ? "What do you want done?" : undefined} />
      </div>
      {review && (
        <ReviewPane changes={review} cwd={info.cwd} agentName={info.agent.name}
          onClose={() => setReview(null)}
          onSend={(text) => { setReview(null); toEnd(); void (working ? session.steer : session.prompt)([{ type: "text", text }]); }} />
      )}
    </div>
    </PeekLayer>
    </DetailContext.Provider>
    </ChipHostContext.Provider>
  );
}

/** The folders the agent worked in, worked out again only when its tool calls change. */
let nearCache: { calls: SessionState["toolCalls"]; folders: string[] } | undefined;
function nearFolders(): string[] {
  const calls = sessionState().toolCalls;
  if (nearCache?.calls !== calls) nearCache = { calls, folders: workFolders(Object.values(calls)) };
  return nearCache.folders;
}

/** Each turn's changes as git sees them: a snapshot of the working tree when the agent starts
 *  working, compared with the tree when it stops (the host writes both with a temporary index).
 *  Keyed by the turn's place in the conversation. Outside a git repository there are none. */
/** When the session's turns began and ended, from its log (C5): asked when the page opens and
 *  each time a turn ends, so turns replayed from its history keep their work line and time.
 *  `live`: how many turns the page had seen begin when the log was read; later ones are not in it. */
function useTurnTimes(working: boolean, live: number): { times: TurnTimes; live: number } {
  const [read, setRead] = useState<{ times: TurnTimes; live: number }>(NO_TURN_TIMES);
  const liveNow = useRef(live);
  liveNow.current = live;
  const asked = useRef(false);
  useEffect(() => {
    // A page opened while its agent works asks too: how long the turn has run is in the log.
    if (!token || (working && asked.current)) return;
    asked.current = true;
    let current = true;
    // The session the page opened (a page of the pane's "current" one learns which when it loads).
    const id = loadedSessionId ?? (sessionId !== "current" ? sessionId : null);
    if (!id) return;
    hostJson<{ turns?: TurnTimes }>(`/api/turn-times?session=${encodeURIComponent(id)}`)
      .then((value) => {
        if (!current || !Array.isArray(value.turns) || value.turns.length === 0) return;
        // The turn under way is in the log, also when the page has not seen anything of it yet.
        const underWay = value.turns.at(-1)?.endedAt === undefined;
        setRead({ times: value.turns, live: Math.max(liveNow.current, underWay ? 1 : 0) });
      }, () => undefined);
    return () => { current = false; };
  }, [working]);
  return read;
}

const NO_TURN_TIMES: { times: TurnTimes; live: number } = { times: [], live: 0 };
/** The session the page opened, once it has. */
let loadedSessionId: string | null = null;

function useGitTurns(working: boolean, turnCount: number): Record<number, { from: string; to: string; files: GitChange[] }> {
  const [byTurn, setByTurn] = useState<Record<number, { from: string; to: string; files: GitChange[] }>>({});
  const start = useRef<Promise<string | null> | null>(null);
  const count = useRef(turnCount);
  count.current = turnCount;
  useEffect(() => {
    if (!token) return;
    if (working && !start.current) {
      start.current = hostJson<{ tree: string | null }>("/api/git/snapshot", {}).then((value) => value.tree, () => null);
    } else if (!working && start.current) {
      const pending = start.current;
      start.current = null;
      void pending.then(async (from) => {
        if (!from) return;
        const changes = await hostJson<{ tree: string; files: Array<GitChange & { binary: boolean }> }>(`/api/git/changes?tree=${from}`).catch(() => null);
        if (!changes) return;
        // The turn that just ended is the last one now.
        const index = count.current - 1;
        setByTurn((current) => ({ ...current, [index]: { from, to: changes.tree, files: changes.files } }));
      });
    }
  }, [working]);
  return byTurn;
}

/** The thread a coordinator's pane has open beside it, as a line before what you write to it
 *  (besideContext); nothing when none is, or outside Agents Next. */
async function threadBeside(): Promise<string> {
  const app = appHandler(APP_HANDLERS.beside);
  if (!app) return "";
  try {
    const reply = await Promise.race([
      Promise.resolve(app.postMessage({}) as Promise<{ task?: string; title?: string } | undefined>),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 300)),
    ]);
    return reply?.task ? besideContext({ task: reply.task, title: reply.title }) : "";
  } catch {
    return "";
  }
}

/** The app's gesture for a click (WorkspaceLinkOpening.Gesture): ⌘ another app, ⌥ a tab, else beside. */
function linkGesture(options: { alternate: boolean; command?: boolean }): "open" | "tab" | "external" {
  return options.command ? "external" : options.alternate ? "tab" : "open";
}

/** What a click on a chip does. In Agents Next: a file opens beside the pane (⌥ in the editor),
 *  a changed file opens this turn's diff beside it, a pane shows, an image opens in Quick Look, a
 *  link, a bead or a commit opens in a pane beside (a link with ⌥ in the default browser). On the
 *  iPhone the app opens a file, a picture or a link over the page, wherever on the page it was tapped. */
function openChip(target: ChipTarget, options: { alternate: boolean; command?: boolean; change?: FileChange }, openReview: (changes: FileChange[]) => void) {
  if (PHONE && !options.change && openOnPhone(target)) return;
  // The app's link rule (WorkspaceLinkOpening): a click beside, ⌥ as a tab, ⌘ in another app.
  const gesture = linkGesture(options);
  if (options.command) {
    if (target.kind === "url" || target.kind === "ticket") { window.open(target.url, "_blank"); return; }
    if (target.kind === "file" || target.kind === "dir" || target.kind === "image") {
      postToApp(APP_HANDLERS.link, { href: `${target.path}${"line" in target && target.line ? `:${target.line}` : ""}`, gesture });
      return;
    }
  }
  switch (target.kind) {
    case "file":
    case "dir":
      if (options.change && !options.alternate) { openReview([options.change]); return; }
      postToApp(APP_HANDLERS.link, { href: `${target.path}${target.line ? `:${target.line}` : ""}`, gesture });
      return;
    case "image":
      if (!postToApp(APP_HANDLERS.quickLook, { path: target.path })) window.open(`/api/raw?path=${encodeURIComponent(target.path)}&token=${encodeURIComponent(token ?? "")}`, "_blank");
      return;
    case "pane":
      // A worker's pane (by its name or its id) is its thread: the app opens it beside, ⌘ goes
      // to the pane (Thread links, L1, L5).
      postToApp(APP_HANDLERS.link, { href: target.id, gesture: options.command ? "external" : options.alternate ? "tab" : "open" });
      return;
    case "url":
    case "ticket":
      // In the app a page opens by its rule, as a tab with ⌥; elsewhere in the browser.
      if (postToApp(APP_HANDLERS.link, { href: target.url, gesture })) return;
      if (options.alternate || !OPEN_REVIEW_BESIDE) { window.open(target.url, "_blank"); return; }
      hostJson("/api/open-page", { url: target.url }).catch(() => window.open(target.url, "_blank"));
      return;
    case "bead":
      if (!OPEN_REVIEW_BESIDE) { window.open(`/bead/${encodeURIComponent(target.id)}#token=${encodeURIComponent(token ?? "")}`, "_blank"); return; }
      void hostJson("/api/open-page", { url: `/bead/${encodeURIComponent(target.id)}` }).catch(() => {});
      return;
    case "commit":
      void hostJson<{ changes: FileChange[] }>(`/api/commit/${target.sha}/changes`).then((value) => openReview(value.changes), () => {});
      return;
  }
}

/** The session the address names, or for /thread/current the one the pane's agent has open now:
 *  Codex's thread is known from the pane's app-server before its first prompt, though no hook has
 *  reported it yet. */
function SessionGate({ info }: { info: HostInfo }) {
  const [gate, setGate] = useState<GatePhase>(() => initialGate(sessionId));
  // What the view chose before its first prompt: set again on the thread it opens after it.
  const firstTurnChoices = useRef<FirstTurnChoices | undefined>(undefined);
  useEffect(() => {
    if (gate.kind !== "finding") return;
    let stopped = false;
    // An agent just started opens its session a moment after its host is up.
    // An agent held up as it starts (a question in its terminal, TerminalWatch) has none for as
    // long as it is held up: the view goes on waiting, and opens the session once it has one.
    // A host that does not answer at all ends the wait (SessionWait).
    const current = async () => {
      const started = Date.now();
      const wait = new SessionWait();
      for (;;) {
        try {
          return await hostJson<{ sessionId: string | null; persisted?: boolean; busy?: boolean }>("/api/session");
        } catch (error) {
          const verdict = wait.failed(error instanceof HostAnswer ? error.status : null, Date.now());
          if (verdict === "host-silent") throw new HostSilent(error);
          if (verdict === "host-failing") throw error;
          if (stopped) return null;
          // Asked often at first: the view opens the moment the host has the session.
          await new Promise((resolve) => setTimeout(resolve, Date.now() - started < 30_000 ? 100 : 1_000));
        }
      }
    };
    current().then(
      (value) => {
        if (stopped || value === null) return;
        setGate(gateFromHost(value));
        // A reload opens the same thread, whatever the pane has open then.
        if (value.sessionId !== null) history.replaceState(null, "", `/thread/${encodeURIComponent(value.sessionId)}${location.search}${location.hash}`);
      },
      (error: unknown) => {
        if (stopped) return;
        const problem = error instanceof Error ? error.message : String(error);
        setGate(error instanceof HostSilent ? { kind: "host-silent", problem } : { kind: "no-session", problem });
      },
    );
    return () => { stopped = true; };
  }, [gate.kind]);
  // codex-acp does not follow a turn that is already running when it loads the thread.
  useEffect(() => {
    if (gate.kind !== "waiting-for-idle") return;
    let stopped = false;
    const waiting = gate.sessionId;
    void untilIdle(waiting, () => stopped).then(() => { if (!stopped) setGate({ kind: "open", sessionId: waiting }); });
    return () => { stopped = true; };
  }, [gate]);
  // A turn started in the TUI before the view's first prompt (the brief a worker is started
  // with, a prompt typed in the terminal) moves the view on as the host then has the session.
  useEffect(() => {
    if (gate.kind !== "first-prompt") return;
    let stopped = false;
    const waiting = gate.sessionId;
    void (async () => {
      while (!stopped) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        // The view's own first turn: it opens the thread when that turn is done.
        if (useSession.getState().prompting) continue;
        const current = await hostJson<HostSession>("/api/session").catch(() => null);
        if (stopped || !current || useSession.getState().prompting) continue;
        const next = gateFromHost(current);
        if (next.kind !== "first-prompt" || next.sessionId !== waiting) { setGate(next); return; }
      }
    })();
    return () => { stopped = true; };
  }, [gate]);
  switch (gate.kind) {
    case "finding": return <><Opening text={openingText(info.agent.name)} /><TerminalWatch agentName={info.agent.name} showsTail /></>;
    case "starts-new": return <SessionView info={info} sessionId={null} />;
    case "no-session": return <Notice>The pane has no {info.agent.name} session yet{gate.problem ? ` (${gate.problem})` : ""}.</Notice>;
    case "host-silent":
      return <ErrorNotice title={`${info.agent.name}'s view stopped answering`}
        error={{ message: `The view's host in this pane does not answer (${gate.problem}). It ends when ${info.agent.name} ends: the pane's terminal shows what happened.` }}
        agentName={info.agent.name} showsTerminal onRetry={() => setGate({ kind: "finding" })} />;
    // The TUI holds the turn meanwhile: a question it asks (an approval) is answered there.
    case "waiting-for-idle": return <><Opening text={`${info.agent.name} is working; the session shows when it is done`} /><TerminalWatch agentName={info.agent.name} /></>;
    // The whole field, with the thread's model, effort and mode, before Codex has written it.
    case "first-prompt": return <SessionView key={`first:${gate.sessionId}`} info={info} sessionId={gate.sessionId}
      onFirstTurnDone={(chosen) => { firstTurnChoices.current = chosen; setGate({ kind: "open", sessionId: gate.sessionId }); }} />;
    case "open": return <SessionView key={`open:${gate.sessionId}`} info={info} sessionId={gate.sessionId} chosen={firstTurnChoices.current} />;
  }
}

interface TerminalScreen {
  question: { kind: "menu" | "yes-no" | "continue"; text: string[] } | null;
  tail: string[];
  moving?: boolean;
}

/** How long the view waits for a session before it shows what the agent's terminal shows. */
const TERMINAL_TAIL_AFTER_MS = 6_000;
/** How often the view asks what the pane's terminal shows: while it opens, and once it is open
 *  beside a TUI that shares its session (Codex). The host reads the screen only when it changed. */
const TERMINAL_POLL_MS = 700;
const TERMINAL_POLL_OPEN_MS = 1_500;

/**
 * Watches the pane's terminal (the host's terminal-question.ts) for as long as a TUI or a shell
 * runs in it: a question there (Codex's hooks review, a folder to trust, a shell's [Y/n]) is
 * answered there. In Agents Next the view asks the app to show the terminal, and the app comes back
 * to the view once it is answered; elsewhere the view says what the terminal asks. A thread's
 * view (questions=inline, P5) never asks the app to switch: it shows the question with Answer in
 * terminal, as the conversation's last card while the conversation shows, else here. With
 * `showsTail`, after a while without a session and without a question, it shows the lines the
 * terminal stopped on (an error). A hand-off pane whose view has the session shows only the
 * view's transcript: the host answers nothing for it.
 */
function TerminalWatch({ agentName, showsTail = false, pollMs = TERMINAL_POLL_MS }: { agentName: string; showsTail?: boolean; pollMs?: number }) {
  const [screen, setScreen] = useState<TerminalScreen | null>(null);
  const [late, setLate] = useState(false);
  // The same watch goes on as the view opens (its history shows before the session is open).
  const interval = useRef(pollMs);
  interval.current = pollMs;
  useEffect(() => {
    let stopped = false;
    let asked = false;
    const timer = setTimeout(() => setLate(true), TERMINAL_TAIL_AFTER_MS);
    const poll = async () => {
      while (!stopped) {
        // Only a view someone sees watches: the app keeps a pane's page loaded while the pane
        // shows its terminal, and that page has nothing to ask.
        if (document.visibilityState === "visible") {
          const next = await hostJson<TerminalScreen>("/api/terminal-question").catch(() => null);
          if (stopped) return;
          // A screen still changing (the user answering with arrow keys, a spinner) says nothing:
          // the question it showed counts as asked until a still screen shows it gone.
          if (next && !next.moving) {
            setScreen(next);
            if (PAGE_OPTIONS.inlineQuestions) useTerminalAsk.setState({ question: next.question?.text ?? null });
            // Once per question: the app shows the terminal, and this page may stay loaded behind it.
            else if (next.question && !asked && inMacApp() && document.visibilityState === "visible") window.location.href = APP_ACTIONS.terminalQuestion;
            asked = Boolean(next.question);
          }
        }
        await new Promise((resolve) => setTimeout(resolve, interval.current));
      }
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); if (PAGE_OPTIONS.inlineQuestions) useTerminalAsk.setState({ question: null }); };
  }, []);
  const inConversation = useTerminalAsk((state) => state.shown > 0);
  const question = screen?.question;
  const tail = showsTail && late && !question && screen?.tail.length ? screen.tail : null;
  if (question && PAGE_OPTIONS.inlineQuestions) return inConversation ? null : <TerminalQuestion agentName={agentName} lines={question.text} floating />;
  if (question && inMacApp()) return null;
  if (!question && !tail) return null;
  const terminal = inMacApp()
    ? <button type="button" className="link" onClick={() => { window.location.href = APP_ACTIONS.backToTerminal; }}>Show terminal</button>
    : null;
  return (
    <div className="terminal-wait" role="status">
      {question ? (
        <>
          <div className="terminal-wait-title">{agentName} is waiting for an answer in its terminal</div>
          <pre className="terminal-wait-text">{question.text.join("\n")}</pre>
          <div className="terminal-wait-foot">Answer it in the pane's terminal; the view goes on once it is answered.</div>
        </>
      ) : (
        <>
          <div className="terminal-wait-title">{agentName} has not opened its session yet</div>
          <div className="terminal-wait-foot">Its terminal shows:</div>
          <pre className="terminal-wait-text">{tail!.join("\n")}</pre>
          <div className="terminal-wait-foot">The view goes on waiting. {terminal}</div>
        </>
      )}
    </div>
  );
}

/** Waits until the pane's agent has no turn running on the session. */
async function untilIdle(sessionId: string, stopped: () => boolean): Promise<void> {
  while (!stopped()) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const current = await hostJson<{ sessionId: string; busy?: boolean }>("/api/session").catch(() => null);
    if (current && (current.sessionId !== sessionId || !current.busy)) return;
  }
}

/** Waits until the first turn of a thread Codex had not written is over (or the pane has another
 *  session by then): written, and no turn running. */
async function untilFirstTurnDone(sessionId: string): Promise<void> {
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const current = await hostJson<HostSession>("/api/session").catch(() => null);
    if (!current) continue;
    if (current.sessionId !== sessionId || (current.persisted !== false && !current.busy)) return;
  }
}

/**
 * Whether the session's history has come in while the agent still opens the session: some of it
 * has, and nothing more for a moment (a replay comes in one burst), and the Markdown that draws
 * it is ready, so the conversation comes in whole, once. An agent that replays only as it answers
 * the load (Codex, Kiro, Pi, OpenCode) is open by then, and this never says so.
 */
/** How long a conversation waits for its result pictures to be looked up before it shows. */
const RESULTS_WAIT_MS = 600;

/** Looks up the result names of the conversation the store holds, waiting at most RESULTS_WAIT_MS. */
function preparedResults(): Promise<void> {
  const names = useSession.getState().items.flatMap((item) => item.type === "agent" ? resultNames(item.text) : []);
  return Promise.race([
    prefetchResults(names, (missing) => hostJson<{ resolved: Record<string, ChipTarget | null> }>("/api/resolve", { names: missing, near: [] }).then((value) => value.resolved)),
    new Promise<void>((resolve) => setTimeout(resolve, RESULTS_WAIT_MS)),
  ]);
}

function useHistoryCameIn(session: AcpSession | null, watching: boolean): boolean {
  const [cameIn, setCameIn] = useState<AcpSession | null>(null);
  useEffect(() => {
    if (!session || !watching || cameIn === session) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const follow = (state: SessionState) => {
      if (!historyArriving(state)) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        // The pictures under its answers are looked up first (at most a short while), so they are
        // in the conversation's first frame instead of growing rows under it after.
        void Promise.all([markdownReady.catch(() => undefined), preparedResults()]).then(() => { if (!stopped) setCameIn(session); });
      }, HISTORY_SETTLED_MS);
    };
    follow(useSession.getState());
    const unsubscribe = useSession.subscribe(follow);
    return () => { stopped = true; clearTimeout(timer); unsubscribe(); };
  }, [session, watching, cameIn]);
  return session !== null && cameIn === session;
}

/** Whether the page has a top line: a thread's page, a worker's or a
 *  coordinator's pane. */
function useHasPageLine(): boolean {
  const role = useCoordination((state) => state.role === "coordinator" || (state.role === "worker" && Boolean(state.coordinator)));
  const own = useOwnThread((state) => PAGE_OPTIONS.threadPresentation && state.thread !== null);
  return role || own;
}

/** In a low pane the top line is gone: its way to the threads stands first in the prompt. */
function CompactPageLink() {
  const coordination = useCoordination();
  const isCoordinator = coordination.role === "coordinator";
  const { count, needsYou } = threadCount(coordination);
  return (
    <a className="crumb-link count compact-link" href={threadHref()} title="Click: open beside · ⌥-click: as a tab">
      {isCoordinator && needsYou && <StateMark state="needs-you" />}
      {isCoordinator ? `${count} ${count === 1 ? "thread" : "threads"}` : "Threads"}
    </a>
  );
}

/** A coordinator's open threads, and whether one of them waits on you. */
function threadCount(coordination: ReturnType<typeof useCoordination.getState>): { count: number; needsYou: boolean } {
  const threads = coordination.threads?.filter((thread) => thread.threadState !== "resolved");
  return {
    count: threads?.length ?? coordination.workers.length,
    needsYou: (threads ?? []).some((thread) => thread.threadState === "needs-you") || coordination.workers.some((worker) => workerState(worker) === "needs-you"),
  };
}

/** The page's top line, which holds the pane's role (Thread links, L10; Peter, 2026-11-26: in the
 *  page, as Claude does): a thread beside you and a worker's pane say "Threads › <title>", Threads
 *  a link to the coordinator's threads (in the same tab beside you, beside the pane in a worker's);
 *  a coordinator's says "<program> · 7 threads", the count a link to its threads. In a low
 *  pane it is not there at all (fold.ts). */
function PageLine() {
  const compact = usePageSize((state) => state.compact);
  const coordination = useCoordination();
  const own = useOwnThread((state) => (PAGE_OPTIONS.threadPresentation ? state.thread : null));
  let line: ReactNode = null;
  // Every top line starts with the project (C3): its name goes to the coordinator.
  const project = coordination.programName ?? "Project";
  if ((coordination.role === "worker" && coordination.coordinator) || own) {
    // A thread's page says it is a thread even while its coordinator's pane is gone.
    const title = coordination.threadTitle ?? own?.title ?? coordination.task ?? own?.task;
    line = (
      <nav className="crumb" aria-label="Thread">
        <a className="crumb-link" href={COORDINATOR_HREF} title="Click: go to the coordinator · ⌥-click: as a tab">{project}</a>
        <span className="crumb-sep" aria-hidden="true">›</span>
        <>
          <a className="crumb-link" href={threadHref()} title="Click: open beside · ⌥-click: as a tab">Threads</a>
          <span className="crumb-sep" aria-hidden="true">›</span>
          <span className="crumb-here" title={coordination.task ?? own?.task}>{title}</span>
        </>
      </nav>
    );
  } else if (coordination.role === "coordinator") {
    const { count, needsYou } = threadCount(coordination);
    line = (
      <nav className="crumb" aria-label="Coordinator">
        <span className="crumb-here">{project}</span><span className="crumb-sep" aria-hidden="true">·</span>
        <a className="crumb-link count" href={threadHref()} title="Click: open beside · ⌥-click: as a tab">
          {needsYou && <StateMark state="needs-you" />}{count} {count === 1 ? "thread" : "threads"}
        </a>
        <span className="crumb-sep notes" aria-hidden="true">·</span><a className="crumb-link notes" href={NOTES_HREF} title="Click: open the project's notes beside · ⌥-click: as a tab · ⌘-click: open in its app">Notes</a>
      </nav>
    );
  }
  if (!line || compact) return null;
  const isThread = coordination.role !== "coordinator";
  // Its session is dead: the page says so where it says what it is (its row and chip do too).
  const dead = isThread && coordination.threadState === "dead" ? coordination.threadNote ?? "Not responding" : null;
  const showsAgent = isThread && PAGE_OPTIONS.threadPresentation && appHandler(APP_HANDLERS.threadAction);
  return (
    <div className="crumb-bar">
      {line}
      {dead && <span className="crumb-dead" title={dead}><StateMark state="dead" />{dead}</span>}
      {showsAgent && (
        <button type="button" className="crumb-agent" title="Show the agent's own session"
          onClick={() => { void appHandler(APP_HANDLERS.threadAction)?.postMessage({ action: "show-session" }); }}>Show Agent</button>
      )}
    </div>
  );
}

/** A coordinator's page before anything is said to it: what it is and what it does. */
function CoordinatorIntro({ cwd }: { cwd: string }) {
  const name = useCoordination((state) => state.programName);
  return (
    <div className="coordinator-intro">
      <h1>{name ?? "Project"}</h1>
      <p>This is the project's coordinator, in {cwd}. Tell it what you want done. It splits larger work into threads, runs them out of sight, and tells you when something needs you.</p>
    </div>
  );
}

/** A thread page's brief, under its top line (C3): folded to three lines, "Brief ›" opens it. */
function ThreadBrief() {
  const brief = useOwnThread((state) => (PAGE_OPTIONS.threadPresentation ? state.thread?.brief : undefined));
  const [open, setOpen] = useState(false);
  if (!brief) return null;
  return (
    <div className={`thread-brief${open ? " open" : ""}`}>
      <button type="button" className="thread-brief-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        Brief <svg className="chev" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
      </button>
      <div className="thread-brief-body say">
        <Suspense fallback={<p className="plain">{brief}</p>}><Markdown text={brief} streaming={false} /></Suspense>
      </div>
    </div>
  );
}

/** A turn's work on a thread page (P9): one line, "Working 2m · <gist>" while the agent works,
 *  "Worked 2m" after. Its steps are in the session (Show Agent). */
function WorkLine({ turn, working, cwd }: { turn: Turn; working: boolean; cwd: string }) {
  const now = useNow(working);
  const plan = useShownPlan();
  let gist: string | undefined;
  if (working) {
    gist = planSummary(plan).current?.content;
    const step = turn.steps.at(-1);
    if (!gist && step?.type === "tool" && step.call.status !== "completed" && step.call.status !== "failed") {
      const { verb, target } = describeCall(step.call, cwd);
      // Only the verb is the line's own word; a path or command keeps its case.
      gist = `${(PRESENT[verb] ?? verb).toLowerCase()} ${target}`.trim();
    }
  }
  const text = workLine(turn, working, now, gist);
  if (!text) return null;
  return <div className={`work-line${working ? " working" : ""}`}>{working ? <span className="shim"><ShimmerText text={text} /></span> : text}</div>;
}

/** What the pane's terminal asks now (TerminalWatch), for a thread page that shows it in the
 *  conversation (P5), and whether the conversation shows it. */
const useTerminalAsk = create<{ question: string[] | null; shown: number }>(() => ({ question: null, shown: 0 }));

/** A question the thread's terminal asks, as the page's last card (P5): the user answers it there
 *  with Answer in terminal; the app never switches the tab to its terminal by itself. */
function TerminalQuestionCard({ agentName }: { agentName: string }) {
  const question = useTerminalAsk((state) => state.question);
  useEffect(() => {
    useTerminalAsk.setState((state) => ({ shown: state.shown + 1 }));
    return () => useTerminalAsk.setState((state) => ({ shown: state.shown - 1 }));
  }, []);
  if (!question) return null;
  return <TerminalQuestion agentName={agentName} lines={question} />;
}

function TerminalQuestion({ agentName, lines, floating = false }: { agentName: string; lines: string[]; floating?: boolean }) {
  return (
    <div className={floating ? "terminal-wait" : "close-card terminal-ask"} role="group" aria-label="Question in its terminal" data-waits={floating ? undefined : ""}>
      <div className={floating ? "terminal-wait-title" : "close-why"}>{agentName} asks in its terminal</div>
      <pre className="terminal-wait-text">{lines.join("\n")}</pre>
      {inMacApp()
        ? <div className="close-actions"><button type="button" className="pbtn" onClick={() => { window.location.href = APP_ACTIONS.answerInTerminal; }}>Answer in terminal</button></div>
        : <div className="terminal-wait-foot">Answer it in the pane's terminal; the view goes on once it is answered.</div>}
    </div>
  );
}

/** How long a view whose open session lost its connection waits before each look at its host:
 * about two and a half minutes in all, as the app's terminals try (a network back, a Mac awake). */
const RECONNECT_AFTER_SECONDS = [1, 2, 4, 8, 15, 30, 30, 30, 30];

/** Whether the view's host serves its page again. */
async function hostAnswers(): Promise<boolean> {
  try {
    const response = await fetch("/", { cache: "no-store" });
    return response.ok;
  } catch {
    return false;
  }
}

/** The session, loaded and followed live; with no session given, one the view starts. */
function SessionView({ info, sessionId, onFirstTurnDone, chosen }: {
  info: HostInfo; sessionId: string | null;
  /** The session is a Codex thread not written yet (acp-connection firstTurn): its first turn is
   *  over, and the view opens it anew. */
  onFirstTurnDone?: (chosen: FirstTurnChoices) => void;
  /** Settings chosen in the view of the session's first turn, set again once it is open. */
  chosen?: FirstTurnChoices;
}) {
  const dispatch = useSession((s) => s.dispatch);
  const [phase, send] = useReducer(nextViewPhase, { kind: "connecting" } as ViewPhase);
  const phaseNow = useRef(phase);
  phaseNow.current = phase;
  // A new connection for a retry, or for "Take over here", which asks the host for the session
  // another view has.
  const [reconnects, setReconnects] = useState(0);
  const [takeOvers, setTakeOvers] = useState(0);
  const takeOverHere = () => setTakeOvers((count) => count + 1);
  const opening = useOpeningConversation((s) => s.text);
  // An open session whose connection closed (a remote pane's tunnel dropped, a laptop slept):
  // the view connects again by itself once its host answers, as Reconnect does.
  const [lost, setLost] = useState(0);
  const [looks, setLooks] = useState(false);
  // The first turn's connection ends once the turn is over: no failure to show.
  const firstTurnOver = useRef(false);
  const firstTurnDone = useRef(onFirstTurnDone);
  firstTurnDone.current = onFirstTurnDone;
  const firstTurn = Boolean(onFirstTurnDone);
  const session = useMemo(() => !token ? null : connectSession({
      url: `ws://${location.host}/acp?token=${encodeURIComponent(token)}`,
      sessionId, cwd: info.cwd, agentId: info.agent.id, dispatch, takeOver: takeOvers > 0,
      onTakenOver: () => send({ type: "taken-over" }),
      firstTurn: firstTurn ? {
        done: untilFirstTurnDone,
        onDone: (choices) => { firstTurnOver.current = true; firstTurnDone.current?.(choices); },
      } : undefined,
    }), [info.cwd, info.agent.id, dispatch, takeOvers, reconnects, firstTurn]);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    let loaded = false;
    send({ type: "connect" });
    Promise.all([session.load(), markdownReady.catch(() => undefined)])
      // The pictures under its answers are looked up before it shows (prefetchResults).
      .then(([loadedSession]) => preparedResults().then(() => [loadedSession] as const))
      .then(([loadedSession]) => {
        if (cancelled) return;
        loadedSessionId = loadedSession.sessionId;
        // A reload opens the session the view started.
        if (!sessionId) history.replaceState(null, "", `/thread/${encodeURIComponent(loadedSession.sessionId)}${location.search}${location.hash}`);
        mark("loaded");
        loaded = true;
        send({ type: "loaded" });
        if (chosen?.size) void applyChoices(session, chosen).catch(() => {});
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        if (reason instanceof CannotLoadSession) { send({ type: "cannot-load", version: reason.agentInfo?.version }); return; }
        if (reason instanceof OpenElsewhere) { session.close(); send({ type: "open-elsewhere" }); return; }
        send({ type: "failed", failure: { title: "The session could not be opened", detail: errorDetail(reason) } });
      });
    session.closed.then(
      () => {
        if (cancelled || firstTurnOver.current) return;
        send({ type: "failed", failure: { title: `The connection to ${info.agent.name} closed`, detail: { message: loaded
          ? `The view lost its connection, or ${info.agent.name} exited. It reconnects by itself when its host answers again.`
          : `The view lost its connection, or ${info.agent.name} exited.` } } });
        if (loaded) setLost((count) => count + 1);
      },
      (reason: unknown) => { if (!cancelled) send({ type: "failed", failure: { title: `The connection to ${info.agent.name} broke`, detail: errorDetail(reason) } }); },
    );
    return () => { cancelled = true; };
  }, [session, info.agent.name]);

  useEffect(() => {
    if (lost === 0) return;
    let stopped = false;
    setLooks(true);
    void (async () => {
      for (const seconds of RECONNECT_AFTER_SECONDS) {
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
        if (stopped) return;
        // Only the lost connection: never one another view took over, nor a view the user
        // already reconnected.
        if (phaseNow.current.kind !== "failed") return;
        if (await hostAnswers()) {
          if (!stopped && phaseNow.current.kind === "failed") setReconnects((count) => count + 1);
          return;
        }
      }
      if (!stopped) setLooks(false);
    })();
    return () => { stopped = true; };
  }, [lost]);

  // In the iPhone app the tunnel comes back with the app, and says so: no wait for the next look.
  useEffect(() => {
    if (!PHONE) return;
    const page = window as unknown as Record<string, unknown>;
    page[HOSTED_APP.reconnected] = (given: unknown) => {
      if (given !== token) return false;
      if (phaseNow.current.kind === "failed") setReconnects((count) => count + 1);
      return true;
    };
    return () => { delete page[HOSTED_APP.reconnected]; };
  }, []);

  // The host keeps the agent of the pane in front awake.
  useEffect(() => {
    if (!session) return;
    const report = () => session.focus(document.hasFocus() && document.visibilityState === "visible");
    report();
    window.addEventListener("focus", report);
    window.addEventListener("blur", report);
    document.addEventListener("visibilitychange", report);
    return () => {
      window.removeEventListener("focus", report);
      window.removeEventListener("blur", report);
      document.removeEventListener("visibilitychange", report);
    };
  }, [session]);

  const historyShown = useHistoryCameIn(session, phase.kind === "connecting");

  // Another conversation is opening in the pane: its connection ends as the pane's agent starts
  // again, which is no error to show.
  if (opening) return <Opening text={opening} />;
  switch (phase.kind) {
    case "cannot-load": {
      // Copilot's changelog has ACP sessions resumed from 1.0.95 (0.0.406 cannot load one).
      const minimum = info.agent.id === "github-copilot-cli" ? "1.0.95 or later" : "a version that can";
      return (
        <Notice>
          <div>
            This {info.agent.name}{phase.version ? ` (${phase.version})` : ""} can't open its session in the web view: it cannot load an existing session (ACP <code>session/load</code>).
            <br />Update {info.agent.name} to {minimum}, or go on in the terminal.
          </div>
        </Notice>
      );
    }
    case "taken-over":
      return (
        <Notice>
          <div>The session was taken over by another view. <button type="button" className="link" onClick={takeOverHere}>Take it back here</button></div>
        </Notice>
      );
    case "open-elsewhere":
      return (
        <Notice>
          <div>The session is already open in another view. <button type="button" className="link" onClick={takeOverHere}>Take over here</button></div>
        </Notice>
      );
    case "failed":
      // A phone's connection comes and goes: the conversation stays while it is looked for again.
      if (PHONE && looks && session) return <Conversation session={session} info={info} opening="Connecting again…" />;
      return <ErrorNotice title={phase.failure.title} error={phase.failure.detail} agentName={info.agent.name}
        onRetry={() => setReconnects((count) => count + 1)} />;
    case "connecting":
      // The session's history has come in while the agent still opens it (Claude replays its
      // transcript while Claude Code starts): it shows, and the field once the agent has it.
      if (session && historyShown) return <><Conversation session={session} info={info} opening={`${info.agent.name} is opening the session…`} /><TerminalWatch agentName={info.agent.name} /></>;
      return <><Opening text={openingText(info.agent.name)} /><TerminalWatch agentName={info.agent.name} /></>;
    case "open":
      if (!session) return <><Opening text={openingText(info.agent.name)} /><TerminalWatch agentName={info.agent.name} /></>;
      // An agent that shares its session live (Codex) runs its TUI beside the view for as long as
      // the view is open: a question it asks there is answered there.
      return <><Conversation session={session} info={info} /><TerminalWatch agentName={info.agent.name} pollMs={TERMINAL_POLL_OPEN_MS} /></>;
  }
}

/** A review opened as a pane of its own (/review/<id>): its comments go back to the view that
 *  opened it, through the host. */
function ReviewPage({ id }: { id: string }) {
  // `readOnly`: changes no agent made (`agents review`, for Agents Next's Changes), to read only.
  type Review = { changes: FileChange[]; cwd: string; agentName: string; focus?: string; message?: string; readOnly?: boolean };
  const [review, setReview] = useState<Review | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "sent" | "missing">("loading");
  useEffect(() => {
    hostJson<Review>(`/api/review/${encodeURIComponent(id)}`)
      .then((value) => {
        setReview(value);
        setState("ready");
        document.title = value.readOnly ? (value.focus ?? value.changes[0]?.path ?? "Changes").split("/").pop()! : `Changes – ${value.agentName}`;
      })
      .catch(() => setState("missing"));
  }, [id]);
  if (state === "missing") return <Notice>The review is gone. Open it again from the agent's view or Changes.</Notice>;
  if (!review) return <Notice>Opening the review…</Notice>;
  if (state === "sent") return <Notice>The comments were sent to {review.agentName}. The pane can be closed.</Notice>;
  return (
    <div className="view review-page">
      <ReviewPane changes={review.changes} cwd={review.cwd} agentName={review.agentName} focus={review.focus} message={review.message}
        onSend={review.readOnly ? undefined : (text) => {
          void fetch(`/api/review/${encodeURIComponent(id)}/send`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ text }),
          }).then((response) => setState(response.ok ? "sent" : "missing"));
        }} />
    </div>
  );
}

/** The app shows the view with ?agents-next=acp-view; there a review gets a pane of its own. */
const OPEN_REVIEW_BESIDE = new URLSearchParams(location.search).get("agents-next") === "acp-view";
const reviewId = decodeURIComponent(location.pathname.match(/^\/review\/([^/]+)/)?.[1] ?? "") || null;
const beadId = decodeURIComponent(location.pathname.match(/^\/bead\/([^/]+)/)?.[1] ?? "") || null;
const outputId = decodeURIComponent(location.pathname.match(/^\/output\/([^/]+)/)?.[1] ?? "") || null;
/** The project's name on a top line: the app goes to its coordinator. Notes: its MEMORY.md, beside. */
const COORDINATOR_HREF = "agents-coordinator:";
/** A page drawn from a record (?page=record): the app gives it its record. */
const recordPage = typeof location !== "undefined" && new URLSearchParams(location.search).get("page") === "record";
/** A record's subagents (?page=subagents): the app gives it the record too. */
const subagentsPage = typeof location !== "undefined" && new URLSearchParams(location.search).get("page") === "subagents";
/** A subagent's transcript (?page=transcript&run=…, threads rework, step 4): the app gives it the
 *  record and the run's session log as updates. */
const transcriptPage = typeof location !== "undefined" && new URLSearchParams(location.search).get("page") === "transcript";
/** What agents ran in the app (?page=activity, M6): the app gives it the log. */
const activityPage = typeof location !== "undefined" && new URLSearchParams(location.search).get("page") === "activity";
if (activityPage) definePageEntry(PAGE_ENTRIES.applyActivity, (value: unknown) => { useActivity.setState({ groups: readActivity(value) }); });
const threadsPageProgram = typeof location !== "undefined" && new URLSearchParams(location.search).get("page") === "threads"
  ? new URLSearchParams(location.search).get("program") : null;
const NOTES_HREF = "agents-notes:";

/** A coordinator's threads (/threads?program=&from=). */
const threadsOf = location.pathname === "/threads"
  ? (() => {
      const params = new URLSearchParams(location.search);
      const program = params.get("program") ?? "";
      const folder = params.get("folder") ?? "";
      return program || folder ? { program, folder } : null;
    })()
  : null;

/** A row's mark: Working spins, Waits for you is orange, Idle is the dashed grey circle every
 *  other view gives an idle thread (Peter, 2026-12-18; it showed nothing before). */
function RowMarkView({ mark }: { mark: RowMark }) {
  // Failed (threads rework, D8): the last turn failed or stopped unexpectedly, in red.
  if (mark === "failed") return <span className="thread-mark failed" aria-label="Failed"><svg className="wk-mark failed" viewBox="0 0 10 10" role="img" aria-label="Failed"><circle cx="5" cy="5" r="4.2" fill="currentColor" /></svg></span>;
  const state = mark === "waits" ? "needs-you" : mark;
  return <span className={`thread-mark ${state}`}><StateMark state={state} /></span>;
}

/** The small pane icon the app uses for panes, before where a thread's tab is. */
function PaneGlyph() {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true" className="pane-glyph">
      <rect x="1.5" y="2" width="9" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.1" />
      <path d="M1.5 4.5h9" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  );
}

/** The mark of the agent that ran a thread's latest turn, at its row's end (Peter, 2026-12-17); a
 *  click opens that agent beside the list, ⌥-click or the middle button as a tab, as its page's
 *  agent icon and a row in Agents do. Its room is kept while there is none: nothing moves. */
function ThreadAgent({ thread }: { thread: ThreadRow }) {
  const { agent, run } = thread;
  if (!agent) return <span className="thread-agent" aria-hidden="true" />;
  const name = agentMarkName(agent);
  const open = (event: { altKey: boolean; button: number; preventDefault(): void; stopPropagation(): void }) => {
    // The row is a link to the thread: the mark opens the agent instead.
    event.preventDefault();
    event.stopPropagation();
    recordAct({ action: "open-agent", task: thread.task, run, gesture: event.button === 1 ? "tab" : agentGesture(event) });
  };
  // A mark this small is no target for a finger, so on a phone it is only a picture, also to VoiceOver.
  if (!run || FINGER) return <span className="thread-agent" role="img" aria-label={name} title={`${name} ran its latest turn`}><AgentMark agent={agent} size={13} /></span>;
  return (
    <span className="thread-agent opens" role="button" aria-label={`Show ${name}`}
      title={`${name} ran its latest turn · Click: show the agent · ⌥-click: as a tab`}
      onMouseDown={(event) => event.stopPropagation()} onClick={open} onAuxClick={(event) => { if (event.button === 1) open(event); }}>
      <AgentMark agent={agent} size={13} />
    </span>
  );
}

/** The foot of a list that shows a part of its rows: "N more" lets the next ones go on where it
 *  stands, and "Less" folds them again. */
function MoreLess({ name, more, less, onMore, onLess, ref }: { name: string; more: number; less: boolean; onMore: () => void; onLess: () => void; ref: Ref<HTMLDivElement> }) {
  const chevron = (d: string) => <svg viewBox="0 0 10 10" aria-hidden="true"><path d={d} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>;
  return (
    <div ref={ref} className="thread-more" data-move={name}>
      {more > 0 && <button type="button" className="thread-fold in-section" aria-expanded={less} onClick={onMore}>{chevron("M2 3.5l3 3 3-3")}{more} more</button>}
      {less && <button type="button" className="thread-fold in-section" aria-expanded={true} onClick={onLess}>{chevron("M2 6.5l3-3 3 3")}Less</button>}
    </div>
  );
}

function FoldChevron({ open }: { open: boolean }) {
  return <svg viewBox="0 0 10 10" aria-hidden="true" className={open ? "open" : undefined}><path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>;
}

/** The project's Threads list (P3, C3): its threads in sections, a row each with its mark, title,
 *  one line, age and where its own tab is; all but the newest idle ones, and the resolved ones,
 *  folded, those a page at a time. A row is a link to its
 *  thread like any other: the app's one link rule takes its clicks and their modifiers, and Return
 *  on the selected row is a click with the same ones. A row that changes section glides there, and
 *  while the pointer is over the list every row keeps its place (useSoftMoves, heldSections). */
function ThreadsPage({ program: named, folder }: { program: string; folder: string }) {
  const { list, fromApp } = useThreadsList();
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useKeptState<string | null>(`${named}:selected`, new URLSearchParams(location.search).get("from"));
  const [showsResolved, setShowsResolved] = useKeptState(`${named}:resolved`, false);
  // Whether the idle threads under the fold show; undecided until the rows come.
  const [showsEarlier, setShowsEarlier] = useKeptState<boolean | null>(`${named}:earlier`, null);
  useEffect(() => { document.title = "Threads"; }, []);
  // A page the app does not feed reads the host's listing once.
  useEffect(() => {
    const timer = setTimeout(() => {
      if (useThreadsList.getState().fromApp) return;
      const query = named ? `program=${encodeURIComponent(named)}` : `folder=${encodeURIComponent(folder)}`;
      hostJson<{ name: string; program: string; threads: Array<{ task: string; title: string; state: string }> }>(`/api/threads?${query}`)
        .then((value) => { if (!useThreadsList.getState().fromApp) useThreadsList.setState({ list: rowsFromListing(value, value.program ?? named) }); }, () => setFailed(true));
    }, 1500);
    return () => clearTimeout(timer);
  }, [named, folder]);
  // A tab New Project made names its project's folder: the rows name its program.
  const program = list?.program || named;
  const { open, resolved: allResolved } = useMemo(() => splitRows(list?.threads ?? []), [list]);
  // While the pointer is over the list, rows stay where they were drawn; they move when it leaves.
  const [pointerOver, setPointerOver] = useState(false);
  const drawnSections = useRef<PlacedSection[]>([]);
  const sections = useMemo(() => (pointerOver ? heldSections(drawnSections.current, list?.threads ?? []) : threadSections(open)), [list, open, pointerOver]);
  // One resolved under the pointer stands where it stood until then, and only there.
  const resolved = useMemo(() => {
    const placed = new Set(sections.flatMap((section) => section.rows.map((row) => row.task)));
    return allResolved.filter((row) => !placed.has(row.task));
  }, [sections, allResolved]);
  useLayoutEffect(() => { drawnSections.current = placedSections(sections); }, [sections]);
  // Idle shows its newest rows; the rest fold under them, at the foot of the section.
  const drawnFold = useRef<DrawnFold | undefined>(undefined);
  const idle = useMemo(() => foldIdle(sections.find((section) => section.name === "Idle")?.rows ?? [], pointerOver ? drawnFold.current : undefined), [sections, pointerOver]);
  useLayoutEffect(() => { drawnFold.current = { folded: idle.rest.length > 0, shown: new Set(idle.shown.map((row) => row.task)) }; }, [idle]);
  // Back from a thread under the fold, the fold is open as it was left.
  useLayoutEffect(() => {
    if (list && showsEarlier === null) setShowsEarlier(idle.rest.some((row) => row.task === selected));
  }, [list, showsEarlier, idle, selected]);
  // Resolved shows its latest, and a page more with each press: a project gathers hundreds.
  const [resolvedAsked, setResolvedAsked] = useKeptState(`${named}:asked`, RESOLVED_SHOWN);
  const resolvedPage = useMemo(() => pageOf(resolved.length, resolvedAsked), [resolved, resolvedAsked]);
  // "N more" lets the rest go on where it stood, and "Less" comes after them. Less puts "N more"
  // where the pointer pressed, by scrolling as far as the rows took, so the place in the list is kept.
  const idleFoot = useRef<HTMLDivElement>(null);
  const resolvedFoot = useRef<HTMLDivElement>(null);
  const pressed = useRef<{ foot: RefObject<HTMLDivElement | null>; top: number; focused: boolean; less: boolean } | null>(null);
  // The rows that come under the pointer take no click for a moment: a double click on "N more"
  // opened a thread. These are the tasks that were drawn before them.
  const [settling, setSettling] = useState<ReadonlySet<string> | null>(null);
  const drawsStill = useRef(false);
  const pressFoot = (foot: RefObject<HTMLDivElement | null>, less: boolean, change: () => void) => {
    const box = foot.current;
    if (box) pressed.current = { foot, top: box.getBoundingClientRect().top, focused: box.contains(document.activeElement), less };
    drawsStill.current = less;
    setSettling(less ? null : new Set(ordered.map((thread) => thread.task)));
    change();
  };
  useLayoutEffect(() => {
    const from = pressed.current;
    pressed.current = null;
    const box = from?.foot.current;
    if (!from || !box) return;
    if (from.focused) box.querySelector("button")?.focus({ preventScroll: true });
    const scroll = box.closest<HTMLElement>(".scroll");
    if (from.less && scroll) scroll.scrollTop += box.getBoundingClientRect().top - from.top;
  }, [showsEarlier, resolvedAsked]);
  useEffect(() => {
    if (!settling) return;
    const timer = setTimeout(() => setSettling(null), 400);
    return () => clearTimeout(timer);
  }, [settling]);
  const listBox = useRef<HTMLDivElement>(null);
  useSoftMoves(listBox, drawsStill);
  const resolvedGroups = useMemo(() => (showsResolved ? timeGroups(resolved) : []), [resolved, showsResolved]);
  const drawnGroups = useMemo(() => firstRows(resolvedGroups, resolvedPage.shown), [resolvedGroups, resolvedPage]);
  const ordered = useMemo(() => [
    ...sections.flatMap((section) => (section.name === "Idle" ? [...idle.shown, ...(showsEarlier ? idle.rest : [])] : section.rows)),
    ...drawnGroups.flatMap((group) => group.rows),
  ], [sections, idle, showsEarlier, drawnGroups]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!ordered.length) return;
      const at = ordered.findIndex((thread) => thread.task === selected);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const next = event.key === "ArrowDown" ? Math.min(ordered.length - 1, at + 1) : Math.max(0, at < 0 ? 0 : at - 1);
        setSelected(ordered[next].task);
      } else if (event.key === "Enter" && at >= 0) {
        event.preventDefault();
        document.querySelector<HTMLElement>(".thread-row.selected")?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true, altKey: event.altKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey }),
        );
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ordered, selected, program]);
  if (!list && isHub) return <HubOpening />;
  if (!list) return failed && !fromApp ? <Notice>The threads could not be read.</Notice> : <Notice>Opening the threads…</Notice>;
  const row = (thread: ThreadRow) => (
    <a key={thread.task} style={settling && !settling.has(thread.task) ? { pointerEvents: "none" } : undefined} href={`agents-thread:${encodeURIComponent(thread.task)}`} draggable={false} className={`thread-row ${thread.mark}${thread.task === selected ? " selected" : ""}`}
      data-move={`row:${thread.task}`} data-mark={thread.mark}
      // The Threads page is a place: a row opens its thread here, as the page goes (link rule,
      // 2026-12-05); the tooltip said "beside".
      title="Click: open here · ⌥-click: as a tab"
      onMouseDown={() => setSelected(thread.task)}>
      <RowMarkView mark={thread.mark} />
      <span className="thread-text">
        <span className="thread-line1">
          <span className="thread-title">{thread.title}</span>
          <span className="thread-age">{shortAge(thread.at)}</span>
          <ThreadAgent thread={thread} />
        </span>
        {(thread.line || thread.place || thread.on) && (
          <span className="thread-line2">
            <span className="thread-detail">{thread.line ?? ""}</span>
            {thread.on && thread.mark !== "resolved" && <span className="thread-place" title={thread.away ? `${thread.on} is not connected` : undefined}><span>{thread.away ? `${thread.on} is away` : `on ${thread.on}`}</span></span>}
            {thread.place && <span className="thread-place"><PaneGlyph />{thread.place}</span>}
          </span>
        )}
      </span>
    </a>
  );
  return (
    <div className="view threads-page"><div className="main">
      {/* The same line, in the same place, as on the coordinator's and a thread's page. */}
      {isHub ? <HubBar project={list.name} /> : <div className="crumb-bar">
        <nav className="crumb deep" aria-label="Threads">
          <a className="crumb-link" href={COORDINATOR_HREF} title="Click: go to the coordinator · ⌥-click: as a tab">{list.name}</a>
          <span className="crumb-sep" aria-hidden="true">›</span>
          <span className="crumb-here">Threads</span>
        </nav>
      </div>}
      <div className="scroll"><div className="col">
      {open.length === 0 && allResolved.length === 0 && <p className="threads-empty">Threads your coordinator starts show here.</p>}
      {/* The rows' own box: the pointer holds them only while it is over them, not the page's margins. */}
      <div className="thread-list" ref={listBox} onPointerEnter={() => setPointerOver(true)} onPointerLeave={() => setPointerOver(false)}>
      {sections.map((section) => (
        <section className="thread-group" key={section.name} aria-label={section.name}>
          <h3 className="thread-section" data-move={`section:${section.name}`}>{section.name}</h3>
          {(section.name === "Idle" ? idle.shown : section.rows).map((thread) => row(thread))}
          {section.name === "Idle" && idle.rest.length > 0 && (
            <>
              {showsEarlier && idle.rest.map((thread) => row(thread))}
              <MoreLess ref={idleFoot} name={showsEarlier ? "less" : "more"} more={showsEarlier ? 0 : idle.rest.length} less={showsEarlier === true}
                onMore={() => pressFoot(idleFoot, false, () => setShowsEarlier(true))} onLess={() => pressFoot(idleFoot, true, () => setShowsEarlier(false))} />
            </>
          )}
        </section>
      ))}
      {resolved.length > 0 && (
        <section className="thread-group">
          <button type="button" className="thread-fold" data-move="fold" aria-expanded={showsResolved} onClick={() => { setShowsResolved(!showsResolved); setResolvedAsked(RESOLVED_SHOWN); }}>
            <FoldChevron open={showsResolved} />
            Resolved · {resolved.length}
          </button>
          {drawnGroups.map((group) => (
            <Fragment key={group.name}>
              {resolvedGroups.length > 1 && <h4 className="thread-time" data-move={`time:${group.name}`}>{group.name}</h4>}
              {group.rows.map((thread) => row(thread))}
            </Fragment>
          ))}
          {showsResolved && (resolvedPage.more > 0 || resolvedPage.less) && (
            <MoreLess ref={resolvedFoot} name={`resolved-foot:${resolvedPage.shown}`} more={resolvedPage.more} less={resolvedPage.less}
              onMore={() => pressFoot(resolvedFoot, false, () => setResolvedAsked(resolvedPage.next))} onLess={() => pressFoot(resolvedFoot, true, () => setResolvedAsked(RESOLVED_SHOWN))} />
          )}
        </section>
      )}
      </div>
    </div></div></div></div>
  );
}

/** What agents ran in the app, newest first, by agent (Agent Activity, M6). */
function ActivityPage() {
  const groups = useActivity((state) => state.groups);
  useEffect(() => { document.title = "Agent Activity"; }, []);
  if (!groups) return <Notice>Opening Agent Activity…</Notice>;
  return (
    <div className="view threads-page activity-page"><div className="main">
      <div className="crumb-bar">
        <nav className="crumb" aria-label="Agent Activity"><span className="crumb-here">Agent Activity</span></nav>
      </div>
      <div className="scroll"><div className="col">
        {groups.length === 0 && <p className="threads-empty">What agents do in the app shows here: the panes they open, close or show you, what they type and the settings they change.</p>}
        {groups.map((group) => (
          <section className="thread-group" key={group.agent} aria-label={group.agent}>
            <h3 className="thread-section">{group.agent}</h3>
            {group.rows.map((row) => (
              <div key={row.id} className={`activity-row${row.state ? ` ${row.state}` : ""}`} title={row.why}>
                <span className="activity-time">{activityTime(row.at)}</span>
                <span className="activity-line">{row.line}</span>
                {row.mark && <span className="activity-mark">{row.mark}</span>}
              </div>
            ))}
          </section>
        ))}
      </div></div>
    </div></div>
  );
}

/** A command's output, opened beside its pane (/output/<id>). */
function OutputPage({ id }: { id: string }) {
  const [output, setOutput] = useState<{ title: string; text: string } | null | undefined>(undefined);
  useEffect(() => {
    hostJson<{ title: string; text: string }>(`/api/output/${encodeURIComponent(id)}`).then((value) => { setOutput(value); document.title = value.title; }, () => setOutput(null));
  }, [id]);
  if (output === undefined) return <Notice>Opening the output…</Notice>;
  if (output === null) return <Notice>The output is gone. Open it again from the agent's view.</Notice>;
  return (
    <div className="view output-page"><div className="main"><div className="scroll"><div className="col">
      <div className="bead-head"><span className="mono">{output.title}</span></div>
      <pre className="full-output">{output.text}</pre>
    </div></div></div></div>
  );
}

interface BeadDetail { id: string; title: string; status: string; priority?: number; type?: string; description?: string; notes?: string; updated?: string }

/** A bead the agent named, opened as a page beside its pane (/bead/<id>). */
function BeadPage({ id }: { id: string }) {
  const [bead, setBead] = useState<BeadDetail | null | undefined>(undefined);
  useEffect(() => {
    hostJson<BeadDetail>(`/api/bead/${encodeURIComponent(id)}`).then((value) => { setBead(value); document.title = `${value.id} – ${value.title}`; }, () => setBead(null));
  }, [id]);
  if (bead === undefined) return <Notice>Opening {id}…</Notice>;
  if (bead === null) return <Notice>There is no bead {id} in this project.</Notice>;
  const meta = [bead.type, bead.status.replace(/_/g, " "), bead.priority !== undefined ? `P${bead.priority}` : null, bead.updated ? `updated ${new Date(bead.updated).toLocaleString()}` : null].filter(Boolean).join(" · ");
  return (
    <div className="view bead-page"><div className="main"><div className="scroll"><div className="col">
      <div className="bead-head"><span className="mono">{bead.id}</span><span className="dim">{meta}</span></div>
      <h1>{bead.title}</h1>
      {bead.description && <div className="say"><Suspense fallback={<p className="plain">{bead.description}</p>}><Markdown text={bead.description} streaming={false} /></Suspense></div>}
      {bead.notes && (<><h2>Notes</h2><div className="say"><Suspense fallback={<p className="plain">{bead.notes}</p>}><Markdown text={bead.notes} streaming={false} /></Suspense></div></>)}
    </div></div></div></div>
  );
}

/** The specimen page (C6): every block of a project's pages in its states, drawn by the same
 *  components the pages use, as the test picture. /specimen shows each page as a frame, light and
 *  dark, wide, narrow and low; /specimen?frame=<coordinator|thread|threads> draws one. */
const specimenFrame = location.pathname === "/specimen" ? new URLSearchParams(location.search).get("frame") ?? "" : null;

const SPECIMEN_CWD = "/code/product";
/** Ten minutes ago: the working turn's clock counts from now. */
const SPECIMEN_AT = Date.now() - 600_000;

function specimenTurn(id: string, user: string | null, answer: string | null, times: { from: number; to?: number }, changes: FileChange[] = []): Turn {
  return {
    id,
    user: user === null ? undefined : { type: "user", id: `${id}-u`, text: user, attachments: [], at: times.from },
    steps: [],
    answer: answer === null ? [] : [{ type: "agent", id: `${id}-a`, text: answer }],
    changes,
    startedAt: times.from,
    endedAt: times.to,
  };
}

function specimenAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function specimenChange(path: string, added: number, removed: number): FileChange {
  return { path: `${SPECIMEN_CWD}/${path}`, added, removed, edits: [] };
}

const SPECIMEN_THREADS = [
  { pane: "%5", task: "ph-01", threadTitle: "Build PH-01 job scheduler", threadState: "done", status: "idle" },
  { pane: "%6", task: "ph-03", threadTitle: "Build PH-03 service skeleton", threadState: "needs-you", status: "question" },
  { pane: "%7", task: "ph-04", threadTitle: "Wire the PROD deploy job", threadState: "working", status: "working" },
];

const SPECIMEN_SESSION = { answerPermission: () => {} } as unknown as AcpSession;

function SpecimenConversation({ turns, working, children }: { turns: Turn[]; working: boolean; children?: ReactNode }) {
  const detail = useMemo(() => ({ level: "results" as DetailLevel, openOutput: () => {} }), []);
  return (
    <DetailContext.Provider value={detail}>
      <div className="view" data-acp-ready="true">
        <div className="main">
          <PageLine />
          <div className="scroll-wrap"><div className="scroll"><div className="col">
            <ThreadBrief />
            {turns.map((turn, index) => (
              <TurnView key={turn.id} turn={turn} last={index === turns.length - 1} working={working && index === turns.length - 1} cwd={SPECIMEN_CWD} />
            ))}
            {children}
          </div></div></div>
        </div>
      </div>
    </DetailContext.Provider>
  );
}

/** Idle threads enough to fold, as a project has after a week. */
const SPECIMEN_IDLE: ReadonlyArray<readonly [title: string, line: string, agent: string]> = [
  ["Write the runbook", "Ready to read, two open notes", "claude"],
  ["Pick a colour for the map pins", "Three palettes compared", "claude"],
  ["Shorten the welcome letter", "Down to one page", "claude"],
  ["Sort photos by season", "All 1,200 sorted", "codex"],
  ["Add a night mode to the clock", "PR open, checks green", "codex"],
  ["Plan the garden beds", "Plan posted with a planting list", "kiro"],
  ["Speed up the recipe search", "From 900 ms to 120 ms", "kiro"],
  ["Translate the museum guide", "Danish and Finnish done", "kiro"],
  ["Repair the tide table", "Matches the harbour's own numbers", "kiro"],
  ["Name the new ferry line", "Five names to choose from", "kiro"],
  ["Draw the bus timetable", "Prints on one sheet", "kiro"],
  ["Count birds in the recordings", "41 species found", "kiro"],
  ["Tidy the choir's calendar", "Double bookings gone", "kiro"],
  ["Move the blog to a new host", "Moved, the old one still answers", "claude"],
  ["Test the kite simulator", "Two faults found and fixed", "copilot"],
  ["Label the seed boxes", "Labels printed", "copilot"],
  ["Write the quiz questions", "Forty questions in four rounds", "claude"],
  ["Measure the lamp's battery", "Lasts eleven hours", "codex"],
  ["Draft the hiking route", "Eighteen kilometres, two shelters", "claude"],
  ["Try the new weather feed", "Works, one station missing", "claude"],
];

function SpecimenFrame({ frame }: { frame: string }) {
  const params = new URLSearchParams(location.search);
  useState(() => {
    usePageSize.setState({ compact: params.get("compact") === "1", slim: params.get("compact") === "1" });
    const threads = SPECIMEN_THREADS.map(({ task, threadTitle, threadState, pane }) => ({ task, title: threadTitle, threadState, pane }));
    if (frame === "thread") {
      useCoordination.setState({ role: "worker", task: "ph-03", threadTitle: "Build PH-03 service skeleton", programName: "Product hub", coordinator: { pane: "%2", task: undefined, title: "Product hub", status: "idle" }, workers: [], threads }, true);
      useOwnThread.setState({
        thread: {
          task: "ph-03", program: "/p/product", title: "Build PH-03 service skeleton",
          brief: "Build the order service skeleton for PH-03.\n\nIt deploys to TEST and PROD with the pipeline in `deploy.yml`, and its README says how to run it.\n\nReport when the PROD job is approved.",
        },
      });
    } else if (frame === "threads") {
      useThreadsList.setState({ fromApp: true, list: { program: "/p/product", name: "Product hub", threads: [
        { task: "ph-03", title: "Build PH-03 service skeleton", mark: "waits", line: "Merge order-service #3 and approve the PROD job.", at: specimenAgo(25), pane: "%6", place: "here", agent: "claude", run: "run-3" },
        { task: "ph-04", title: "Wire the PROD deploy job", mark: "working", line: "Editing deploy.yml.", at: specimenAgo(3), pane: "%7", place: "Review", agent: "codex", run: "run-4" },
        ...SPECIMEN_IDLE.map(([title, line, agent], index): ThreadRow => ({ task: `idle-${index}`, title, line, mark: "idle", at: specimenAgo(90 + index * index * 14), agent, run: `run-i${index}` })),
        { task: "ph-01", title: "Build PH-01 job scheduler", mark: "resolved", line: "The scheduler runs with two queues.", at: specimenAgo(8), agent: "kiro", run: "run-1" },
        ...SPECIMEN_IDLE.map(([title, line, agent], index): ThreadRow => ({ task: `done-${index}`, title: `${title} again`, line, mark: "resolved", at: specimenAgo(600 + index * index * 700), agent, run: `run-d${index}` })),
      ] } });
    } else {
      useCoordination.setState({ role: "coordinator", programName: "Product hub", workers: SPECIMEN_THREADS, threads }, true);
    }
    return true;
  });
  if (frame === "threads") return <ThreadsPage program="/p/product" folder="" />;
  if (frame === "thread") {
    const turns = [
      specimenTurn("t1", null, "The skeleton builds and its tests pass. I opened [order-service #3](https://example.com/mr/3) and started the TEST deploy.", { from: SPECIMEN_AT - 300_000, to: SPECIMEN_AT - 120_000 }, [specimenChange("deploy.yml", 12, 2), specimenChange("src/main.ts", 48, 0)]),
      specimenTurn("t2", "Also add a health check.", "Writing the health check now, then the README", { from: Date.now() - 20_000 }),
    ];
    // The narrow frame shows its terminal's question.
    return (
      <SpecimenConversation turns={turns} working>
        {params.get("card") === "terminal"
          ? <TerminalQuestion agentName="Claude" lines={["Do you trust the files in this folder?", "❯ 1. Yes, proceed", "  2. No, exit"]} />
          : null}
      </SpecimenConversation>
    );
  }
  const permission: PermissionRequest = {
    id: "p1",
    toolCall: { toolCallId: "c1", title: "git push origin main", kind: "execute", rawInput: { command: "git push origin main" } },
    options: [
      { optionId: "once", name: "Yes", kind: "allow_once" },
      { optionId: "always", name: "Yes, and don't ask again", kind: "allow_always" },
      { optionId: "no", name: "No, and tell Claude what to do instead", kind: "reject_once" },
    ],
  };
  const turns = [
    specimenTurn("c1", '<agents-event kind="wake" thread="ph-01" from="agents" words="data">Worker ph-01 is done · read /p/product/messages/1.md</agents-event>',
      "I checked it against its brief: The scheduler runs with two queues, and the app runs as a function app. It is ready for you to close.",
      { from: SPECIMEN_AT - 28_000, to: SPECIMEN_AT }, [specimenChange("deploy.yml", 12, 2), specimenChange("product/MEMORY.md", 2, 1)]),
    specimenTurn("c2", "Can PH-03 deploy now?", "Not yet. Worker ph-03 waits for two things from you: merge order-service #3 and approve the PROD job in run 4242.", { from: SPECIMEN_AT + 114_000, to: SPECIMEN_AT + 120_000 }),
    specimenTurn("c3", "Push the fix.", null, { from: Date.now() - 12_000 }),
  ];
  return (
    <SpecimenConversation turns={turns} working>
      <AskCard request={permission} agentName="Claude" answer={(optionId) => answerAsk(SPECIMEN_SESSION, permission.id, optionId)} focused cwd={SPECIMEN_CWD} />
    </SpecimenConversation>
  );
}

function SpecimenPage() {
  useEffect(() => { document.title = "Specimen"; }, []);
  if (specimenFrame) return <SpecimenFrame frame={specimenFrame} />;
  const frames: Array<{ frame: string; width: number; height?: number; extra?: string; label: string }> = [
    { frame: "coordinator", width: 620, label: "Coordinator, working, asking a permission" },
    { frame: "coordinator", width: 360, label: "Coordinator, narrow" },
    { frame: "coordinator", width: 620, height: 300, label: "Coordinator, low" },
    { frame: "thread", width: 620, label: "Thread, working, with a proposed close" },
    { frame: "thread", width: 360, height: 300, extra: "&card=terminal", label: "Thread, narrow and low, its terminal asking" },
    { frame: "threads", width: 620, label: "Threads" },
  ];
  return (
    <div className="specimen">
      {(["light", "dark"] as const).map((theme) => (
        <section key={theme} className={`specimen-row ${theme}`}>
          {frames.map(({ frame, width, height, extra, label }) => (
            <figure key={`${frame}-${width}-${height ?? 0}`} style={{ width }}>
              <figcaption>{label} · {theme}</figcaption>
              <iframe title={`${label}, ${theme}`} width={width} height={height ?? 720}
                src={`/specimen?frame=${frame}&theme=${theme}&presentation=thread${height ? "&compact=1" : ""}${extra ?? ""}`} />
            </figure>
          ))}
        </section>
      ))}
    </div>
  );
}

/** A subagent's transcript: the ACP view's own drawing of its session, read-only, every step shown
 *  (a coordinator's quiet turns and wakes too), streaming while it runs. `at` (Show Agent)
 *  scrolls to the turn that time falls in. Back: ⌘[ or the top line. */
function TranscriptApp() {
  const params = useMemo(() => new URLSearchParams(location.search), []);
  const runID = params.get("run") ?? "";
  const at = params.get("at");
  const data = useRecordPage((state) => state.data);
  const transcript = useTranscript();
  // Updates are applied once each, in order: a push adds to the session drawn so far.
  const applied = useRef<{ count: number; state: SessionState }>({ count: 0, state: { ...emptySession(), replaying: true } });
  const session = useMemo(() => {
    let { count, state } = applied.current;
    if (transcript.updates.length < count) { count = 0; state = { ...emptySession(), replaying: true }; }
    for (const update of transcript.updates.slice(count)) state = applyUpdate(state, update as Parameters<typeof applyUpdate>[1]);
    applied.current = { count: transcript.updates.length, state };
    return state;
  }, [transcript.updates]);
  const turns = useMemo(() => withTurnTimes(buildTurns(session), transcript.times), [session, transcript.times]);
  const run = data?.runs.find((entry) => entry.id === runID);
  const live = Boolean(run && !run.endedAt && !transcript.ended);
  const detail = useMemo(() => ({ level: "steps" as DetailLevel, openOutput: () => {} }), []);
  const cwd = transcript.cwd ?? "";
  const agent = run ? agentLabel(run.agent) : "Agent";
  const when = run ? new Date(run.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  useEffect(() => { document.title = `${agent}${when ? ` ${when}` : ""}`; }, [agent, when]);
  // Show Agent: the turn the post was written in, once it is drawn.
  const scrolled = useRef(false);
  useEffect(() => {
    if (scrolled.current || !at || turns.length === 0) return;
    const time = Date.parse(at);
    let index = -1;
    turns.forEach((turn, position) => { if (turn.startedAt !== undefined && turn.startedAt <= time) index = position; });
    if (index < 0) return;
    scrolled.current = true;
    requestAnimationFrame(() => document.getElementById(`turn-${index}`)?.scrollIntoView({ block: "start" }));
  }, [at, turns]);
  return (
    <DetailContext.Provider value={detail}>
      <div className="view record-page transcript-page" data-acp-ready={transcript.arrived ? "true" : undefined}>
        <div className="main">
          <div className="crumb-bar record-top">
            <nav className="crumb" aria-label="Transcript">
              <a className="crumb-link" href="#" onClick={(event) => { event.preventDefault(); recordAct({ action: "record" }); }}>{data ? (data.task ? data.title ?? data.task : data.project) : ""}</a>
              <span className="crumb-sep" aria-hidden="true">›</span>
              <a className="crumb-link" href="#" onClick={(event) => { event.preventDefault(); recordAct({ action: "subagents" }); }}>Agents</a>
              <span className="crumb-sep" aria-hidden="true">›</span>
              {/* Its name opens the agent itself beside you, writable; this page is its record. */}
              <a className="crumb-link" href="#" title="The agent itself, as a tab beside you" onClick={(event) => { event.preventDefault(); if (run) recordAct({ action: "open-agent", run: run.id, gesture: agentGesture(event) }); }}>{agent}{when ? ` · ${when}` : ""}</a>
              {live && <span className="subagent-running">running</span>}
            </nav>
          </div>
          <div className="scroll-wrap"><div className="scroll"><div className="col">
            {transcript.arrived && transcript.missing && <p className="threads-empty">Its session has no log yet.</p>}
            {turns.map((turn, index) => (
              <TranscriptTurn key={turn.id} index={index} turn={turn} last={index === turns.length - 1} working={live} cwd={cwd} />
            ))}
          </div></div></div>
          <div className="transcript-foot">Read only{run?.session ? ` · ${run.session}` : ""}</div>
        </div>
      </div>
    </DetailContext.Provider>
  );
}

/** The turns of the session the app pushes to a record page (its running subagent's). */
function useSessionTurns(): { turns: Turn[]; cwd: string } {
  const transcript = useTranscript();
  const applied = useRef<{ count: number; state: SessionState }>({ count: 0, state: emptySession() });
  const session = useMemo(() => {
    let { count, state } = applied.current;
    if (transcript.updates.length < count) { count = 0; state = emptySession(); }
    for (const update of transcript.updates.slice(count)) state = applyUpdate(state, update as Parameters<typeof applyUpdate>[1]);
    applied.current = { count: transcript.updates.length, state };
    return state;
  }, [transcript.updates]);
  // With the times its session log keeps: a replayed turn has none of its own, so an ended one
  // would read as still under way (and its answer as the text being written).
  const turns = useMemo(() => withTurnTimes(buildTurns(session), (transcript.times ?? []) as TurnTimes), [session, transcript.times]);
  return { turns, cwd: transcript.cwd ?? "" };
}

/** The turn its subagent is on now, from its session as the app pushes it to a record page. */
function useLiveTurn(): { turn?: Turn; cwd: string } {
  const { turns, cwd } = useSessionTurns();
  return { turn: turns.at(-1), cwd };
}

/** An ended turn's steps under its last post (Worked ›): the session's turn that began then, as
 *  the open Working fold showed them. A turn the page has not got (its agent rested, or another
 *  session ran it) is one click from its transcript. */
function EndedPanel({ since, until, onAgent }: { since: string; until: string; onAgent: () => void }) {
  const { turns, cwd } = useSessionTurns();
  const detail = useMemo(() => ({ level: "steps" as DetailLevel, openOutput: () => {} }), []);
  const end = Date.parse(until);
  const turn = turns.find((candidate) => candidate.endedAt !== undefined && liveTurnIsSince(candidate, since) && candidate.startedAt! <= end + 5_000);
  if (!turn || !turn.steps.length) {
    return <div className="trail live-turn"><p className="threads-empty">{turn ? "It took no steps." : <>Its steps are in its transcript. <a href="#" onClick={(event) => { event.preventDefault(); onAgent(); }}>Show Agent</a></>}</p></div>;
  }
  return (
    <DetailContext.Provider value={detail}>
      <div className="trail live-turn">
        {groupSteps(turn.steps, groupable, true).map((step) => step.type === "group"
          ? <GroupLine key={step.id} group={step} cwd={cwd} />
          : <StepLine key={`${step.type}-${step.id}`} step={step} cwd={cwd} />)}
      </div>
    </DetailContext.Provider>
  );
}

function LivePanel({ from }: { from?: string }) {
  const { turn, cwd } = useLiveTurn();
  const detail = useMemo(() => ({ level: "steps" as DetailLevel, openOutput: () => {} }), []);
  // Its steps and what it writes, as the ACP view's open Working fold shows them; a block that
  // began at a post, only what came after it.
  if (!turn || turn.endedAt !== undefined) return <div className="trail live-turn"><p className="threads-empty">Nothing from its session yet.</p></div>;
  const steps = stepsSince(turn.steps, from);
  if (!steps.length && !turn.answer.length) return <div className="trail live-turn"><p className="threads-empty">Nothing since its post yet.</p></div>;
  return (
    <DetailContext.Provider value={detail}>
      <div className="trail live-turn">
        {groupSteps(steps, groupable, true).map((step) => step.type === "group"
          ? <GroupLine key={step.id} group={step} cwd={cwd} />
          : <StepLine key={`${step.type}-${step.id}`} step={step} cwd={cwd} live />)}
        <LiveText items={turn.answer} />
      </div>
    </DetailContext.Provider>
  );
}

/** What the agent last wrote in the turn under way, under its Working line, outside the fold
 *  (latestSaid): only the latest text, each fading in over the one before (Peter, 2026-12-19). It
 *  is drawn as the work's own line, never as a post: a post is what the agent says to the user. */
function LiveSaid({ since, from }: { since?: string; from?: string }) {
  const { turn } = useLiveTurn();
  // Only the turn this row stands for: until the session has it, its newest turn is the one before,
  // whose answer is on the page already (Peter, 2026-12-04: the last answer streamed in again as he
  // wrote).
  const live = turn && liveTurnIsSince(turn, since) && turn.endedAt === undefined ? turn : undefined;
  const said = useMemo(() => (live ? latestSaid(live, from) : undefined), [live, from]);
  // As it writes, a page the user reads at its end stays at its end (pageFollow, never while
  // they scroll away from it). Only as its text changes: run as a sent message was drawn too, it
  // moved everything up past a field still tall with it, and the page then sank (2026-12-24).
  useLayoutEffect(() => { if (said) followEnd(); }, [said]);
  // One box per Working block: it goes, fading (said-leaving.ts), when its post comes or the turn ends.
  return said ? <LatestSaid key={`${since ?? ""}|${from ?? ""}`} said={said} box={`${since ?? ""}|${from ?? ""}`} render={saidMarkdown} /> : null;
}

function saidMarkdown(text: string, writing: boolean) {
  return <Suspense fallback={<p className="plain">{text}</p>}><Markdown text={text} streaming={writing} fade={writing} /></Suspense>;
}

/** A record page with its subagent's live turn handed in (record-view.tsx's LiveContext), and
 *  the ACP view's chips: file and ticket links with their peeks and titles, through the page host
 *  the app's record stream starts for the project's folder (record-host/loopback.ts). */
function RecordWithLive() {
  const parts = useMemo<LiveParts>(() => ({ Panel: LivePanel, Said: LiveSaid, Ended: EndedPanel }), []);
  const host = useRecordPage((state) => state.data?.host);
  const chipHost = useMemo<ChipHost | null>(() => {
    if (!host) return null;
    const pageJson = async <T,>(path: string, body?: unknown): Promise<T> => {
      const response = await fetch(`${host.url}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${host.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) throw new Error(`the page host answered ${response.status}`);
      return await response.json() as T;
    };
    return {
      cwd: host.cwd,
      inApp: !isHub,
      hostJson: pageJson,
      rawURL: (path) => `${host.url}${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(host.pictures ?? host.token)}`,
      open: (target, options) => {
        // A web page or ticket opens by the app's link rule, as a link in a terminal does.
        if (!PHONE && (target.kind === "url" || target.kind === "ticket")) {
          if (!postToApp(APP_HANDLERS.link, { href: target.url, gesture: linkGesture(options) })) openHostedLink(target.url);
          return;
        }
        if (target.kind === "bead" || target.kind === "commit") return;
        openChip(target, options, () => {});
      },
    };
  }, [host?.url, host?.token, host?.cwd, host?.pictures]);
  const page = <LiveContext.Provider value={parts}><RecordApp /></LiveContext.Provider>;
  return chipHost ? <ChipHostContext.Provider value={chipHost}><PeekLayer>{page}</PeekLayer></ChipHostContext.Provider> : page;
}

function TranscriptTurn({ index, turn, last, working, cwd }: { index: number; turn: Turn; last: boolean; working: boolean; cwd: string }) {
  return (
    <>
      <div id={`turn-${index}`} className="turn-anchor" />
      <TurnView turn={turn} last={last} working={working && last} cwd={cwd} />
    </>
  );
}

/** A page of a hub's, by its place (hub-place.ts). */
function hubPage({ base, page }: Place) {
  if (page === "projects") return <PageBoundary><HubProjectsPage /></PageBoundary>;
  if (page === "threads") return <ThreadsPage program={decodeURIComponent(base.slice("/p/".length))} folder="" />;
  return <PageBoundary>{page === "subagents" ? <SubagentsApp /> : <RecordWithLive />}</PageBoundary>;
}

function App() {
  const refusal = useHubRefusal();
  const [info, setInfo] = useState<HostInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A thread's page follows what its host says of the thread: its title and brief.
  useEffect(() => {
    if (!token || !PAGE_OPTIONS.threadPresentation) return;
    return followOwnThread(() => hostJson<{ thread: OwnThread | null }>("/api/thread"));
  }, []);
  useEffect(() => {
    // A record's pages ask their record host, never a pane's (record-host-client.ts).
    if (!token || isHub || recordPage || subagentsPage || transcriptPage || threadsPageProgram) return;
    fetch("/api/info", { headers: { Authorization: `Bearer ${token}` } })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`the host answered ${response.status}`))))
      .then((value: HostInfo) => { mark("info"); setInfo(value); })
      .catch((reason: Error) => setError(reason.message));
  }, []);
  // The specimen draws from data of its own: it needs no host.
  if (specimenFrame !== null) return <SpecimenPage />;
  if (refusal) return refusal;
  if (isHub) return <HubPages draw={hubPage} />;
  // A page from a record (threads rework, step 3): the app feeds it; no host, no agent.
  if (recordPage) return <PageBoundary><RecordWithLive /></PageBoundary>;
  if (subagentsPage) return <PageBoundary><SubagentsApp /></PageBoundary>;
  if (transcriptPage) return <PageBoundary><TranscriptApp /></PageBoundary>;
  // A project's Threads, served by the app itself and fed its rows (threads rework, step 3).
  if (threadsPageProgram) return <ThreadsPage program={threadsPageProgram} folder="" />;
  if (activityPage) return <ActivityPage />;
  if (!token) return <Notice>The page needs the pane's token. Open it from Agents Next.</Notice>;
  if (reviewId) return <ReviewPage id={reviewId} />;
  if (beadId) return <BeadPage id={beadId} />;
  if (outputId) return <OutputPage id={outputId} />;
  if (threadsOf) return <ThreadsPage program={threadsOf.program} folder={threadsOf.folder} />;
  if (error) return <Notice>The pane's ACP host does not answer: {error}</Notice>;
  if (!info) return <Opening />;
  return <SessionGate info={info} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
