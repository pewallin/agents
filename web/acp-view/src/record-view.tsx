// The page of a thread or of the coordinator, drawn from its record (record-page.ts): opens at once
// with what is stored, needs no agent, and never holds one. What the user does goes to the app
// (APP_HANDLERS.record), which runs the agents CLI for it (`agents send --from user`, `agents
// resolve`). Its look is the ACP view's: the same top line, bubbles, prose and field.
import { HeldReactions, Reactions } from "./reactions";
import { QuestionCard } from "./question-card";
import { Component, createContext, Fragment, lazy, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ComponentType, type ErrorInfo, type ReactNode, type RefObject } from "react";
import { create } from "zustand";
import { APP_HANDLERS, appHandler } from "./bridge";
import { coveredTop, hostedAct, isHosted } from "./record-host-client";
import { hubBase, hubName, isHub } from "./hub-client";
import { HubBar } from "./hub-bar";
import { HubOpening, HubSymbol, SetUpPasskey } from "./hub-pages";
import { FINGER, PHONE, feel, pageBar, usePageBar } from "./phone";
import { fieldTurns } from "./field-form";
import { ToEnd } from "./to-end";
import { KEEPS, keep, keptFor, readKept, useDraft } from "./kept";
import { approveWithPasskey, passkeyFailure } from "./passkey";
import { onLeaving, readingAt, recordKey, shownRecord, useHubPlace } from "./hub-place";
import { foldAway } from "./fold-away";
import { AgentMark, agentMarkID, agentMarkName, latestTurnAgent, severalAgents } from "./agent-marks";
import { ApprovalsIcon, chipNames, ChipHostContext, namesSince, PlanMark, prefetchNames, ShimmerText, StateMark, unknownNames } from "./chips";
import type { Attachment } from "./attachments";
import { PostFiles } from "./post-files-view";
import { ComposerBox, useComposer } from "./composer";
import { glide, sendsFrom, placesLost, placesMoved, placeTop } from "./glide";
import { followSent, followsAfterScroll, glidesToEnd, isPastEnd, keepAtEnd, pageFollow } from "./page-follow";
import { watchSaidLeaving } from "./said-leaving";
import { planSummary, storedPlanOpen, storePlanOpen } from "./plan";
import { threadMark, useCoordination } from "./coordination";
import { AboutThread, ThreadLine, threadHref } from "./coordination-view";
import { Usage } from "./usage-ring";
import { AskCard } from "./ask-card";
import { AllowedList, ApprovalsMenu, usePlacedWhole, type AlwaysAllowed } from "./approvals-menu";
import { answerAppAsk, useAppAsks } from "./app-asks";
import type { PermissionRequest } from "./session-state";
import type { PermissionOption } from "@agentclientprotocol/sdk";
import type { SessionUsage } from "./usage";
import { KeysHint, keysTitle, MarkIcon } from "./you-mark";
import { YouBubble, YouFoldContext } from "./you-bubble";
import { YouText } from "./you-text";
import { endRoom, filledHeight, sentRoom } from "./end-room";
import { byHand, fingerDown, useHandledAt } from "./scroll-hand";
import { clockOf, withLines, lineText, newLineAt, furthest, type Seen, entryText, minutes, whenOf, seenItems, sentLine, workedForPosts, workedMs, type Worked, agentKey, agentLabel, agentOptions, agentTitle, agentValue, choiceName, failureText, noticeText, pageItems, freshItems, drawnItems, reportWord, subagentLine, settledSends, sendID, withPendingSends, usePendingSends, usePendingActs, withPendingActs, reopenedBySends, settledActs, shownAtOnce, withPress, pressesDue, runAt, settingChoices, subagentsLabel, subagentSessions, switchLine, awayLine, contextWarning, contextActionLine, pageUsage, restCompactRows, NOTE_MODES, screenerOptions, type NoteSettings, type RestCompact, useRecordNotice, useRecordPage, working, type AgentSetting, type PageItem, type RecordPageData, type RecordSettings, type YouMark } from "./record-page";

// Markdown and code highlighting load beside the page's record, and the page shows once both are
// there, as the ACP view does: its posts never show as raw text first and then change shape
// (Peter, 2026-12-06: opening a thread jumped).
let markdownModule: typeof import("./markdown") | null = null;
const markdownReady = import("./markdown").then(async (module) => { await module.ready; markdownModule = module; return module; });
const LazyMarkdown = lazy(() => markdownReady);
/** Markdown at once when it has loaded (no Suspense fallback for a frame), lazily before. */
function Markdown(props: ComponentProps<typeof LazyMarkdown>) {
  const Loaded = markdownModule?.default;
  return Loaded ? <Loaded {...props} /> : <LazyMarkdown {...props} />;
}
/** How long a page waits for its chips' names before it shows without them. On a phone the answer
 *  crosses its network, and what the app shows meanwhile is the page as it was last. */
const NAMES_WAIT_MS = PHONE ? 4000 : 600;
/** How long what comes to an open page waits for its names. */
const NEW_NAMES_WAIT_MS = 1500;
/** The pages shown before, by name, in a document that goes between them. */
const shownWhole = new Set<string>();
/** Whether the page can show: markdown has loaded and the names in its newest entries have been
 *  looked up (or a moment has passed), so it shows once, whole, and nothing changes shape after. */
function usePagePrepared(data: RecordPageData | null): boolean {
  const host = useContext(ChipHostContext);
  const name = data && `${host?.cwd ?? ""}|${data.project}|${data.task ?? ""}`;
  // One of a hub's gone back to has its names from before: it shows in the same frame.
  const [prepared, setPrepared] = useState(() => markdownModule !== null && (!host || (name !== null && shownWhole.has(name))));
  useEffect(() => { if (prepared && name) shownWhole.add(name); }, [prepared, name]);
  const started = useRef(false);
  useEffect(() => {
    if (prepared || started.current || !data) return;
    started.current = true;
    const texts = [data.brief ?? "", data.report?.line ?? "", ...data.entries.map(entryText)];
    const names = host ? prefetchNames(texts.flatMap(chipNames), host) : Promise.resolve();
    void Promise.all([
      markdownReady.catch(() => undefined),
      Promise.race([names, new Promise<void>((resolve) => setTimeout(resolve, NAMES_WAIT_MS))]),
    ]).then(() => setPrepared(true));
  }, [prepared, data, host]);
  return prepared;
}

/** The record as it can be drawn whole: what came with names nobody has looked up yet waits for
 *  them, so a post's links are there as it lands and its lines do not break anew a moment later. */
function useNamed(recorded: RecordPageData | null): RecordPageData | null {
  const host = useContext(ChipHostContext);
  const shown = useRef(recorded);
  const gaveUp = useRef(new Set<string>());
  const [, drawAgain] = useState(0);
  const missing = useMemo(() => {
    const before = shown.current;
    if (!recorded || !before || !host || before.program !== recorded.program || before.task !== recorded.task) return [];
    return unknownNames(namesSince(before.entries, recorded.entries, entryText), host);
  }, [recorded, host]);
  const waits = host !== null && unknownNames(missing, host).some((name) => !gaveUp.current.has(name));
  useEffect(() => {
    if (!waits || !host) return;
    let live = true;
    const go = () => { if (!live) return; for (const name of missing) gaveUp.current.add(name); drawAgain((count) => count + 1); };
    const timer = setTimeout(go, NEW_NAMES_WAIT_MS);
    void prefetchNames(missing, host).then(go);
    return () => { live = false; clearTimeout(timer); };
  }, [waits, missing, host]);
  if (!waits) shown.current = recorded;
  return shown.current;
}

/** Why a yes by passkey was not given, by its card. */
const useNotAllowed = create<Record<string, string>>(() => ({}));

/** A yes this device signs with its passkey. */
function allowHere(task: string | undefined, item: Extract<PageItem, { kind: "card" }>, option: string): void {
  approveWithPasskey(hubBase() ?? "", task ?? "coordinator", item, option).catch((error: unknown) => useNotAllowed.setState({ [item.card]: `Not allowed: ${passkeyFailure(error)}` }));
}

/** Who asks; in the same place, so that nothing moves under the finger, why the yes was not given. */
function AskedBy({ card, thread }: { card: string; thread: boolean }) {
  const why = useNotAllowed((state) => state[card]);
  return why ? <span role="alert">{why}</span> : <span>{thread ? "The thread asks you" : "The coordinator asks you"}</span>;
}

/** Asks the app to act for the user; a page with no app around it asks its record host. */
export function act(body: Record<string, unknown>): void {
  // A card's answer, Resolve or a setting shows at once, before the agents CLI has done it.
  if (body.cid === undefined && shownAtOnce(body)) {
    const id = sendID();
    const press = { id, at: new Date().toISOString(), body };
    usePendingActs.setState((state) => ({ acts: withPress(state.acts, press) }));
    body = { ...body, cid: id };
  }
  const app = appHandler(APP_HANDLERS.record);
  if (app) app.postMessage(body);
  else if (isHosted()) hostedAct(body);
}

/** How a click opens a thread's agent, by the app's link rule: ⌥ or the middle button as a tab
 *  of the pane the page is in, else beside it. */
export function agentGesture(event: { altKey: boolean; button: number }): "open" | "tab" {
  return event.altKey || event.button === 1 ? "tab" : "open";
}

/** The clicks that open a thread's agent: a click, ⌥-click and the middle button. */
function agentClicks(body: Record<string, unknown>) {
  return {
    onClick: (event: { altKey: boolean; button: number }) => act({ ...body, gesture: agentGesture(event) }),
    onAuxClick: (event: { altKey: boolean; button: number }) => { if (event.button === 1) act({ ...body, gesture: "tab" }); },
  };
}


