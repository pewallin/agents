// The page of a thread or of the coordinator, drawn from its record (record-page.ts): opens at once
// with what is stored, needs no agent, and never holds one. What the user does goes to the app
// (APP_HANDLERS.record), which runs the agents CLI for it (`agents send --from user`, `agents
// resolve`). Its look is the ACP view's: the same top line, bubbles, prose and field.
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { APP_HANDLERS, appHandler } from "./bridge";
import { useCoordination } from "./coordination";
import { agentLabel, failureText, pageItems, runAt, subagentsLabel, useRecordPage, working, type PageItem, type RecordPageData } from "./record-page";

const Markdown = lazy(() => import("./markdown"));

/** Asks the app to act for the user. */
export function act(body: Record<string, unknown>): void {
  appHandler(APP_HANDLERS.record)?.postMessage(body);
}

function minutes(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.round((ms % 3_600_000) / 60_000)}m`;
}

function clock(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Two overlapping rounded squares, then the count: the record's subagents (D7). */
function SubagentsIcon({ data }: { data: RecordPageData }) {
  const { count, title } = subagentsLabel(data.runs);
  return (
    <button type="button" className="page-icon subagents" title={title} aria-label={title}
      onClick={() => act({ action: "subagents", task: data.task })}>
      <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
        <rect x="1.5" y="3.5" width="7.5" height="7.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.2" />
        <rect x="5" y="1" width="7.5" height="7.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.2" />
      </svg>
      {/* The count's room is fixed: the icons never move. */}
      <span className="page-icon-count">{count}</span>
    </button>
  );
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

function TopLine({ data, threads }: { data: RecordPageData; threads?: number }) {
  return (
    <div className="crumb-bar record-top">
      <nav className="crumb" aria-label={data.task ? "Thread" : "Coordinator"}>
        {data.task ? (
          <>
            <a className="crumb-link" href="agents-coordinator:" title="Click: go to the coordinator · ⌥-click: as a tab">{data.project}</a>
            <span className="crumb-sep" aria-hidden="true">›</span>
            <a className="crumb-link" href="agents-thread:" title="Click: open Threads · ⌥-click: as a tab">Threads</a>
            <span className="crumb-sep" aria-hidden="true">›</span>
            <span className="crumb-here" title={data.task}>{data.title ?? data.task}</span>
          </>
        ) : (
          <>
            <span className="crumb-here">{data.project}</span>
            <span className="crumb-sep" aria-hidden="true">·</span>
            <a className="crumb-link" href="agents-thread:" title="Click: open Threads · ⌥-click: as a tab">Threads{threads ? ` ${threads}` : ""}</a>
            <span className="crumb-sep" aria-hidden="true">·</span>
            <a className="crumb-link" href="agents-notes:" title="Click: open the notes beside · ⌥-click: as a tab">Notes</a>
          </>
        )}
        {data.stale && <span className="crumb-stale">{data.stale.host} does not answer · {clock(data.stale.since)}</span>}
      </nav>
      <span className="page-icons">
        <SubagentsIcon data={data} />
        {data.task && <ResolveIcon data={data} />}
      </span>
    </div>
  );
}

function Brief({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`record-brief${open ? " open" : ""}`}>
      <div className="record-brief-text say">
        <Suspense fallback={<p className="plain">{text}</p>}><Markdown text={text} streaming={false} /></Suspense>
      </div>
      <button type="button" className="crumb-link" onClick={() => setOpen(!open)}>{open ? "Brief ‹" : "Brief ›"}</button>
    </div>
  );
}

function WorkLine({ item, now }: { item: Extract<PageItem, { kind: "work" }>; now: number }) {
  const started = Date.parse(item.startedAt);
  const text = item.working
    ? `Working ${minutes(now - started)}`
    : item.endedAt ? `Worked ${minutes(Date.parse(item.endedAt) - started)}` : "Worked";
  return <div className={`work-line${item.working ? " shim" : ""}`}><span className="txt">{text}</span></div>;
}

/** A post's footer: ✓ time, "edited"; right-click › Show in Subagent opens the transcript there. */
function PostFoot({ item, data }: { item: Extract<PageItem, { kind: "post" }>; data: RecordPageData }) {
  const [menu, setMenu] = useState(false);
  const run = runAt(data.runs, item.at);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(false);
    window.addEventListener("click", close);
    window.addEventListener("blur", close);
    return () => { window.removeEventListener("click", close); window.removeEventListener("blur", close); };
  }, [menu]);
  return (
    <div className="post-foot" onContextMenu={(event) => { if (!run) return; event.preventDefault(); setMenu(true); }}>
      ✓ {clock(item.at)}{item.edited ? " · edited" : ""}
      {menu && run && (
        <div className="post-menu" role="menu">
          <button type="button" role="menuitem" onClick={() => { setMenu(false); act({ action: "transcript", task: data.task, run, at: item.at }); }}>Show in Subagent</button>
        </div>
      )}
    </div>
  );
}

function Item({ item, data, now }: { item: PageItem; data: RecordPageData; now: number }) {
  switch (item.kind) {
    case "you":
      return <div className="you" title={clock(item.at)}>{item.text}</div>;
    case "post":
      return (
        <div className="say record-post">
          <Suspense fallback={<p className="plain">{item.text}</p>}><Markdown text={item.text} streaming={false} /></Suspense>
          <PostFoot item={item} data={data} />
        </div>
      );
    case "work":
      return <WorkLine item={item} now={now} />;
    case "event":
      return <div className="event"><span className="what">{item.text}</span></div>;
    case "card":
      return (
        <div className="record-card" role="group" aria-label="Waits for you">
          <div className="record-card-text">{item.text}</div>
          {item.options && item.options.length > 0 && (
            <div className="record-card-options">
              {item.options.map((option) => (
                <button type="button" key={option} className="pbtn" onClick={() => act({ action: "send", task: data.task, text: option })}>{option}</button>
              ))}
            </div>
          )}
          {item.terminal && item.run && (
            <div className="record-card-options">
              <button type="button" className="pbtn" onClick={() => act({ action: "open-terminal", task: data.task, run: item.run })}>Open Terminal</button>
            </div>
          )}
        </div>
      );
    case "failure":
      return (
        <div className="record-failure" role="alert">
          <div className="record-failure-text">{failureText(item)}</div>
          <div className="record-failure-actions">
            <button type="button" className="pbtn" onClick={() => act({ action: "send", task: data.task, text: "Continue where you stopped." })}>Continue</button>
            <button type="button" className="pbtn quiet" onClick={() => act({ action: "subagents", task: data.task })}>Subagents</button>
          </div>
        </div>
      );
  }
}

function Steps({ steps }: { steps: { steps: string[]; done: number } }) {
  return (
    <ol className="record-steps">
      {steps.steps.map((step, index) => (
        <li key={index} className={index < steps.done ? "done" : index === steps.done ? "now" : ""}>{step}</li>
      ))}
    </ol>
  );
}

function Field({ data, busy }: { data: RecordPageData; busy: boolean }) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  const send = (steer: boolean) => {
    const value = text.trim();
    if (!value) return;
    act({ action: "send", task: data.task, text: value, ...(steer ? { steer: true } : {}) });
    setText("");
  };
  return (
    <div className="dock"><div className="inner">
      {data.steps && data.steps.steps.length > 0 && <Steps steps={data.steps} />}
      <div className="box">
        <textarea ref={ref} className="input" rows={1} value={text} placeholder={data.task ? "Write to the thread" : "Write to the coordinator"}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send(event.altKey);
            }
          }} />
        {busy && text.trim() && <div className="row"><span>Sends when the turn ends · ⌥⏎ steers</span></div>}
      </div>
    </div></div>
  );
}

/** A page from a record. `threads` is how many open threads the coordinator's top line counts. */
export function RecordApp({ threads }: { threads?: number }) {
  const data = useRecordPage((state) => state.data);
  const [now, setNow] = useState(() => Date.now());
  const items = useMemo(() => (data ? pageItems(data.entries, data.runs) : []), [data]);
  const busy = data ? working(data.entries) : false;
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
      threads: (data.threads ?? []).map((thread) => ({ task: thread.task, title: thread.title })),
    });
  }, [data?.project, data?.threads]);
  // The pane's tab is named after the page: the thread's title, or the project's.
  useEffect(() => {
    if (data) document.title = data.task ? data.title ?? data.task : data.project;
  }, [data?.task, data?.title, data?.project]);
  // The page opens at once from what the app has: blank only until its first record arrives.
  if (!data) return <div className="view record-page" />;
  return (
    <div className="view record-page" data-acp-ready="true" data-attention={data.state}>
      <div className="main">
        <TopLine data={data} threads={threads} />
        <div className="scroll-wrap"><div className="scroll"><div className="col">
          {data.brief && <Brief text={data.brief} />}
          {items.map((item) => <Item key={item.id} item={item} data={data} now={now} />)}
        </div></div></div>
        <Field data={data} busy={busy} />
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
  useEffect(() => { document.title = "Subagents"; }, []);
  if (!data) return <div className="view record-page" />;
  const runs = [...data.runs].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const why = (run: RecordPageData["runs"][number]) =>
    run.start === "replaced" ? `Replaced${run.why ? `: ${run.why}` : ""}` : run.start === "continued" ? "Continued from the one before" : run.why ? `Fresh: ${run.why}` : "Fresh";
  return (
    <div className="view record-page subagents-page" data-acp-ready="true">
      <div className="main">
        <div className="crumb-bar record-top">
          <nav className="crumb" aria-label="Subagents">
            {/* Its thread's or the coordinator's page (⌘[ goes back the way it came). */}
            <a className="crumb-link" href="#" onClick={(event) => { event.preventDefault(); act({ action: "record" }); }}>{data.task ? data.title ?? data.task : data.project}</a>
            <span className="crumb-sep" aria-hidden="true">›</span>
            <span className="crumb-here">Subagents</span>
          </nav>
        </div>
        <div className="scroll-wrap"><div className="scroll"><div className="col">
          {runs.length === 0 && <p className="threads-empty">No subagent has worked here yet. One starts when you write.</p>}
          {runs.map((run) => (
            // A click opens its transcript in the same pane; Open Terminal shows a running one's
            // terminal as a tab beside you (its window stays in the agents' home).
            <div key={run.id} className="subagent-row" role="link" tabIndex={0}
              onClick={() => act({ action: "transcript", task: data.task, run: run.id })}
              onKeyDown={(event) => { if (event.key === "Enter") act({ action: "transcript", task: data.task, run: run.id }); }}>
              <span className="subagent-agent">{agentLabel(run.agent)}</span>
              {!run.endedAt && <span className="subagent-running">running</span>}
              <span className="subagent-why">{why(run)}</span>
              <span className="subagent-when">{since(run.startedAt, run.endedAt)}</span>
              {!run.endedAt && (
                <button type="button" className="pbtn quiet subagent-terminal"
                  onClick={(event) => { event.stopPropagation(); act({ action: "open-terminal", task: data.task, run: run.id }); }}>Open Terminal</button>
              )}
            </div>
          ))}
        </div></div></div>
      </div>
    </div>
  );
}