function clock(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** The mark of the agent that ran the latest turn (Peter, 2026-12-17), else two overlapping
 *  rounded squares, then the count: the record's subagents (D7). */
function SubagentsIcon({ data }: { data: RecordPageData }) {
  const { count, title, opens } = subagentsLabel(data.runs);
  const latest = latestTurnAgent(data.entries, data.runs);
  const named = latest ? `${agentMarkName(latest.agent)} ran the latest turn · ${title}` : title;
  return (<>
    <button type="button" className="page-icon subagents" title={named} aria-label={named}
      // The one running, or the only one there was, opens at once: the list has nothing to choose
      // (Peter, 2026-12-03); the agent itself, beside the page (2026-12-05), as a row in Agents does.
      onClick={(event) => act(opens ? { action: "open-agent", task: data.task, run: opens, gesture: agentGesture(event) } : { action: "subagents", task: data.task })}>
      {latest && agentMarkID(latest.agent) ? <AgentMark agent={latest.agent} size={14} /> : (
        <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
          <rect x="1.5" y="3.5" width="7.5" height="7.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <rect x="5" y="1" width="7.5" height="7.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      )}
      {count ? <span className="page-icon-count">{count}</span> : null}
    </button>
    {/* The count's room is fixed, so the icons never move; with no count it stays outside the
        button, so the hover is round the mark alone (Peter, 2026-12-18). */}
    {count ? null : <span className="page-icon-room" aria-hidden="true" />}
  </>);
}

/** A circle with a check: resolves the thread, or reopens a resolved one. */
function ResolveIcon({ data }: { data: RecordPageData }) {
  const resolved = data.state === "resolved";
  const title = resolved ? "Resolved · click to reopen" : "Resolve";
  return (
    <button type="button" className={`page-icon resolve${resolved ? " on" : ""}`} title={title} aria-label={title}
      onClick={() => act({ action: resolved ? "reopen" : "resolve", task: data.task })}>
      <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
        <circle cx="7" cy="7" r="5.6" fill={resolved ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.2" />
        <path d="M4.6 7.2l1.7 1.7 3.2-3.4" fill="none" stroke={resolved ? "var(--bg)" : "currentColor"} strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

/** The bar over a hub's page of the record, with what the top line's icons do behind "…". */
function RecordBar({ data }: { data: RecordPageData }) {
  const { task, state } = data;
  const { threads, waiting } = pageBar(data);
  const resolved = state === "resolved";
  return (
    <HubBar project={data.project} symbol={<HubSymbol />} thread={data.title} runner={task && data.runner?.name}
      state={state} threads={{ open: threads, waiting }} since={data.stale && clock(data.stale.since)}
      acts={[
        { label: "Agents", count: data.runs.length, run: () => act({ action: "subagents", task }) },
        ...(task ? [{ label: resolved ? "Reopen" : "Resolve", run: () => act({ action: resolved ? "reopen" : "resolve", task }) }] : []),
      ]} />
  );
}

function TopLine({ data, threads }: { data: RecordPageData; threads?: number }) {
  return (
    <div className="crumb-bar record-top">
      <nav className={`crumb${data.task ? " deep" : ""}`} aria-label={data.task ? "Thread" : "Coordinator"}>
        {data.task ? (
          <>
            <a className="crumb-link crumb-up" href="agents-coordinator:" title="Click: go to the coordinator · ⌥-click: as a tab">{data.project}</a>
            <span className="crumb-sep crumb-up" aria-hidden="true">›</span>
            <a className="crumb-link" href="agents-thread:" title="Click: open Threads · ⌥-click: as a tab">Threads</a>
            <span className="crumb-sep" aria-hidden="true">›</span>
            <span className="crumb-here" title={data.task}>{data.title ?? data.task}</span>
            {/* Where the thread stands, as its row in Threads shows it: working, waits on you, failed. */}
            {["working", "needs-you", "failed"].includes(data.state) && (
              <span className="crumb-mark"><StateMark state={threadMark(data.state === "failed" ? "dead" : data.state)} /></span>
            )}
          </>
        ) : (
          <>
            <span className="crumb-here">{data.project}</span>
            <span className="crumb-sep" aria-hidden="true">·</span>
            <a className="crumb-link" href="agents-thread:" title="Click: open Threads · ⌥-click: as a tab">Threads{threads ? ` ${threads}` : ""}</a>
            <span className="crumb-sep" aria-hidden="true">·</span>
            <a className="crumb-link" href="agents-notes:" title="Click: open the notes beside · ⌥-click: as a tab">Notes</a>
            {/* Last on the line, so it moves nothing as it comes and goes: the coordinator works
                (a wake's turn shows no row of its own until it posts). */}
            {["working", "needs-you", "failed"].includes(data.state) && (
              <span className="crumb-mark"><StateMark state={threadMark(data.state === "failed" ? "dead" : data.state)} /></span>
            )}
          </>
        )}
        {data.runner && !data.stale && <span className="crumb-runner">on {data.runner.name}</span>}
        {data.stale && <span className="crumb-stale">{data.stale.host} does not answer · {clock(data.stale.since)}</span>}
      </nav>
      <span className="page-icons">
        <SubagentsIcon data={data} />
        {data.task && <ResolveIcon data={data} />}
      </span>
    </div>
  );
}

/** The top of a thread's page: its brief and its worker's last report to the coordinator, each
 *  one quiet row closed until opened (Peter, 2026-12-04: the report read as a stray block above
 *  the posts that say the same for him; its state is the mark beside the title). Both are agent
 *  to agent, there to debug. */
function ThreadHead({ data }: { data: RecordPageData }) {
  const [open, setOpen] = useState<"brief" | "report" | null>(null);
  const report = data.report;
  const toggle = (which: "brief" | "report") => setOpen(open === which ? null : which);
  return (
    <div className={`record-head${open ? " open" : ""}`}>
      <div className="record-head-rows">
        {data.brief && <button type="button" className="crumb-link" aria-expanded={open === "brief"} onClick={() => toggle("brief")}>{open === "brief" ? "Brief ‹" : "Brief ›"}</button>}
        {report && <button type="button" className="crumb-link" aria-expanded={open === "report"} onClick={() => toggle("report")}>{open === "report" ? "Report ‹" : "Report ›"}</button>}
      </div>
      {open === "brief" && data.brief && (
        <div className="record-brief say">
          <Suspense fallback={<p className="plain">{data.brief}</p>}><Markdown text={data.brief} streaming={false} /></Suspense>
        </div>
      )}
      {open === "report" && report && (
        <div className={`record-status ${report.state}`}>
          <span className="record-status-word">{reportWord(report.state)}</span>
          <span className="record-status-line">{report.line}</span>
          {report.at && <span className="record-status-at">{since(report.at)}</span>}
        </div>
      )}
    </div>
  );
}

/** A resolved thread's foot, over its field (Peter, 2026-12-04, as Claude's projects show it):
 *  that it is resolved, that writing opens it again, and Reopen. The field stays under it: a
 *  message reopens the thread by itself. */
function ResolvedBar({ task }: { task: string }) {
  return (
    <div className="resolved-bar" role="status">
      <svg className="resolved-mark" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
        <path d="M5.3 8.2l1.9 1.9 3.6-3.8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <div className="resolved-text">
        <div>This thread is resolved.</div>
        <div className="resolved-sub">Send a message to reopen it.</div>
      </div>
      <button type="button" className="pbtn" onClick={() => act({ action: "reopen", task })}>Reopen</button>
    </div>
  );
}

/** Whether a row stands open, and what opens or folds it. What was pressed keeps its place: a page
 *  that follows its end follows on only if it still shows it, or it would scroll the line away. */
function useRowOpen(): [boolean, () => void] {
  const [open, setOpen] = useState(false);
  const pressed = useRef(false);
  useLayoutEffect(() => {
    const scroll = pressed.current ? pageScroll() : null;
    if (scroll) pageFollow.atEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 2;
    pressed.current = false;
  }, [open]);
  return [open, () => { pressed.current = true; setOpen(!open); }];
}

/** Another agent's message to this one (its coordinator's): one quiet line, folded, that opens to
 *  the whole message under it (Peter, 2026-12-08: a cut-off preview of agent-to-agent text is
 *  noise; it is there for the curious, like the brief). What is above never moves. */
function Relay({ item }: { item: Extract<PageItem, { kind: "relay" }> }) {
  const [open, toggle] = useRowOpen();
  const note = item.text.trim();
  if (!note) return null;
  const from = item.who === "Coordinator" ? "coordinator" : item.who;
  return (
    <div className={`record-relay${open ? " open" : ""}`}>
      <button type="button" className="relay-line" aria-expanded={open} title={whenOf(item.at)} onClick={toggle}>
        <svg className="relay-mark" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 3.5h8v5H5.5L3 10.5V8.5H2z" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" /></svg>
        {item.as === "question" ? "Question" : item.as === "answer" ? "Answer" : "Message"} from {from} {open ? "‹" : "›"}
      </button>
      {open && (
        <div className="relay-note">
          <Suspense fallback={<p className="plain">{note}</p>}><Markdown text={note} streaming={false} /></Suspense>
        </div>
      )}
    </div>
  );
}

/** What this page's agent asked, told or answered another thread or project (Peter, 2026-12-23: he
 *  sees what was sent): one quiet line on the agent's side, folded, that opens to the whole of it.
 *  A question's line says in place that its answer came, and holds it. */
function Sent({ item }: { item: Extract<PageItem, { kind: "sent" }> }) {
  const [open, toggle] = useRowOpen();
  return (
    <div className={`record-relay sent${open ? " open" : ""}${item.failed ? " failed" : ""}`}>
      <div className="relay-row">
        <button type="button" className="relay-line" aria-expanded={open} onClick={toggle}>
          <svg className="relay-mark" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 3.5h8v5H5.5L3 10.5V8.5H2z" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" /></svg>
          {sentLine(item)} {open ? "‹" : "›"}
        </button>
        <span className="relay-time">{clockOf(item.at)}</span>
      </div>
      {open && (
        <div className="relay-whole say">
          {item.withWords && <p className="relay-label">Your own message went with it, word for word</p>}
          {item.text && <Suspense fallback={<p className="plain">{item.text}</p>}><Markdown text={item.text} streaming={false} /></Suspense>}
          {item.answers?.map((answer) => (
            <Fragment key={answer.at}>
              <p className="relay-label">{item.to} answered at {whenOf(answer.at)}</p>
              <Suspense fallback={<p className="plain">{answer.text}</p>}><Markdown text={answer.text} streaming={false} /></Suspense>
            </Fragment>
          ))}
          {item.task && <p><a className="crumb-link" href={threadHref(item.task)}>Open the thread</a></p>}
        </div>
      )}
    </div>
  );
}

/** The user's own messages from the project chat, passed on by the coordinator: their bubbles, marked
 *  as forwarded, like a forwarded message in Claude; a click opens the whole message the agent got
 *  (what the coordinator added too), for full traceability (Peter, 2026-12-06). */
function Forwarded({ item }: { item: Extract<PageItem, { kind: "forwarded" }> }) {
  const [open, toggle] = useRowOpen();
  const press = (event: React.MouseEvent | React.KeyboardEvent) => {
    if ((event.target as HTMLElement).closest(".snap, a, .chip") || window.getSelection()?.toString()) return;
    toggle();
  };
  return (
    <div className={`record-forwarded${open ? " open" : ""}`}>
      {item.messages.map((message) => (
        <YouBubble key={message.id} className="forwarded" text={message.text} attachments={message.attachments}
          data-entry={item.id} title={`${whenOf(message.at)} · click for what the agent got`} role="button" tabIndex={0} aria-expanded={open}
          onClick={press} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); press(event); } }}
          head={(
            <span className="from">
              <svg className="fwd" viewBox="0 0 12 12" aria-hidden="true"><path d="M7 2.5l3 3-3 3M10 5.5H5.5A3.5 3.5 0 0 0 2 9v.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg>
              Forwarded from {item.place ?? "the project chat"}
            </span>
          )}>
          <YouText text={message.text} />
        </YouBubble>
      ))}
      {open && (
        <div className="record-brief say forwarded-whole">
          <div className="forwarded-label">What the agent got</div>
          <Suspense fallback={<p className="plain">{item.whole}</p>}><Markdown text={item.whole} streaming={false} /></Suspense>
        </div>
      )}
    </div>
  );
}

/** What a record page shows of the turn under way (variant B, Peter 2026-12-03): the step its
 *  subagent is on, in a word or two, and its steps live when the user unfolds them. The page is
 *  the authored layer; this is only a sign of life, and the session itself one click away. The
 *  ACP view's own parts draw it (main.tsx hands them in). */
export interface LiveParts {
  Panel: ComponentType<{ from?: string }>;
  Said?: ComponentType<{ since?: string; from?: string }>;
  /** An ended turn's steps, from the session the page has; `onAgent` opens its transcript when
   *  the page has not got that turn. */
  Ended?: ComponentType<{ since: string; until: string; onAgent: () => void }>;
}
export const LiveContext = createContext<LiveParts | null>(null);

function WorkLine({ item, now }: { item: Extract<PageItem, { kind: "work" }>; now: number }) {
  const live = useContext(LiveContext);
  const [open, setOpen] = useState(false);
  // Working becoming Worked (or back) fades its words over (120 ms), never a snap; a row drawn as
  // it is when the page opens does not fade. Only a row whose state changed since it was drawn
  // fades: the class stays off every other row, whose shimmer it would replace.
  const drawn = useRef(item.working ? (item.waiting ? "waiting" : "working") : "worked");
  const flip = (item.working ? (item.waiting ? "waiting" : "working") : "worked") !== drawn.current ? " flip" : "";
  // The step its host last said, of this turn only: one said before the turn began is the last
  // turn's.
  const said = useRecordPage((state) => state.data?.now);
  // A row whose turn has not started (its message waits) has no step; one that has, only steps
  // said since its turn began (its row may count from earlier, from when its message was taken up).
  const turnAt = item.from ? Date.parse(item.from) : item.turnAt ? Date.parse(item.turnAt) : undefined;
  const step = item.working && !item.waiting && item.run && turnAt !== undefined && said && (!said.at || Date.parse(said.at) >= turnAt - (item.from ? 0 : 2000)) && (!said.run || said.run === item.run) ? said.step : undefined;
  const text = item.waiting
    ? `Waiting for you ${minutes(now - Date.parse(item.waiting))}`
    : item.working
    ? `Working ${minutes(workedMs(item, now))}`
    : item.endedAt ? `Worked ${minutes(workedMs(item, Date.parse(item.endedAt)))}` : "Worked";
  // While it waits on the user it does not shimmer: nothing works.
  const shimmers = item.working && !item.waiting;
  const words = shimmers ? <ShimmerText key="w" text={text} className={flip.trim()} /> : <span key="d" className={`txt${flip}`}>{text}</span>;
  if (!item.working || !live) {
    return <div className={`work-line${shimmers ? " shim live" : ""}`}>{words}{step && <span className="work-step"> · {step}</span>}</div>;
  }
  // The line itself folds the steps out, as the ACP view's Working does (Peter, 2026-12-04). It
  // opens downwards: the page starts at the top, so what is above it stays where it is.
  // What the agent writes to the user meanwhile shows under the line, never only in the fold.
  return (
    <>
      <details className="quiet record-work" open={open} onToggle={(event) => {
        const opened = (event.target as HTMLDetailsElement).open;
        if (opened !== open) setOpen(opened);
      }}>
        <summary><span className="shim">{words}</span>{step && <span className="work-step"> · {step}</span>} <Chev /></summary>
        {open && <live.Panel from={item.from} />}
      </details>
      {live.Said && <live.Said since={item.turnAt ?? item.startedAt} from={item.from} />}
    </>
  );
}

function Chev() {
  return <svg className="chev" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>;
}

/** "Show Agent"; where more than one kind of agent worked on the record, the mark and name of the
 *  one it opens, "Show Codex" (Peter, 2026-12-17: say which agent it was). */
function ShowAgentLabel({ data, run }: { data: RecordPageData; run?: string }) {
  const agent = run ? data.runs.find((line) => line.id === run)?.agent : undefined;
  if (!agent || !severalAgents(data.runs)) return <>Show Agent</>;
  return <span className="show-agent"><AgentMark agent={agent} size={12} />Show {agentMarkName(agent)}</span>;
}

/** A post's footer: its time, "edited"; right-click › Show Agent opens the transcript there. */
/** A post's date and time in full, and how long its turn worked, for its time's tooltip (Peter,
 *  2026-12-05: "Worked" as a row of its own was detail; it belongs under the quiet time). */
function footTitle(at: string, worked?: string, edited?: string): string {
  const date = new Date(at);
  const when = Number.isNaN(date.getTime()) ? "" : date.toLocaleString([], { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  return [when, worked, edited ? `edited ${whenOf(edited)}` : undefined].filter(Boolean).join(" · ");
}

const reactTo = (item: Extract<PageItem, { kind: "post" }>, data: RecordPageData) => (emoji?: string) => act({ action: "react", task: data.task, post: item.id, ...(emoji ? { emoji } : {}) });

function PostFoot({ item, data, worked }: { item: Extract<PageItem, { kind: "post" }>; data: RecordPageData; worked?: Worked }) {
  const [menu, setMenu] = useState(false);
  const [open, setOpen] = useState(false);
  const live = useContext(LiveContext);
  const run = runAt(data.runs, item.at);
  const showAgent = () => { if (run) act({ action: "transcript", task: data.task, run, at: item.at }); };
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(false);
    window.addEventListener("click", close);
    window.addEventListener("blur", close);
    return () => { window.removeEventListener("click", close); window.removeEventListener("blur", close); };
  }, [menu]);
  // The turn's last post says how long it worked, beside its time and as quiet: a click folds its
  // steps out under it (or opens its transcript where the page has not got them).
  const folds = worked?.last && (live?.Ended || run);
  return (
    <>
      <div className={`post-foot post-time${open ? " open" : ""}${item.reaction && !FINGER ? " reacted" : ""}`} title={footTitle(item.at, worked?.text, item.edited)} onContextMenu={(event) => { if (!run) return; event.preventDefault(); setMenu(true); }}>
        {clockOf(item.at)}{item.edited ? " · edited" : ""}
        {folds && <>{" · "}<button type="button" className="worked-fold" aria-expanded={live?.Ended ? open : undefined} onClick={() => (live?.Ended ? setOpen((value) => !value) : showAgent())}>{worked.text}<Chev /></button></>}
        {/* One on another computer takes none yet (docs/runner.md). */}
        {!data.runner && !FINGER && <Reactions emoji={item.reaction} react={reactTo(item, data)} />}
        {menu && run && (
          <div className="post-menu" role="menu">
            <button type="button" role="menuitem" onClick={() => { setMenu(false); showAgent(); }}><ShowAgentLabel data={data} run={run} /></button>
          </div>
        )}
      </div>
      {open && worked && live?.Ended && <div className="worked-steps"><live.Ended since={worked.turnAt} until={worked.endedAt} onAgent={showAgent} /></div>}
    </>
  );
}

/** The field's figures, and a click on them offers Compact or Start fresh (Peter, 2026-12-05:
 *  "färglägga siffrorna och vid klick erbjuda compact eller fresh", no row of its own), and
 *  whether it compacts when resting (Peter, 2026-12-09: a choice in this menu, not a toggle on the
 *  field). Past the large-context rule the figures are coloured; while an action runs they say so.
 *  Where its agent cannot compact, the choice is dimmed with the reason under it. */
function ContextUsage({ usage, large, acting, act: run, rest, thread, setRest }: {
  usage: SessionUsage; large: boolean; acting?: string; act: (kind: "compact" | "fresh") => void;
  rest?: RestCompact; thread: boolean; setRest: (key: "self" | "workers" | "follow", on: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("click", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("click", close); window.removeEventListener("blur", close); window.removeEventListener("keydown", key); };
  }, [open]);
  const choose = (kind: "compact" | "fresh") => { setOpen(false); run(kind); };
  const rows = restCompactRows(rest, thread);
  // The record's own row is its agent's to do: dimmed where it cannot; the workers' default
  // (on the coordinator's page) is about other agents.
  const cannot = (key: string) => Boolean(rest?.why) && key !== "workers";
  return (
    <span className="context-usage">
      <button type="button" className="context-figures" aria-haspopup="menu" aria-expanded={open} disabled={Boolean(acting)}
        onClick={(event) => { event.stopPropagation(); setOpen((value) => !value); }}>
        {large || acting
          ? <Usage usage={usage} className="large" text={acting}
              title={acting ?? "A large context: every request costs more past 150k tokens. Click to compact or start fresh."} />
          : <Usage usage={usage} />}
      </button>
      {open && (
        <div className="post-menu context-menu" role="menu" onClick={(event) => event.stopPropagation()}>
          {/* Every row keeps the check's column, so the words line up. */}
          <button type="button" role="menuitem" className="check-row" title="Keeps the session and shortens it" onClick={() => choose("compact")}><span className="check" aria-hidden="true" />Compact</button>
          <button type="button" role="menuitem" className="check-row" title="A new session given the brief, the thread's end and the memory" onClick={() => choose("fresh")}><span className="check" aria-hidden="true" />Start fresh</button>
          {rows.length > 0 && <div className="menu-sep" role="separator" />}
          {/* Following is undone by the thread's own row: a click on it while it follows does nothing. */}
          {rows.map((row) => (
            <button key={row.key} type="button" role="menuitemcheckbox" aria-checked={row.checked} className="check-row" disabled={cannot(row.key)}
              title={row.key === "workers" ? "The threads' default: each compacts its context after 30 minutes idle with a large context (half its window, at most 150k), before it rests"
                : row.key === "follow" ? "This thread compacts when resting as the workers' default says"
                : "After 30 minutes idle with a large context (half its window, at most 150k), it compacts its context before it rests, so its next start is cheaper"}
              onClick={() => row.key === "follow" ? (row.checked ? undefined : setRest("follow", true)) : setRest(row.key, !row.checked)}>
              <span className="check" aria-hidden="true">{row.checked && !cannot(row.key) ? <svg viewBox="0 0 10 10"><path d="M2 5.3l2 2 4-4.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg> : null}</span>
              {row.label}
            </button>
          ))}
          {rows.length > 0 && rest?.why && <div className="menu-why">{rest.why}</div>}
        </div>
      )}
    </span>
  );
}

/** How long a message just sent may still change size by itself: it folds, its chips are found. */
const SENT_SETTLES_MS = 500;

const pageScroll = () => document.querySelector<HTMLElement>(".record-page .scroll");

/** A message of the user's opened or folded: the page follows its end only if it still shows it. */
const youFolded = (atEnd: boolean) => { pageFollow.atEnd = atEnd; };

/** Keeps the page at its end after this render when it follows it, holding a long post that
 *  arrives at its first line (keepAtEnd). What is in sight glides there (glide.ts); `still`, at
 *  once: the field grew, and the page keeps clear of it. */
export function followEnd({ still = false }: { still?: boolean } = {}): void {
  const scroll = pageScroll();
  if (!scroll || !pageFollow.atEnd) return;
  glide(scroll, () => keepAtEnd(pageFollow, scroll, arrivingPostTop(scroll)), { still: !glidesToEnd(pageFollow, scroll, still) });
}

/** Where the last post that arrived while the page was open begins in the scroll, while nothing
 *  the user sent comes after it (a send brings the page to its end). */
function arrivingPostTop(scroll: HTMLElement): number | null {
  const posts = scroll.querySelectorAll<HTMLElement>(".record-post.arriving");
  const post = posts[posts.length - 1];
  if (!post) return null;
  for (let row = post.closest(".record-item")?.nextElementSibling; row; row = row.nextElementSibling) {
    if (row.querySelector(".you")) return null;
  }
  // Its own place in its row, and the row's: the row may be on its way there.
  const row = post.closest<HTMLElement>(".record-item");
  const inRow = row ? post.getBoundingClientRect().top - row.getBoundingClientRect().top + placeTop(row) : post.getBoundingClientRect().top;
  return inRow - scroll.getBoundingClientRect().top + scroll.scrollTop - coveredTop();
}

/** How long a post that arrives takes to come in, and one word's fade (markdown.tsx). */
const REVEAL_MS = 600;
const REVEAL_DONE_MS = 1000;

/** A post that arrives while the page is open comes in word by word with the ACP view's fade, in
 *  under a second, as if written then (Peter, 2026-12-04: posts are authored, and arrive whole; a
 *  block flying in felt jumpy). It is laid out whole at once, and only its words' fades follow
 *  each other: drawn piece by piece, the page moved a line at a time (Peter, 2026-12-23). */
function RevealedPost({ text }: { text: string }) {
  const [writing, setWriting] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setWriting(false), REVEAL_DONE_MS);
    return () => clearTimeout(timer);
  }, []);
  useLayoutEffect(() => followEnd());
  const over = useMemo(() => REVEAL_MS / Math.max(1, text.split(/\s+/).length), [text]);
  // Straight in the post, as a whole post's text is (its paragraphs are spaced by `.say > div`).
  return <Suspense fallback={<p className="plain">{text}</p>}><Markdown text={text} streaming={writing} fade={writing} wordEvery={over} /></Suspense>;
}

/** A record's permission card as the chat view's card asks it: its tool call, and its options by
 *  name (what the page sends back). A card from before the record kept the tool call asks in its
 *  own words. */
function permissionRequest(item: Extract<PageItem, { kind: "card" }>): PermissionRequest {
  const options = (item.options ?? []).map((name, index) => ({ optionId: name, name, kind: (item.kinds?.[index] ?? "") as PermissionOption["kind"] }));
  return item.tool
    ? { id: item.card, toolCall: { toolCallId: item.card, ...item.tool } as PermissionRequest["toolCall"], options }
    : { id: item.card, toolCall: { toolCallId: item.card }, options, app: { line: item.text, offer: false } };
}

/** The app commands the page's subagent waits for the user's yes on (app-asks.ts), at the end of
 *  its flow: the chat view's card, as the record's own permissions are drawn (an agent in the
 *  project's own session has no pane of its own to show them on). */
function AppAsks({ data }: { data: RecordPageData }) {
  const requests = useAppAsks((state) => state.requests);
  return <AppAskCards requests={requests} data={data} />;
}

export function AppAskCards({ requests, data }: { requests: PermissionRequest[]; data: RecordPageData }) {
  return <>{requests.map((request, index) => (
    <div key={request.id} data-id={request.id} className="record-item kind-card">
      <div className="record-question" role="group" aria-label="Waits for your answer" data-waits="">
        <div className="record-question-head"><span className="record-question-dot" aria-hidden="true" /><span>{data.task ? "The thread asks you" : "The coordinator asks you"}</span></div>
        <AskCard inline focused={index === 0} request={request} agentName="it" cwd={data.host?.cwd ?? ""}
          answer={(optionId) => { answerAppAsk(request.id, optionId); }} />
      </div>
    </div>
  ))}</>;
}

/** How a message of the user's went, in its time's place under the bubble (Peter, 2026-12-18): a
 *  sign for steered or queued with its word on hover, beside the time on hover; "Not sent" in words,
 *  with why when the app said, Retry (asks again under the same id, which is never recorded twice) and Remove. The room is
 *  the time's, so nothing moves as the mark comes or goes. */
function YouFoot({ item, mark }: { item: Extract<PageItem, { kind: "you" }>; mark: YouMark }) {
  const resend = () => {
    const send = usePendingSends.getState().sends.find((entry) => entry.id === item.id);
    if (!send?.body) return;
    usePendingSends.setState((state) => ({ sends: [...state.sends.filter((entry) => entry.id !== send.id), { ...send, at: new Date().toISOString(), failed: undefined }] }));
    act({ ...send.body, cid: send.id });
  };
  const remove = () => usePendingSends.setState((state) => ({ sends: state.sends.filter((entry) => entry.id !== item.id) }));
  if (mark.kind === "unsent") {
    return (
      <div className="post-foot you-time you-mark unsent" role="alert">
        <span className="you-mark-text" title={mark.why ? undefined : "The app has not handed it on"}>{mark.why ? `Not sent: ${mark.why}` : "Not sent"}</span>
        {" · "}<button type="button" className="link-button" onClick={resend}>Retry</button>
        {" · "}<button type="button" className="link-button" onClick={remove}>Remove</button>
      </div>
    );
  }
  return (
    // The time goes first, so the sign ends at the bubble's edge while the time is hidden.
    <div className="post-foot you-time you-mark" title={footTitle(item.at)}>
      <span className="you-mark-time">{clockOf(item.at)} </span>
      <MarkIcon sign={mark.kind} />
    </div>
  );
}

function Item({ item, data, now, fresh = false, worked }: { item: PageItem; data: RecordPageData; now: number; fresh?: boolean; worked?: Worked }) {
  switch (item.kind) {
    case "you":
      return (
        <>
          {/* data-entry: the record entry the app's right-click menu deletes from (Delete From Here). */}
          <YouBubble data-entry={item.entry} text={item.text} attachments={item.attachments}>
            <YouText text={item.text} />
          </YouBubble>
          {/* When you sent it, as an agent's post shows its time (Peter, 2026-12-08): under the
              bubble, shown on hover with its room kept, so nothing moves under the pointer. */}
          {item.mark
            ? <YouFoot item={item} mark={item.mark} />
            : <div className="post-foot post-time you-time" title={footTitle(item.at)}>{clockOf(item.at)}</div>}
        </>
      );
    case "post":
      return (
        <div className={fresh ? "say record-post arriving" : "say record-post"}>
          {item.about && <ThreadLine {...item.about} />}
          <AboutThread.Provider value={item.about?.task}>
            {fresh ? <RevealedPost text={item.text} /> : <Suspense fallback={<p className="plain">{item.text}</p>}><Markdown text={item.text} streaming={false} /></Suspense>}
          </AboutThread.Provider>
          {FINGER && !data.runner && <HeldReactions emoji={item.reaction} text={item.text} react={reactTo(item, data)} />}
          <PostFiles files={item.files} />
          <PostFoot item={item} data={data} worked={worked} />
        </div>
      );
    case "asked": {
      const waits = !item.answered;
      if (item.brief) return <div className="record-asked"><ThreadLine task={item.task} title={item.title} waits={waits} says={item.text} /></div>;
      return (
        <div className="record-asked">
          <ThreadLine task={item.task} title={item.title} waits={waits} />
          {item.questions
            ? <QuestionCard key={item.card} final={item.final} questions={item.questions} answer={item.answer} time={item.answer && whenOf(item.answer.at)} send={(text) => act({ action: "send", task: item.task, text, card: item.card })} />
            : <div className="say record-post"><Suspense fallback={<p className="plain">{item.text}</p>}><Markdown text={item.text} streaming={false} /></Suspense>
              <p className="asked-closed">{!item.answer ? <a className="link-button" href={threadHref(item.task)}>Answer in the thread</a> : item.answer.closed ?? `Answered ${whenOf(item.answer.at)}`}</p></div>}
        </div>
      );
    }
    case "work":
      return <WorkLine item={item} now={now} />;
    case "event":
      return <div className="event system-line"><span className="what">{item.text}</span></div>;
    case "relay":
      return <Relay item={item} />;
    case "sent":
      return <Sent item={item} />;
    case "deleted":
      // Delete From Here: what went, as one quiet line in its place, with Undo while nothing has
      // happened since (Peter, 2026-12-11: no dialog; the line says what went). Purge takes it out
      // of the record for good, and the line with it (Peter, 2026-12-11).
      return (
        <div className="event deleted system-line" title={item.why}>
          <span className="what">{item.text}
            {item.undo && <> · <button type="button" className="link-button" onClick={(event) => foldAway(event.currentTarget, () => act({ action: "undelete", task: data.task, deleted: item.id }))}>Undo</button></>}
            {" · "}<button type="button" className="link-button" title="Remove what was deleted from the record for good, and this line" onClick={(event) => foldAway(event.currentTarget, () => act({ action: "purge", task: data.task, deleted: item.id }))}>Purge</button>
          </span>
        </div>
      );
    case "forwarded":
      return <Forwarded item={item} />;
    case "card":
      // A question with nothing to press is answered in the field: it reads as what the agent
      // wrote, whole, with a quiet line under it; a card only holds what can be answered on it
      // (Peter, 2026-12-04: a boxed, cut-off question with no buttons).
      if (item.questions) {
        return (
          <QuestionCard key={item.card} head={data.task ? "The thread" : "The coordinator"} final={item.final} questions={item.questions} answer={item.answer} time={item.answer && whenOf(item.answer.at)}
            background={item.background ? <Suspense fallback={<p className="plain">{item.background}</p>}><Markdown text={item.background} streaming={false} /></Suspense> : undefined}
            files={<PostFiles files={item.files} />}
            send={(text) => act({ action: "send", task: data.task, text, card: item.card })} />
        );
      }
      if (item.answered) {
        return (
          <div className="say record-post" role="group" aria-label="Asked">
            <Suspense fallback={<p className="plain">{item.text}</p>}><Markdown text={item.text} streaming={false} /></Suspense>
            <PostFiles files={item.files} />
            {item.answer?.closed && <p className="asked-closed">{item.answer.closed}</p>}
          </div>
        );
      }
      // An open question stays where it was asked, but reads as one, not as text (Peter,
      // 2026-12-05: in the flow, the whole question in sight; 2026-12-06: part of the text, not a
      // card): a line on the text's edge with an orange dot in the margin, its whole text and
      // its options; the field's orange ring says where to answer.
      // A permission is the chat view's card (ask-card.tsx), drawn in the flow: what the agent
      // would do in plain words, and its options on one column (Peter, 2026-12-16: "May it:
      // post?" with buttons out of line).
      if (!item.terminal && item.ask === "permission" && item.options && item.options.length > 0) {
        // Whoever has only the project says no; a yes takes the computer it runs on, or a device the
        // user let approve, with its passkey (docs/approvals.md).
        const approves = isHub && !data.runner ? data.host?.approves : undefined;
        const refuseOnly = (isHub && approves !== "ready") || data.runner !== undefined;
        const request = permissionRequest(item);
        if (refuseOnly) request.options = request.options.filter((option) => option.kind?.startsWith("reject"));
        return (
          <div className="record-question" role="group" aria-label="Waits for your answer" data-waits="">
            <div className="record-question-head"><span className="record-question-dot" aria-hidden="true" /><AskedBy card={item.card} thread={Boolean(data.task)} /></div>
            <AskCard inline focused={!refuseOnly} request={request} agentName={item.agent ? agentLabel(item.agent) : "it"} cwd={data.host?.cwd ?? ""}
              answer={(optionId) => {
                if (optionId === null) return;
                if (approves === "ready" && !request.options.find((option) => option.optionId === optionId)?.kind?.startsWith("reject")) allowHere(data.task, item, optionId);
                else act({ action: "send", task: data.task, text: optionId, card: item.card });
              }} />
            {approves === "set-up" ? <SetUpPasskey /> : refuseOnly && <p className="record-approve-there">{data.runner?.onlyNo ? <>It can only be refused: {data.runner.name} can not ask for your password, so nothing there can tell that a yes is yours.</> : <>To allow it, {data.runner ? <>run <code>agents approve</code> on {data.runner.name}, there or over SSH.</> : <>open Agents Next on {whereItRuns(data)}{data.host?.terminal && <>, or run <code>agents approve</code> there or over SSH</>}.</>}</>}</p>}
          </div>
        );
      }
      if (!item.terminal) {
        return (
          <div className="record-question say" role="group" aria-label="Waits for your answer" data-waits="">
            <div className="record-question-head"><span className="record-question-dot" aria-hidden="true" /><span title={item.edited ? footTitle(item.at, undefined, item.edited) : undefined}>{data.task ? "The thread asks you" : "The coordinator asks you"}{item.edited ? " · edited" : ""}</span></div>
            <Suspense fallback={<p className="plain">{item.text}</p>}><Markdown text={item.text} streaming={false} /></Suspense>
            <PostFiles files={item.files} />
            {item.options && item.options.length > 0 && (
              <div className="record-card-options">
                {item.options.map((option) => (
                  <button type="button" key={option} className="pbtn" onClick={() => { feel("answer"); act({ action: "send", task: data.task, text: option, card: item.card }); }}>{option}</button>
                ))}
              </div>
            )}
          </div>
        );
      }
      return (
        <div className="record-card" role="group" aria-label="Waits for you" data-waits="">
          <div className="record-card-text">{item.text}</div>
          {item.options && item.options.length > 0 && (
            <div className="record-card-options">
              {item.options.map((option) => (
                <button type="button" key={option} className="pbtn" onClick={() => { feel("answer"); act({ action: "send", task: data.task, text: option, card: item.card }); }}>{option}</button>
              ))}
            </div>
          )}
          {item.terminal && item.run && (
            <div className="record-card-options">
              <button type="button" className="pbtn" {...agentClicks({ action: "open-agent", task: data.task, run: item.run })}>Open Agent</button>
            </div>
          )}
        </div>
      );
    case "notice":
      return (
        <div className="record-notice" role="status">
          <span className="record-notice-text">{noticeText(item, now)}</span>
          {/* Only an agent the record has (its run): a notice about none offers nothing to show. */}
          {item.run && item.agent && <button type="button" className="crumb-link" onClick={() => act({ action: "transcript", task: data.task, run: item.run })}><ShowAgentLabel data={data} run={item.run} /></button>}
        </div>
      );
    case "failure": {
      // One quiet line where it stopped, with its session a click away; nothing to press: the
      // next message picks the work up in the same session (Peter, 2026-12-04).
      const show = <button type="button" className="crumb-link" onClick={() => act(item.run ? { action: "transcript", task: data.task, run: item.run, at: item.at } : { action: "subagents", task: data.task })}><ShowAgentLabel data={data} run={item.run} /></button>;
      // Past, it is one of the page's quiet lines ("Stopped"), and its session's link follows its
      // last word as text does, whole, however narrow the page (Peter, 2026-12-22): after a wide
      // space, since a dot would be left alone at the end of a line where the link goes to the next.
      if (item.past) return <div className="event system-line" title={item.why}><span className="what">{failureText(item, now)}{"\u2003"}{show}</span></div>;
      return (
        // An agent that failed is said plainly, in red, where it happened (Peter, 2026-12-04: the user
        // must learn of it); nothing to press, the next message goes on in the same session.
        <div className="record-failure" role="alert">
          <span className="record-failure-text">{failureText(item, now, data.runner?.name)}</span>
          <div className="record-failure-actions">
            {/* Its agent wants its login made again: the agent opens beside, where Enter in its
                terminal logs it in (its pane offers the login), and the refused turn goes again. */}
            {item.login && item.run && !data.runner
              ? <button type="button" className="crumb-link" {...agentClicks({ action: "open-agent", task: data.task, run: item.run })}>Log In</button>
              : show}
          </div>
        </div>
      );
    }
  }
}

/** The thread's steps as the ACP view's plan line draws them (Peter, 2026-12-04: collapsible, and
 *  never over the conversation): folded to the step under way with its count, open to the list;
 *  open or folded as the view's plan was last left. */
function Steps({ steps, working }: { steps: { steps: string[]; done: number }; working: boolean }) {
  const [open, setOpen] = useState(storedPlanOpen);
  const plan = steps.steps.map((step, index) => ({
    content: typeof step === "string" ? step : String((step as { text?: unknown })?.text ?? ""),
    status: index < steps.done ? "completed" : index === steps.done ? "in_progress" : "pending",
  }));
  const summary = planSummary(plan as Parameters<typeof planSummary>[0]);
  const toggle = () => setOpen((value) => { storePlanOpen(!value); return !value; });
  const { current, done, total } = summary;
  return (
    <div className={`plan-line${open ? " open" : ""}`} aria-label="Plan">
      <button type="button" className="pl-head" onClick={toggle} aria-expanded={open} title={open ? "Hide the plan" : "Show the plan"}>
        {open ? <span className="pl-now">Plan</span> : <>
          <PlanMark status={current?.status ?? "completed"} working={working} />
          <span className="pl-now">{current?.content ?? "All done"}</span>
        </>}
        <span className="pl-count">{done}/{total}</span>
        <Chev />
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

function Down() {
  return <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 4l2.5 2.5L7.5 4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>;
}

type Target = "coordinator" | "workers" | "thread";

/** The value a thread's or the workers' agent menu gives "follow". */
const FOLLOW = "\u0000follow";

/** The computer the page's agent runs on, for a page read from another one. */
const whereItRuns = (data: RecordPageData): string => data.runner ? data.runner.name : hubName(location.hostname) === "The hub" ? "the project's computer" : hubName(location.hostname);

/** Asks the app to save a choice for the coordinator, the workers or this thread. */
function choose(data: RecordPageData, target: Target, change: { agent?: string; model?: string; effort?: string; approvals?: string; follow?: boolean }): void {
  act({ action: "settings", target, ...(target === "thread" ? { task: data.task } : {}), ...change });
}

/** Where a chip of the row stands in a narrow field (useRowFold): measured always, laid out only
 *  when it fits; one that does not is under the row's ⋯ card, never cut short. */
interface Slot { ref: (element: HTMLElement | null) => void; folded: boolean }
type SlotOf = (key: string) => Slot | undefined;

/** One setting as a chip with a standard menu: its label, its value, and a hidden select. */
function Chip({ label, value, title, model, allow, on, slot, children, onChange, current }: {
  label?: string; value: string; title: string; model?: boolean; allow?: boolean; on?: boolean; inherit?: boolean; slot?: Slot; current: string; children: ReactNode; onChange: (value: string) => void;
}) {
  return (
    <label ref={slot?.ref} className={`opt${model ? " model" : ""}${allow ? " allow" : ""}${on ? " on" : ""}${slot?.folded ? " folded-chip" : ""}`} title={title} aria-hidden={slot?.folded || undefined}>
      {allow && on && <ApprovalsIcon on />}{label && <span className="lb">{label}</span>} <span className="v">{value}</span> <Down />
      <select value={current} aria-label={label ?? "Agent"} tabIndex={slot?.folded ? -1 : undefined} onChange={(event) => onChange(event.target.value)}>{children}</select>
    </label>
  );
}

/** A setting the agent does not offer, dimmed, with why on hover: a chip, or a row of the card. */
function Off({ label, why, value, card, slot }: { label: string; why: string; value: string; card: boolean; slot?: Slot }) {
  return card
    ? <div className="it off" title={why} aria-disabled="true"><span>{label}</span><span className="mv">{value}</span></div>
    : <span ref={slot?.ref} className={`opt off${slot?.folded ? " folded-chip" : ""}`} title={why} aria-disabled="true" aria-hidden={slot?.folded || undefined}><span className="v">{label}</span></span>;
}

/** What the project's agents may always do on this computer, and Remove. Not on a page read from
 *  another computer, nor for a thread that runs on one: the list is the one there. */
function allowedOf(data: RecordPageData, settings: RecordSettings): AlwaysAllowed | undefined {
  if (!settings.allowed || isHub || data.runner) return undefined;
  const target: Target = data.task ? "thread" : "coordinator";
  return { place: data.project, rows: settings.allowed, forget: (id) => act({ action: "settings", target, ...(data.task ? { task: data.task } : {}), forget: id }) };
}

/** The model, effort and approvals of one agent setting, as chips or as rows of the settings card. */
function modelAndEffort(data: RecordPageData, settings: RecordSettings, setting: AgentSetting, target: Target, Row: typeof Chip, inherit = false, slotOf: SlotOf = () => undefined) {
  const offered = settings.choices[agentKey(setting.agent)] ?? {};
  const card = Row === CardRow;
  return (
    <>
      {setting.takes.model && (
        <Row label="Model" model inherit={inherit} slot={slotOf("model")} value={choiceName(offered.model, setting.model)} current={setting.model ?? "default"}
          title={`Model: ${choiceName(offered.model, setting.model)}`} onChange={(value) => choose(data, target, { model: value })}>
          {settingChoices(offered.model, setting.model).map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
        </Row>
      )}
      {!setting.takes.effort && setting.effortWhy && <Off label="Effort" why={setting.effortWhy} value="Not offered" card={card} slot={slotOf("effort")} />}
      {setting.takes.effort && (
        <Row label="Effort" inherit={inherit} slot={slotOf("effort")} value={choiceName(offered.effort, setting.effort)} current={setting.effort ?? "default"}
          title={`Effort: ${choiceName(offered.effort, setting.effort)}`} onChange={(value) => choose(data, target, { effort: value })}>
          {settingChoices(offered.effort, setting.effort).map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
        </Row>
      )}
      {/* What its agents may do unasked is chosen on the project's computer (docs/approvals.md). */}
      {setting.approvals && (isHub || data.runner) && <Off label="Approvals" why={`Chosen on ${whereItRuns(data)}`} value={data.runner ? `Chosen on ${data.runner.name}` : choiceName(setting.approvals.levels, setting.approvals.value)} card={card} slot={slotOf("approvals")} />}
      {setting.approvals && !isHub && !data.runner && (() => {
        const { value, levels } = setting.approvals;
        const name = choiceName(levels, value);
        // The level that asks about nothing is marked, as the ACP view marks Allow all.
        const loosest = levels.length > 1 && value === levels[levels.length - 1].value;
        const slot = slotOf("approvals");
        // In the row it is a menu of its own, with what is always allowed under the levels; the card
        // has that as a row (AllowedCardRow).
        if (!card) return <ApprovalsMenu value={value} levels={levels} loosest={loosest} allowed={allowedOf(data, settings)} title={`Approvals: ${name}`} chip={slot?.ref} folded={slot?.folded} onLevel={(next) => choose(data, target, { approvals: next })} />;
        return (
          <Row label="Approvals" inherit={inherit} allow on={loosest} slot={slotOf("approvals")} value={name} current={value}
            title={`Approvals: ${name}`} onChange={(next) => choose(data, target, { approvals: next })}>
            {levels.map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
          </Row>
        );
      })()}
      {!setting.approvals && setting.approvalsWhy && !card && !isHub && !data.runner && settings.allowed && settings.allowed.length > 0
        ? <ApprovalsMenu levels={[]} why={setting.approvalsWhy} allowed={allowedOf(data, settings)} title="Approvals" chip={slotOf("approvals")?.ref} folded={slotOf("approvals")?.folded} onLevel={() => {}} />
        : !setting.approvals && setting.approvalsWhy && <Off label="Approvals" why={setting.approvalsWhy} value="None" card={card} slot={slotOf("approvals")} />}
    </>
  );
}

/** A row of the settings card: what it sets, then its value, over the whole row. */
function CardRow({ label, value, title, current, inherit, children, onChange }: Parameters<typeof Chip>[0]) {
  return (
    <label className={`it${inherit ? " inherit" : ""}`} title={title}>
      <span>{label ?? "Agent"}</span>
      <span className="mv">{value} <Down /></span>
      <select value={current} aria-label={label ?? "Agent"} onChange={(event) => onChange(event.target.value)}>{children}</select>
    </label>
  );
}

/** The card's way to what is always allowed. */
function AllowedCardRow({ allowed, open }: { allowed?: AlwaysAllowed; open: () => void }) {
  if (!allowed?.rows) return null;
  return allowed.rows.length
    ? <button type="button" className="it" onClick={open}><span>Always allowed</span><span className="mv">{allowed.rows.length} <Chev /></span></button>
    : <div className="it off" aria-disabled="true"><span>Always allowed</span><span className="mv">None</span></div>;
}

/** The order a narrow row keeps its chips in: the agent longest, then approvals (what it may do
 *  without asking), the model, and the effort first to go under ⋯. */
const KEEP = ["agent", "approvals", "model", "effort"];
const GAP = 4;

/** The field's figures keep the widest room they have had on this page: figures that shrink (a
 *  turn's before its cost comes, none yet at a new run's start) would hand their room to the
 *  chips, which unfold and move Manual and the mic under the pointer, and fold back when the
 *  figures grow (Peter's rule: nothing moves under the pointer). The figures sit at the slot's end. */
function FiguresSlot({ children }: { children: ReactNode }) {
  const slot = useRef<HTMLSpanElement>(null);
  const widest = useRef(0);
  const fit = (fresh: boolean) => {
    const element = slot.current;
    if (!element) return;
    element.style.minWidth = "";
    widest.current = fresh ? element.offsetWidth : Math.max(widest.current, element.offsetWidth);
    element.style.minWidth = `${widest.current}px`;
  };
  useLayoutEffect(() => fit(false));
  // A narrower window shows the figures shorter (the ring alone): they start their room again.
  useEffect(() => {
    const resized = () => fit(true);
    window.addEventListener("resize", resized);
    return () => window.removeEventListener("resize", resized);
  }, []);
  return <span ref={slot} className="figures">{children}</span>;
}

/** Which chips of the row fit the field, measured (chips are never cut short): all, with the
 *  coordinator's Workers chip whole; else as many as fit in KEEP's order beside ⋯, the rest under
 *  it. Chips that do not fit stay measurable, out of the layout. */
function useRowFold(keys: string[], hasWorkers: boolean) {
  const elements = useRef(new Map<string, HTMLElement>());
  const box = useRef<HTMLDivElement>(null);
  const [folded, setFolded] = useState<{ chips: string[]; compact: boolean }>({ chips: [], compact: false });
  const refs = useRef(new Map<string, (element: HTMLElement | null) => void>());
  const refOf = (key: string) => {
    let ref = refs.current.get(key);
    if (!ref) {
      ref = (element) => { if (element) elements.current.set(key, element); else elements.current.delete(key); };
      refs.current.set(key, ref);
    }
    return ref;
  };
  const keysKey = keys.join(" ");
  const remeasure = useRef<() => void>(() => {});
  // What stands beside the chips (the gauge, whose figures change, the mic) changes with any render.
  useLayoutEffect(() => { remeasure.current(); });
  useLayoutEffect(() => {
    const container = box.current;
    const row = container?.parentElement;
    if (!container || !row) return;
    const measure = () => {
      // The row's room for the chips: its width less what always stands at its end (the mic,
      // the figures, Send or Stop).
      let fixed = 0;
      let count = 0;
      for (const child of Array.from(row.children) as HTMLElement[]) {
        if (child === container || child.classList.contains("sp")) continue;
        fixed += child.offsetWidth;
        count += 1;
      }
      const room = row.clientWidth - fixed - count * GAP - GAP;
      const width = (key: string) => elements.current.get(key)?.offsetWidth ?? 0;
      const present = KEEP.filter((key) => keys.includes(key) && elements.current.has(key));
      const all = present.reduce((sum, key) => sum + width(key) + GAP, 0);
      const workers = hasWorkers ? width("workers") + GAP : 0;
      let next: { chips: string[]; compact: boolean };
      if (all + workers <= room) next = { chips: [], compact: false };
      else {
        let used = width("more") + GAP;
        const kept: string[] = [];
        for (const key of present) {
          if (kept.length !== present.indexOf(key) || used + width(key) + GAP > room) break;
          used += width(key) + GAP;
          kept.push(key);
        }
        next = { chips: present.filter((key) => !kept.includes(key)), compact: true };
      }
      setFolded((have) => have.compact === next.compact && have.chips.join() === next.chips.join() ? have : next);
    };
    measure();
    remeasure.current = measure;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    for (const child of Array.from(row.children)) if (child !== container) observer.observe(child);
    for (const element of elements.current.values()) observer.observe(element);
    return () => observer.disconnect();
  }, [keysKey, hasWorkers]);
  const slotOf: SlotOf = (key) => ({ ref: refOf(key), folded: folded.chips.includes(key) });
  return { box, slotOf, compact: folded.compact, refOf };
}

/** The row's settings card: on the coordinator's page the project's (the coordinator's and the
 *  workers'), opened from the Workers chip, or from ⋯ once the row is too narrow for it; on a
 *  thread's page this thread's, from ⋯ only when a chip does not fit. Both buttons are measured. */
function SettingsCard({ data, settings, compact, refOf }: { data: RecordPageData; settings: RecordSettings; compact: boolean; refOf: (key: string) => (element: HTMLElement | null) => void }) {
  const [open, setOpen] = useState(false);
  // What is always allowed, in the card's place; the card is itself again as it opens anew.
  const [listing, setListing] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) { setListing(false); return; }
    const close = (event: MouseEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", escape); };
  }, [open]);
  const card = useRef<HTMLDivElement>(null);
  // The card stands at its button's end, which in a narrow pane is far to the left, and above the
  // field, where a low pane has little room.
  usePlacedWhole(card, open && `${compact} ${listing}`);
  const allowed = allowedOf(data, settings);
  const workers = settings.workers;
  const thread = Boolean(data.task);
  // Workers that follow run as the coordinator: their row says what that is, dimmed.
  const workersTitle = agentTitle(data.agents, workers);
  const title = agentTitle(data.agents, settings);
  const follows = thread && settings.follows !== false;
  const target: Target = thread ? "thread" : "coordinator";
  return (
    <div className="more" ref={box}>
      {!thread && (
        <button ref={refOf("workers")} className={`opt level workers${open && !compact ? " open" : ""}${compact ? " folded-chip" : ""}`} type="button" aria-expanded={open}
          aria-hidden={compact || undefined} tabIndex={compact ? -1 : undefined}
          title={`Workers: ${workersTitle}${workers.follows ? ", as the coordinator" : ""}. Threads start with this unless their own page says otherwise.`}
          onClick={() => setOpen((value) => !value)}>
          <span className="lb">Workers</span> <span className={`v${workers.follows ? " inherit" : ""}`}>{workersTitle}</span> <Down />
        </button>
      )}
      <button ref={refOf("more")} className={`opt level${open && compact ? " open" : ""}${compact ? "" : " folded-chip"}`} type="button"
        aria-label={thread ? "Thread settings" : "Project settings"} aria-expanded={open} aria-hidden={!compact || undefined} tabIndex={compact ? undefined : -1}
        title={thread ? "This thread's agent, model, effort and approvals" : "The coordinator's and the workers' agent, model, effort and approvals"}
        onClick={() => setOpen((value) => !value)}>
        {FINGER
          ? <><span className="v">{[title, settings.takes.model && settings.model ? choiceName(settings.choices[agentKey(settings.agent)]?.model, settings.model) : ""].filter(Boolean).join(" · ")}</span> <Down /></>
          : <svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="2.5" cy="6" r="1.1" fill="currentColor" /><circle cx="6" cy="6" r="1.1" fill="currentColor" /><circle cx="9.5" cy="6" r="1.1" fill="currentColor" /></svg>}
      </button>
      {open && (listing && allowed ? (
        <div ref={card} className="pop more-pop settings-card" role="group" aria-label={`Always allowed in ${allowed.place}`}>
          <button type="button" className="it back" onClick={() => setListing(false)}><Chev /><span>Always allowed in {allowed.place}</span></button>
          <AllowedList allowed={allowed} />
        </div>
      ) : thread ? (
        <div ref={card} className="pop more-pop settings-card" role="group" aria-label="Thread settings">
          <CardRow value={title} current={follows ? FOLLOW : agentValue(data.agents, settings)} title={follows ? `Agent: ${title}, as the workers` : `Agent: ${title}`}
            onChange={(value) => choose(data, "thread", value === FOLLOW ? { follow: true } : { agent: value })}>
            <option value={FOLLOW}>{`Workers' default (${workersTitle})`}</option>
            {agentOptions(data.agents, settings).map((entry) => <option key={entry.command} value={entry.command}>{entry.title}</option>)}
          </CardRow>
          {modelAndEffort(data, settings, settings, target, CardRow)}
          <AllowedCardRow allowed={allowed} open={() => setListing(true)} />
        </div>
      ) : (
        <div ref={card} className="pop more-pop settings-card" role="group" aria-label="Project settings">
          <div className="gh">Coordinator</div>
          <CardRow value={title} current={agentValue(data.agents, settings)} title="The coordinator's agent"
            onChange={(value) => choose(data, "coordinator", { agent: value })}>
            {agentOptions(data.agents, settings).map((entry) => <option key={entry.command} value={entry.command}>{entry.title}</option>)}
          </CardRow>
          {modelAndEffort(data, settings, settings, "coordinator", CardRow)}
          <AllowedCardRow allowed={allowed} open={() => setListing(true)} />
          <div className="gh">Workers{workers.follows && <span className="gh-note">As the coordinator</span>}</div>
          <CardRow value={workersTitle} inherit={workers.follows} current={workers.follows ? FOLLOW : agentValue(data.agents, workers)} title="The agent new threads start with"
            onChange={(value) => choose(data, "workers", value === FOLLOW ? { follow: true } : { agent: value })}>
            <option value={FOLLOW}>Same as coordinator</option>
            {agentOptions(data.agents, workers).map((entry) => <option key={entry.command} value={entry.command}>{entry.title}</option>)}
          </CardRow>
          {modelAndEffort(data, settings, workers, "workers", CardRow, workers.follows)}
          <div className="settings-note">A thread can differ on its own page.</div>
          {settings.notes && <NotesRows data={data} settings={settings} notes={settings.notes} />}
          {settings.otherProjects && (
            <>
              <div className="gh">Other projects</div>
              <CardRow label="Messages" value={settings.otherProjects === "off" ? "Off" : "Allowed"} current={settings.otherProjects}
                title="Whether agents of your other projects can ask and tell this one, and its agents them. They never approve anything for you."
                onChange={(value) => act({ action: "settings", target: "coordinator", otherProjects: value })}>
                <option value="allowed">Allowed</option>
                <option value="off">Off</option>
              </CardRow>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

/** The project card's Thread notes: whether a thread's note wakes the coordinator (screened by a
 *  cheap model, held for its next turn, or every one), and the agent and model that screen. The
 *  rows are always there, dimmed when nothing is screened, so the card keeps its height. */
function NotesRows({ data, settings, notes }: { data: RecordPageData; settings: RecordSettings; notes: NoteSettings }) {
  const set = (change: { noteWakes?: string; screenerAgent?: string; screenerModel?: string }) => act({ action: "settings", target: "coordinator", ...change });
  const mode = NOTE_MODES.find((entry) => entry.value === notes.mode) ?? NOTE_MODES[0];
  const agents = screenerOptions(notes, data.agents);
  const agentName = choiceName(agents, notes.chosen ?? "default");
  const offered = settings.choices[notes.agent]?.model;
  const models = [{ value: "default", name: "Cheapest" }, ...settingChoices(offered, notes.model).slice(1)];
  const modelName = notes.model ? choiceName(models, notes.model) : "Cheapest";
  const screened = notes.mode === "screen";
  const why = "Only screened notes ask a model";
  return (
    <>
      <div className="gh">Thread notes</div>
      <CardRow label="Wakes" value={mode.name} current={mode.value} title={mode.title} onChange={(value) => set({ noteWakes: value })}>
        {NOTE_MODES.map((entry) => <option key={entry.value} value={entry.value}>{entry.name}</option>)}
      </CardRow>
      {screened ? (
        <>
          <CardRow label="Screener" value={agentName} current={notes.chosen ?? "default"} title={`The agent that screens notes: ${agentName}`} onChange={(value) => set({ screenerAgent: value })}>
            {agents.map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
          </CardRow>
          <CardRow label="Model" value={modelName} current={notes.model ?? "default"} title={`The model that screens notes: ${modelName}`} onChange={(value) => set({ screenerModel: value })}>
            {models.map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
          </CardRow>
        </>
      ) : (
        <>
          <Off label="Screener" why={why} value={agentName} card />
          <Off label="Model" why={why} value={modelName} card />
        </>
      )}
    </>
  );
}

/** The agent, model, effort and approvals the page's record runs (Project Agent Settings): chips
 *  under the field, each a standard menu, in one row that folds what does not fit under ⋯. A
 *  thread's agent menu starts with the workers' default. */
function SettingsRow({ data, settings, slim }: { data: RecordPageData; settings: RecordSettings; slim: boolean }) {
  const target: Target = data.task ? "thread" : "coordinator";
  const title = agentTitle(data.agents, settings);
  const follows = Boolean(data.task) && settings.follows !== false;
  const keys = ["agent", ...(settings.takes.model ? ["model"] : []), ...(settings.takes.effort || settings.effortWhy ? ["effort"] : []),
    ...(settings.approvals || settings.approvalsWhy ? ["approvals"] : [])];
  const { box, slotOf, compact, refOf } = useRowFold(keys, !data.task);
  // On a phone one control says who answers, and opens every choice; in the one-row field it is ⋯.
  if (FINGER || slim) return <div className="settings-chips" ref={box}><SettingsCard data={data} settings={settings} compact refOf={refOf} /></div>;
  return (
    <div className="settings-chips" ref={box}>
      <Chip value={title} current={follows ? FOLLOW : agentValue(data.agents, settings)} slot={slotOf("agent")}
        title={follows ? `Agent: ${title}, as the workers` : `Agent: ${title}`}
        onChange={(value) => choose(data, target, value === FOLLOW ? { follow: true } : { agent: value })}>
        {data.task && <option value={FOLLOW}>{`Workers' default (${agentTitle(data.agents, settings.workers)})`}</option>}
        {agentOptions(data.agents, settings).map((entry) => <option key={entry.command} value={entry.command}>{entry.title}</option>)}
      </Chip>
      {modelAndEffort(data, settings, settings, target, Chip, false, slotOf)}
      <SettingsCard data={data} settings={settings} compact={compact} refOf={refOf} />
    </div>
  );
}

/** What the app is handed of a file sent with a message: its bytes (pasted, dropped from another
 *  app), which it saves for the CLI, or its own path (dropped from Finder). */
export function sentFile(attachment: Attachment): { name: string; mimeType: string; data: string } | { name: string; path: string } {
  return attachment.path
    ? { name: attachment.name, path: attachment.path }
    : { name: attachment.name, mimeType: attachment.mimeType, data: attachment.data ?? "" };
}

// Before the page draws anything: what did not go when it was last here. One left on its way goes again.
if (KEEPS && !isHub) usePendingSends.setState({ sends: (readKept().sends ?? []).map((send) => (send.failed ? send : { ...send, again: true })) });

export function Field({ data, busy, scroller }: { data: RecordPageData; busy: boolean; scroller: RefObject<HTMLDivElement | null> }) {
  const [text, setText] = useDraft();
  // The field, its files, its microphone and Send: the composer every page shares with the ACP
  // view (composer.tsx). A screenshot pasted (or a file dropped) goes with the message (Peter,
  // 2026-12-05: pasting one did nothing).
  const composer = useComposer({ draft: text, setDraft: setText, onNotice: (notice) => useRecordNotice.setState({ text: notice }) });
  const { attachments, setAttachments } = composer;
  const slim = composer.form.slim && !FINGER;
  // A question waits on the user: what is written answers it.
  // A permission its agent waits on: ↵ queues, so writing on never answers it (a steer goes past it
  // to the agent, record-send.ts); ⌥↵ steers.
  const turnAt = data.entries.findLastIndex((entry) => entry.kind === "turn" && entry.phase === "start");
  const permitting = data.entries.some((entry, index) => index > turnAt && entry.kind === "card" && entry.ask === "permission" && !entry.terminal && !data.entries.some((other) => other.kind === "answer" && other.card === entry.card));
  const asked = data.state === "needs-you" && data.entries.some((entry) => entry.kind === "card" && entry.ask === "question" && !entry.terminal && !data.entries.some((other) => other.kind === "answer" && other.card === entry.card));
  // Steering is ↵ and queueing ⌥↵, as in the agent view (Peter, 2026-12-18), except while a card
  // waits on the user: then ↵ answers its question, into the turn too (record-send.ts), or queues
  // past its permission.
  // An app command its subagent waits on (app-asks.ts) holds ↵ as its own permission does.
  const appAsking = useAppAsks((state) => state.requests.length > 0);
  const queueFirst = permitting || appAsking;
  const answers = asked && !queueFirst;
  const keysShown = busy && !asked;
  const keys = queueFirst ? { enter: "queue" as const, altEnter: "steer" as const } : { enter: "steer" as const, altEnter: "queue" as const };
  const worksOn = busy && asked;
  const usage = pageUsage(data);
  const notice = useRecordNotice((state) => state.text);
  // A notice goes once the user does something else here, or after a while.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => useRecordNotice.setState({ text: null }), 12_000);
    return () => clearTimeout(timer);
  }, [notice]);
  const send = (steer: boolean) => {
    const value = text.trim();
    if (!value && attachments.length === 0) return;
    useRecordNotice.setState({ text: null });
    const scroll = pageScroll();
    if (scroll) sendsFrom(scroll);
    // At the page's end, however far up it was read, where the message shows.
    followSent(pageFollow, scroll);
    // Shown at once as the user's bubble, working; the record's own message takes its place.
    const cid = sendID();
    const sent = attachments.map((attachment) => ({ kind: attachment.kind, name: attachment.name, mimeType: attachment.mimeType, ...(attachment.path ? { path: attachment.path } : { data: attachment.data }) }));
    const body = { action: "send", task: data.task, text: value, ...(steer ? { steer: true } : {}), ...(attachments.length ? { files: attachments.map(sentFile) } : {}) };
    usePendingSends.setState((state) => ({ sends: [...state.sends, { id: cid, text: value, at: new Date().toISOString(), task: data.task, ...(steer ? { steer: true } : {}), ...(sent.length ? { attachments: sent } : {}), body }] }));
    act({ ...body, cid });
    setText("");
    setAttachments([]);
    composer.fly();
  };
  const settings = data.settings;
  // Above the box, so the chip under the pointer never moves.
  const switching = settings && switchLine(settings, agentTitle(data.agents, settings));
  const away = data.state === "resolved" ? undefined : awayLine(data.runner);
  const large = contextWarning(data);
  // The pressed action shows at once in the warning's place, until the record shows it done.
  const [contextAction, setContextAction] = useState<{ kind: "compact" | "fresh"; at: string } | null>(null);
  const acting = contextActionLine(contextAction, data);
  return (
    <div className={slim ? "dock slim" : "dock"}><div className="inner">
      <ToEnd scroller={scroller} onEnd={() => followSent(pageFollow, scroller.current)} />
      {data.task && data.state === "resolved" && <ResolvedBar task={data.task} />}
      {notice
        ? <div className="note-line" role="status">{notice}</div>
        : (away || switching) && <div className="note-line switch-line" role="status">{away ?? switching}</div>}
      {/* What the keys do while the agent works, above the box as in the ACP view: in the field's
          row it stood on the chips (Peter, 2026-12-16). Its room stays when the turn ends, so the
          conversation does not drop by a line under the reader as the reply lands; it stays while a
          question waits too, whose text dropped by a line a moment after it came (2026-12-22). */}
      <div className={busy ? "status keys-line" : "status keys-line at-rest"} aria-hidden={!busy}>
        {/* An agent that goes on after its question has no Working line (seenItems): said here, in
            the room the keys leave, so it neither looks idle nor moves anything. */}
        {worksOn && <span className="works-on shim"><ShimmerText text="Still working" /></span>}
        <span className="sp" />
        <span className={keysShown ? undefined : "unseen"} aria-hidden={!keysShown}>
          <KeysHint {...keys} />
        </span>
      </div>
      {/* The plan is a tab of the field, so it sits right on the box, under the notice and the keys
          line: between the tab and the box they cut its foot off (Peter, 2026-12-19). A resolved
          thread's steps are over: no list (its page says what it did). */}
      {data.steps && data.steps.steps.length > 0 && data.state !== "resolved" && <Steps steps={data.steps} working={busy} />}
      <ComposerBox composer={composer} busy={busy} canStop keys={keysShown ? keysTitle(keys) : undefined} className={asked ? "answering" : undefined}
        sendLabel={busy && !answers ? (queueFirst ? "Queue" : "Steer") : "Send"} altLabel={busy && !answers ? (queueFirst ? "Steer" : "Queue") : undefined}
        placeholder={asked ? "Answer the question" : busy ? (queueFirst ? "Queue a message" : `Steer the ${data.task ? "thread" : "coordinator"}`) : data.task ? "Write to the thread" : "Write to the coordinator"}
        onSubmit={(alt) => send(busy && (answers || (queueFirst ? alt : !alt)))}
        onStop={() => { useRecordNotice.setState({ text: null }); act({ action: "stop", task: data.task }); }}
        chips={settings && <SettingsRow key={slim ? "slim" : "whole"} data={data} settings={settings} slim={slim} />}
        figures={
          // As in the ACP view: how full its context is, and its spend, beside Send.
          <FiguresSlot>
            {(usage || large || acting) && (
              <ContextUsage usage={usage ?? { used: data.usage?.tokens ?? 0, size: 0 }} large={Boolean(large)} acting={acting}
                act={(kind) => { setContextAction({ kind, at: new Date().toISOString() }); act({ action: kind, task: data.task }); }}
                rest={settings?.restCompact} thread={Boolean(data.task)}
                setRest={(key, on) => act({ action: "settings", target: key === "workers" ? "workers" : data.task ? "thread" : "coordinator", ...(data.task && key !== "workers" ? { task: data.task } : {}), restCompact: key === "follow" ? "follow" : on ? "on" : "off" })} />
            )}
          </FiguresSlot>
        } />
    </div></div>
  );
}

/** A page that could not be drawn says so, never a blank pane (Peter, 2026-12-03: a thread's page
 *  was empty when its agent's todo list had a shape the page did not draw). */
export class PageBoundary extends Component<{ children: ReactNode }, { error?: string }> {
  state: { error?: string } = {};
  static getDerivedStateFromError(error: unknown) { return { error: error instanceof Error ? error.message : String(error) }; }
  componentDidCatch(error: unknown, info: ErrorInfo) { console.error("record page", error, info.componentStack); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="view record-page"><div className="main"><div className="scroll-wrap"><div className="scroll"><div className="col">
        <div className="record-failure" role="alert">
          <div className="record-failure-text">This page could not be shown: {this.state.error}</div>
          <div className="record-failure-actions"><button type="button" className="pbtn" onClick={() => this.setState({ error: undefined })}>Try Again</button></div>
        </div>
      </div></div></div></div></div>
    );
  }
}

/** While a page waits for its first record: after a moment it says so instead of staying blank. */
function Waiting() {
  const [late, setLate] = useState(false);
  useEffect(() => { const timer = setTimeout(() => setLate(true), 3000); return () => clearTimeout(timer); }, []);
  if (isHub) return <HubOpening />;
  return (
    <div className="view record-page"><div className="main"><div className="scroll-wrap"><div className="scroll"><div className="col">
      {late && <p className="threads-empty">This page's record has not arrived yet. If it stays empty, close the tab and open the thread again from Threads.</p>}
    </div></div></div></div></div>
  );
}

/** Where a long record's older entries begin (cursor paging, Peter 2026-12-09): the page asks the
 *  app for the page before what it has while this line is within a few screens of the top. Asked
 *  again each time a page arrives, so a short one goes on until the screen is full. */
function EarlierEntries({ scrollRef, count }: { scrollRef: React.RefObject<HTMLDivElement | null>; count: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = scrollRef.current;
    const line = ref.current;
    if (!root || !line) return;
    const observer = new IntersectionObserver((seen) => {
      if (seen.some((entry) => entry.isIntersecting)) act({ action: "earlier" });
    }, { root, rootMargin: "2400px 0px 0px 0px" });
    observer.observe(line);
    return () => observer.disconnect();
  }, [count]);
  return <div ref={ref} className="record-earlier">Earlier messages</div>;
}

/** Whether the user has the page in front of them: on the screen, and on a computer the window and the
 *  pane they are in. */
const isInFront = () => document.visibilityState === "visible" && (FINGER || document.hasFocus());
function useInFront(): boolean {
  const [front, setFront] = useState(isInFront);
  useEffect(() => {
    const look = () => setFront(isInFront());
    document.addEventListener("visibilitychange", look);
    window.addEventListener("focus", look);
    window.addEventListener("blur", look);
    return () => { document.removeEventListener("visibilitychange", look); window.removeEventListener("focus", look); window.removeEventListener("blur", look); };
  }, []);
  return front;
}

/** The time now as the days' lines need it: another at midnight, also when the page slept over it. */
function useToday(front: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const at = new Date();
    setNow(at.getTime());
    const timer = setTimeout(() => setNow(Date.now()), new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1).getTime() - at.getTime() + 500);
    return () => clearTimeout(timer);
  }, [front, new Date(now).toDateString()]);
  return now;
}

/** How long an entry is in view before it is read. */
const READ_AFTER_MS = 1000;

/** A page from a record. `threads` is how many open threads the coordinator's top line counts. */
export function RecordApp({ threads }: { threads?: number }) {
  const recorded = useNamed(useRecordPage((state) => state.data));
  const acts = usePendingActs((state) => state.acts);
  // What was pressed shows at once (withPendingActs); a press leaves once the record shows it,
  // the app said it could not, or it waited PENDING_ACT_MS.
  useEffect(() => {
    if (!recorded || !acts.length) return;
    const left = settledActs(acts, recorded, Date.now());
    if (left.length !== acts.length) { usePendingActs.setState({ acts: left }); return; }
    const due = pressesDue(left, Date.now()) - Date.now();
    const timer = setTimeout(() => usePendingActs.setState((state) => ({ acts: settledActs(state.acts, recorded, Date.now()) })), Math.max(0, due) + 20);
    return () => clearTimeout(timer);
  }, [recorded, acts]);
  const sends = usePendingSends((state) => state.sends);
  const [keptAs] = useState(() => (KEEPS ? keptFor() : ""));
  useEffect(() => { if (KEEPS) keep({ sends }, keptAs); }, [sends, keptAs]);
  // Where a hub's page was read when the user left it for another one, to come back to.
  const [record] = useState(() => { const shown = isHub ? shownRecord(useHubPlace.getState().place) : undefined; return shown && recordKey(shown); });
  const data = useMemo(() => (recorded ? reopenedBySends(acts.length ? withPendingActs(recorded, acts) : recorded, sends) : recorded), [recorded, acts, sends]);
  usePageBar(data, act);
  const [now, setNow] = useState(() => Date.now());
  // A send the record has leaves for its own (one the app could not make stays, marked: failedSends).
  useEffect(() => {
    if (!data || !sends.length) return;
    const left = settledSends(sends, data.entries);
    if (left.length !== sends.length) usePendingSends.setState({ sends: left });
  }, [data, sends]);
  // Whether a wait has gone on too long is seen every few seconds, not every one.
  const slowClock = Math.floor(now / 5000);
  const items = useMemo(() => {
    if (!data) return [];
    // What it sent and the record has not yet, where the record will draw it (withPendingSends).
    const at = Date.now();
    const away = data.runner?.connected === false;
    return withPendingSends(pageItems(data.entries, data.runs, at, data.settings, away), settledSends(sends.filter((send) => send.task === data.task), data.entries), at, data.runs, data.settings, away);
  }, [data, sends, slowClock]);
  const busy = items.some((item) => item.kind === "work" && item.working) || (data ? working(data.entries, data.runs) : false);
  // A turn's row shows only while it works; once it has ended, how long it worked is under its
  // posts, with their time (Peter, 2026-12-05; on hover, folding its steps out, 2026-12-08).
  // How far the user has read, and where New stands (newLineAt): held for as long as they are here.
  const front = useInFront();
  const today = useToday(front);
  const read = useRef<Seen | undefined>(undefined);
  const newLine = useRef<string | null | undefined>(null);
  newLine.current = newLineAt(newLine.current, { items, seen: data?.seen, mine: read.current, front });
  const newID = newLine.current;
  const { shownItems, workedFor } = useMemo(() => ({ shownItems: seenItems(items), workedFor: workedForPosts(items) }), [items]);
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [busy]);
  // A post that names a task shows that thread's chip, by its title, as the view's own pages do.
  useEffect(() => {
    if (!data) return;
    useCoordination.setState({
      programName: data.project,
      // With its state, so its chip has the mark the view's chips have (a failed one red).
      // With the pane its subagent runs in now, so a pane id in a post stands for its thread.
      threads: (data.threads ?? []).map((thread) => ({ task: thread.task, title: thread.title, ...(thread.pane ? { pane: thread.pane } : {}), ...(thread.state ? { threadState: thread.state === "failed" ? "dead" : thread.state } : {}) })),
    });
  }, [data?.project, data?.threads]);
  // The pane's tab is named after the page: the thread's title, or the project's.
  useEffect(() => {
    if (data) document.title = data.task ? data.title ?? data.task : data.project;
  }, [data?.task, data?.title, data?.project]);
  // A conversation's scroll: at the newest when it opens, and kept there as things arrive while the
  // user is there; where they scrolled to, it stays. What arrives after the page opened eases in.
  const scrollRef = useRef<HTMLDivElement>(null);
  const atEnd = pageFollow;
  const seen = useRef<Set<string> | null>(null);
  const arrived = useMemo(() => {
    const fresh = freshItems(items, seen.current);
    if (items.length) seen.current = new Set([...(seen.current ?? []), ...items.map((item) => item.id)]);
    return fresh;
  }, [items]);
  // A long record's older entries come as the user scrolls up (cursor paging): drawn above once
  // the scroll rests, with what the user sees kept where it is (the anchor).
  const firstID = shownItems[0]?.id ?? null;
  const [drawFrom, setDrawFrom] = useState<string | null>(null);
  const drawn = useMemo(() => drawnItems(shownItems, drawFrom), [shownItems, drawFrom]);
  const lined = useMemo(() => withLines(drawn, newID), [drawn, newID]);
  const readTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** What has been in view for a moment is read: the lowest entry on the page is told to the record. */
  const markRead = () => {
    clearTimeout(readTimer.current);
    if (!front || !data || data.seen === undefined) return;
    readTimer.current = setTimeout(() => {
      const col = colRef.current, dock = mainRef.current?.querySelector(".dock");
      if (!col || !isInFront()) return;
      const bottom = dock?.getBoundingClientRect().top ?? window.innerHeight;
      const entries = new Map(data.entries.map((entry) => [entry.id, entry.at]));
      for (let row = col.lastElementChild; row; row = row.previousElementSibling) {
        const entry = (row as HTMLElement).dataset.id ?? "", at = entries.get(entry);
        if (!at || row.getBoundingClientRect().top >= bottom) continue;
        const shown = { entry, at }, before = furthest(data.seen, read.current);
        if (furthest(before, shown) !== shown || before?.entry === entry) return;
        read.current = shown;
        act({ action: "seen", task: data.task, entry });
        return;
      }
    }, READ_AFTER_MS);
  };
  const markReadRef = useRef(markRead);
  markReadRef.current = markRead;
  useEffect(() => { markReadRef.current(); }, [drawn, front, data?.seen]);
  useEffect(() => () => clearTimeout(readTimer.current), []);
  const restTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const drawEarlier = () => {
    clearTimeout(restTimer.current);
    restTimer.current = setTimeout(() => { rememberAnchor(); setDrawFrom(firstIDRef.current); }, 160);
  };
  const firstIDRef = useRef(firstID);
  firstIDRef.current = firstID;
  useEffect(() => {
    if (drawFrom === null) { setDrawFrom(firstID); return; }
    if (firstID !== drawFrom) drawEarlier();
  }, [firstID]);
  useEffect(() => () => clearTimeout(restTimer.current), []);
  const cameTo = record ? readingAt.get(record)?.row : undefined;
  const anchor = useRef<{ id: string; top: number; scrollTop: number } | null>(cameTo ? { ...cameTo, scrollTop: 0 } : null);
  useEffect(() => {
    if (!record) return;
    return onLeaving(() => {
      rememberAnchor();
      const row = anchor.current;
      readingAt.set(record, { atEnd: atEnd.atEnd || !row, ...(row ? { row: { id: row.id, top: row.top } } : {}) });
    });
  }, [record]);
  // Following stops the moment the user moves up and starts again at the very end
  // (followsAfterScroll).
  const lastTop = useRef(0);
  const lastHeight = useRef(0);
  const touched = useRef(false);
  const handledAt = useHandledAt();
  const onTouch = (event: React.TouchEvent) => fingerDown(event, (down) => {
    touched.current = atEnd.touched = down;
    if (!down) followEnd();
  });
  const onScroll = () => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    markRead();
    // Older entries wait to be drawn until the scroll rests; near the top they are drawn at once.
    rememberAnchor();
    if (firstIDRef.current !== drawFrom) {
      if (scroll.scrollTop < 120) { clearTimeout(restTimer.current); setDrawFrom(firstIDRef.current); } else drawEarlier();
    }
    const resized = scroll.scrollHeight !== lastHeight.current;
    lastHeight.current = scroll.scrollHeight;
    const byItself = !touched.current && !byHand(handledAt.current);
    if ((resized || byItself) && atEnd.atEnd) followEnd();
    const cameBack = isPastEnd(scroll, lastTop.current);
    atEnd.atEnd = followsAfterScroll(atEnd.atEnd, scroll, lastTop.current, resized || byItself, touched.current);
    // Back from past the end: what came meanwhile is followed now, at once (glidesToEnd).
    if (cameBack && !touched.current) followEnd({ still: true });
    if (atEnd.atEnd) placesMoved(scroll); else placesLost(scroll);
    lastTop.current = scroll.scrollTop;
  };
  const onUserScroll = (event: React.WheelEvent | React.KeyboardEvent) => {
    if ("deltaY" in event && event.deltaY < 0) atEnd.atEnd = false;
    if ("key" in event && ["ArrowUp", "PageUp", "Home"].includes(event.key)) atEnd.atEnd = false;
  };
  /** The first row the user sees and where it is, so rows drawn above it leave it in place. */
  const rememberAnchor = () => {
    const scroll = scrollRef.current;
    const col = colRef.current;
    if (!scroll || !col || atEnd.atEnd) { anchor.current = null; return; }
    // On every scroll, so a halving search: the rows are in order down the page.
    const top = scroll.getBoundingClientRect().top;
    const rows = col.querySelectorAll<HTMLElement>(":scope > .record-item:not(.leaving, .kind-line)");
    let low = 0;
    let high = rows.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (rows[middle].getBoundingClientRect().bottom > top) high = middle; else low = middle + 1;
    }
    const row = rows[low];
    anchor.current = row ? { id: row.dataset.id ?? "", top: placeTop(row) - top, scrollTop: scroll.scrollTop } : null;
  };
  const keepAnchor = () => {
    const scroll = scrollRef.current;
    const col = colRef.current;
    const held = anchor.current;
    if (!scroll || !col || !held || atEnd.atEnd) return;
    const row = col.querySelector<HTMLElement>(`:scope > .record-item:not(.leaving)[data-id="${CSS.escape(held.id)}"]`);
    if (!row) return;
    // Where the row would be had only the scroll moved since (a scroll not yet heard counts too).
    // A page that got too short for where the scroll was moved it to its new end: nobody scrolled.
    const end = scroll.scrollHeight - scroll.clientHeight;
    const scrolled = held.scrollTop > end && scroll.scrollTop >= end - 1 ? 0 : scroll.scrollTop - held.scrollTop;
    const expected = held.top - scrolled;
    const moved = placeTop(row) - scroll.getBoundingClientRect().top - expected;
    if (Math.abs(moved) >= 0.5) {
      // By how far, not to where: the page's own word of the scroll is a frame old while it glides
      // after a finger, and set to that the lines stepped back for a frame.
      scroll.scrollBy({ top: moved, behavior: "instant" });
      lastTop.current = scroll.scrollTop;
    }
    rememberAnchor();
  };
  const mainRef = useRef<HTMLDivElement>(null);
  const keepDockSpace = () => {
    const dock = mainRef.current?.querySelector<HTMLElement>(".dock");
    if (dock) mainRef.current?.style.setProperty("--dock-space", `${Math.round(dock.getBoundingClientRect().height + 18)}px`);
  };
  // The room a failure's box had stays when it becomes a line (end-room.ts); before the follow below.
  const colRef = useRef<HTMLDivElement>(null);
  const room = useRef<{ was: number; width: number; boxes: Set<string>; held?: number }>({ was: 0, width: 0, boxes: new Set() });
  const keepRoom = (): void => {
    const col = colRef.current;
    if (!col) return;
    const { was, boxes, held, width } = room.current;
    const failures = drawn.flatMap((item) => (item.kind === "failure" ? [item] : []));
    const now = col.getBoundingClientRect().width;
    // At another width its rows have other heights: what was kept says nothing of them.
    const keep = now === width ? endRoom(held, { was, boxes, past: failures.filter((item) => item.past).map((item) => item.id), filled: filledHeight(col) }) : undefined;
    if (keep !== held) col.style.minHeight = keep === undefined ? "" : `${keep}px`;
    room.current = { was: col.getBoundingClientRect().height, width: now, boxes: new Set(failures.filter((item) => !item.past).map((item) => item.id)), ...(keep !== undefined ? { held: keep } : {}) };
  };
  const keepRoomRef = useRef(keepRoom);
  keepRoomRef.current = keepRoom;
  useLayoutEffect(keepRoom, [drawn]);
  useLayoutEffect(keepAnchor, [drawn]);
  // The field may have changed with them (a sent line leaves it a line lower): its room is set
  // first, or the page moved down by that line and then up by the message.
  // A message just sent never lets what is above it sink (sentRoom): as it comes, and as it is
  // measured and laid out right after.
  const sentAt = useRef(-Infinity);
  const keepSentRoom = (): void => {
    const col = colRef.current;
    const scroll = scrollRef.current;
    const held = col && scroll && atEnd.atEnd ? sentRoom(scroll, col) : undefined;
    if (!col || held === undefined) return;
    col.style.minHeight = `${held}px`;
    room.current = { ...room.current, was: held, held };
  };
  useLayoutEffect(() => {
    keepDockSpace();
    if (items.some((item) => item.kind === "you" && arrived.has(item.id))) sentAt.current = performance.now();
    if (items.findLast((item) => item.kind !== "work")?.kind === "you") keepSentRoom();
  }, [items, data?.steps]);
  // What is new and longer than the page is read from its start: it opens with New a third down. Not
  // where the user comes back to a place they were reading at.
  const opened = useRef(Boolean(cameTo));
  useLayoutEffect(() => {
    const scroll = scrollRef.current, col = colRef.current;
    if (opened.current || !scroll || !col || data?.seen === undefined) return;
    opened.current = true;
    const line = col.querySelector<HTMLElement>(":scope > .record-item.is-new");
    const dock = mainRef.current?.querySelector(".dock")?.getBoundingClientRect().height ?? 0;
    if (!line || col.lastElementChild!.getBoundingClientRect().bottom - line.getBoundingClientRect().top <= scroll.clientHeight - dock - coveredTop()) return;
    atEnd.atEnd = false;
    scroll.scrollTop += line.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientHeight / 3;
    lastTop.current = scroll.scrollTop;
    rememberAnchor();
  });
  // After every draw: a row drawn again (Working counts its seconds) is a little lower for a
  // moment, and the browser moves the scroll up by that and leaves it there.
  useLayoutEffect(() => followEnd());
  const prepared = usePagePrepared(data);
  const hasData = Boolean(data) && prepared;
  // It also follows its end when it settles without a new render: right after it opens its rows
  // lay out once more, and it shrank under the reader and stopped a little above its end with
  // following off (Peter, 2026-12-06: opening a thread beside the coordinator jumped).
  useLayoutEffect(() => {
    const col = colRef.current;
    const scroll = scrollRef.current;
    if (!col || !scroll) return;
    const observer = new ResizeObserver(() => {
      keepRoomRef.current();
      // Read away from the end, what grows or shrinks above leaves what the user reads in place.
      if (!atEnd.atEnd) { keepAnchor(); return; }
      if (performance.now() - sentAt.current < SENT_SETTLES_MS) keepSentRoom();
      followEnd();
      lastTop.current = scroll.scrollTop;
    });
    observer.observe(col);
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [hasData]);
  // What the agent wrote while its turn ran fades and folds away as its post takes its place,
  // never popping out (said-leaving.ts).
  useLayoutEffect(() => {
    const col = colRef.current;
    return col ? watchSaidLeaving(col) : undefined;
  }, [hasData]);
  // The field and the steps above it take the room they need at the bottom: the conversation
  // ends above them, never under them (Peter, 2026-12-03), as the ACP view measures its dock.
  useLayoutEffect(() => {
    const dock = mainRef.current?.querySelector<HTMLElement>(".dock");
    if (!dock) return;
    const apply = () => {
      keepDockSpace();
      // As the field opens or closes the lines over it glide; as it grows under what is written they
      // are at their place at once.
      followEnd({ still: !fieldTurns() });
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(dock);
    return () => observer.disconnect();
  }, [hasData]);
  // The page opens at once from what the app has: blank only until its first record arrives
  // and it is prepared to show whole.
  if (!data || !prepared) return <Waiting />;
  return (
    <div className="view record-page" data-acp-ready="true" data-attention={data.state}>
      <div className="main" ref={mainRef}>
        {isHub ? <RecordBar data={data} /> : !PHONE && <TopLine data={data} threads={threads} />}
        <div className="scroll-wrap"><div className="scroll under-dock" ref={scrollRef} onScroll={onScroll} onWheel={onUserScroll} onKeyDown={onUserScroll} onTouchStart={onTouch}><div className="col" ref={colRef}>
          {data.more ? <EarlierEntries scrollRef={scrollRef} count={data.entries.length} /> : data.task && (data.brief || data.report) && <ThreadHead data={data} />}
          {!data.more && data.runner?.folder && <p className="record-place">Works in <span className="record-place-folder">{data.runner.folder}</span> on {data.runner.name}</p>}
          <YouFoldContext.Provider value={youFolded}>{lined.map((item) => item.kind === "line"
            ? <div key={item.id} data-id={item.id} role="separator" className={`record-item kind-line${item.isNew ? " is-new" : ""}${arrived.has(item.over) ? " arrive" : ""}`}><span>{lineText(item, today)}</span></div>
            : (<Fragment key={item.id}>
            <div data-id={item.id} className={`record-item kind-${item.kind}${arrived.has(item.id) ? " arrive" : ""}`}><Item item={item} data={data} now={now} fresh={arrived.has(item.id)} worked={workedFor.get(item.id)} /></div>
          </Fragment>))}</YouFoldContext.Provider>
          <AppAsks data={data} />
        </div></div></div>
        <Field data={data} busy={busy} scroller={scrollRef} />
      </div>
    </div>
  );
}

function since(at: string, end?: string): string {
  const from = new Date(at);
  if (Number.isNaN(from.getTime())) return "";
  const until = end ? new Date(end) : null;
  const day = from.toLocaleDateString([], { month: "short", day: "numeric" });
  return `${day} ${clock(at)}${until ? `–${clock(end!)}` : ""}`;
}

/** "Subagents · <title>" (threads rework, step 4): every subagent of the thread or coordinator,
 *  newest first: its agent, running in green while live, why it started, and when. */
export function SubagentsApp() {
  const data = useRecordPage((state) => state.data);
  const notice = useRecordNotice((state) => state.text);
  const [showEarlier, setShowEarlier] = useState(false);
  useEffect(() => { document.title = "Agents"; }, []);
  if (!data) return isHub ? <HubOpening /> : <div className="view record-page" />;
  // One row per session; the ones running now first, the ended ones folded under Earlier (Peter,
  // 2026-12-04: they are history).
  const sessions = subagentSessions(data.runs);
  const running = sessions.filter((session) => session.running);
  const earlier = sessions.filter((session) => !session.running);
  const why = (session: { run: RecordPageData["runs"][number]; runs: number }) => `${subagentLine(session.run)}${session.runs > 1 ? ` · went on ${session.runs - 1} time${session.runs === 2 ? "" : "s"} after a rest` : ""}`;
  const row = ({ run, ...session }: { run: RecordPageData["runs"][number]; runs: number; running: boolean }) => (
    // A click opens the agent itself as a tab beside you, writable, the view it runs in (Peter,
    // 2026-12-04); one that ended goes on in its session. Closing the tab leaves it working.
    <div key={run.id} className="subagent-row" role="link" tabIndex={0}
      title="The agent itself, as a tab beside you; closing the tab leaves it working."
      {...agentClicks({ action: "open-agent", task: data.task, run: run.id })}
      onKeyDown={(event) => { if (event.key === "Enter") act({ action: "open-agent", task: data.task, run: run.id, gesture: event.altKey ? "tab" : "open" }); }}>
      <span className="subagent-agent"><AgentMark agent={run.agent} size={13} />{agentLabel(run.agent)}</span>
      {!run.endedAt && <span className="subagent-running">running</span>}
      <span className="subagent-why">{why({ run, ...session })}</span>
      <span className="subagent-when">{since(run.startedAt, run.endedAt)}</span>
    </div>
  );
  return (
    <div className="view record-page subagents-page" data-acp-ready="true">
      <div className="main">
        {isHub ? <HubBar project={data.project} thread={data.title} since={data.stale && clock(data.stale.since)} /> : <div className="crumb-bar record-top">
          <nav className="crumb" aria-label="Agents">
            {/* Its thread's or the coordinator's page (⌘[ goes back the way it came). */}
            <a className="crumb-link" href="#" onClick={(event) => { event.preventDefault(); act({ action: "record" }); }}>{data.task ? data.title ?? data.task : data.project}</a>
            <span className="crumb-sep" aria-hidden="true">›</span>
            <span className="crumb-here">Agents</span>
          </nav>
        </div>}
        <div className="scroll-wrap"><div className="scroll"><div className="col">
          {notice && <div className="note-line" role="status">{notice}</div>}
          {sessions.length === 0 && <p className="threads-empty">No agent has worked here yet. One starts when you write.</p>}
          {sessions.length > 0 && running.length === 0 && <p className="threads-empty">None is running. One starts when you write.</p>}
          {running.map(row)}
          {earlier.length > 0 && (
            <>
              <button type="button" className="crumb-link subagents-earlier" aria-expanded={showEarlier} onClick={() => setShowEarlier(!showEarlier)}>
                {showEarlier ? `Earlier (${earlier.length}) ‹` : `Earlier (${earlier.length}) ›`}
              </button>
              {showEarlier && earlier.map(row)}
            </>
          )}
        </div></div></div>
      </div>
    </div>
  );
}
