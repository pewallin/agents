// Coordinators and workers as the view shows them: a wake-up as an event row with chips for the
// workers and the message, a worker's brief as the coordinator's (folded), the coordination
// commands an agent runs as event rows, and a line at the top of a worker's view naming its
// coordinator and thread. A coordinator's workers are its threads, listed in the app.
import { createContext, lazy, Suspense, useContext, useEffect, useState, type ReactNode } from "react";
import { Chip, ChipHostContext, NamedChip, StateMark } from "./chips";
import { useRecordPage } from "./record-page";
import { type AgentEvent, briefBody, describeAgentEvent, messageFileText, threadMark, threadNamed, threadsIn, useCoordination, userWordsIn, workerNamed, workerTitle } from "./coordination";

const Markdown = lazy(() => import("./markdown"));

function Spark() {
  return <svg className="spark" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1.5v9M1.5 6h9M2.8 2.8l6.4 6.4M9.2 2.8l-6.4 6.4" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" /></svg>;
}

/** In Agents Next, a link to a thread of this pane's coordination: the app shows it among the
 *  coordinator's threads in Conversations (`agents-thread:` with no task: the pane's own). */
export function threadHref(task?: string): string {
  return `agents-thread:${task ? encodeURIComponent(task) : ""}`;
}

/** A worker as a chip: its thread's title, its pane's status mark; a click shows its pane. A
 *  worker whose pane is gone links to its thread instead, its task in the tooltip. */
export function WorkerChip({ task, pane }: { task: string; pane?: string }) {
  const coordination = useCoordination();
  const about = useContext(AboutThread);
  const worker = workerNamed(coordination, task);
  // A pane a worker no longer has (closed, or its number reused) shows no pane: the thread.
  const id = worker?.pane ?? (coordination.workers.length === 0 && coordination.role !== "coordinator" ? pane : undefined);
  const label = workerTitle(coordination, task);
  if (task === about) return <>{label}</>;
  if (!id) {
    // Its thread's mark, from the one state the app gives every view (Thread links, L6).
    const state = threadNamed(coordination, task)?.threadState;
    return (
      <a className="chip thread" href={threadHref(task)} title={label === task ? "Open the thread" : `${label}\n${task} · Open the thread`}>
        {state && <StateMark state={threadMark(state)} />}
        <span className="nm">{label}</span>
      </a>
    );
  }
  return <Chip target={{ kind: "pane", id, state: worker?.status }} label={label} />;
}

/** The thread a post is about, which the line over it links: the post's own words are no second link to it. */
export const AboutThread = createContext<string | undefined>(undefined);

/** The thread a message in the project's chat is about, over it: a curve and the thread's name, which
 *  opens it (Peter, 2026-12-31, D7). `waits`: its question waits on the user; `says`: in one line. */
export function ThreadLine({ task, title, waits, says }: { task: string; title?: string; waits?: boolean; says?: string }) {
  const coordination = useCoordination();
  // Its name today, when it has another since.
  const name = threadNamed(coordination, task)?.title || title || task;
  return (
    <a className="thread-line" href={threadHref(task)} title={`${name} · Open the thread`}>
      <svg viewBox="0 0 16 14" aria-hidden="true"><path d="M2 13V9a5 5 0 0 1 5-5h8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>
      {waits && <span className="thread-line-dot" aria-label="Waits for you" />}
      <span className="nm">{name}</span>{says && <span className="says">{says}</span>}
    </a>
  );
}

/** "Worker ios-tests is done; Worker ui is blocked" with the workers as chips. */
function SummaryWithWorkers({ summary }: { summary: string }) {
  const named = threadsIn(summary);
  if (named.length === 0) return <>{summary}</>;
  const parts: ReactNode[] = [];
  let rest = summary;
  for (const { words, task } of named) {
    const at = rest.indexOf(words);
    if (at < 0) continue;
    parts.push(rest.slice(0, at), <WorkerChip key={`${task}-${parts.length}`} task={task} />);
    rest = rest.slice(at + words.length);
  }
  parts.push(rest);
  return <>{parts}</>;
}

/** A wake-up or message from the coordination (an `<agents-event>` line): one quiet row, not your words. A
 *  click on it shows the message in place (a coordinator's start: its role and first steps); the
 *  chip opens the file. Read only once opened: a coordinator's view holds many of these. */
export function DeliveryRow({ summary, file, at, line = false }: { summary: string; file?: string; at?: number; line?: boolean }) {
  const [open, setOpen] = useState(false);
  const raw = useProgramText(open && file ? file : null);
  const text = typeof raw === "string" ? messageFileText(raw) : raw;
  const title = at ? new Date(at).toLocaleString() : undefined;
  if (!file) {
    return (
      <div className={`event delivery system-line${line ? " line" : ""}`} title={title}>
        <Spark />
        <span className="what"><SummaryWithWorkers summary={summary} /></span>
      </div>
    );
  }
  const toggle = (event: React.MouseEvent | React.KeyboardEvent) => {
    if ((event.target as HTMLElement).closest(".chip") || window.getSelection()?.toString()) return;
    setOpen(!open);
  };
  return (
    <div className={`brief${open ? " open" : ""}`}>
      <div className="event can-open system-line" title={title} role="button" tabIndex={0} aria-expanded={open}
        onClick={toggle} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggle(event); } }}>
        <Spark />
        <span className="what"><SummaryWithWorkers summary={summary} /></span>
        <NamedChip name={file} label="message" fallback={<span className="dim">message</span>} />
        <svg className="chev" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
      </div>
      {open && text && (
        <div className="brief-body">
          <Suspense fallback={<p className="plain">{text}</p>}><Markdown text={text} streaming={false} /></Suspense>
        </div>
      )}
      {open && text === null && <p className="plain brief-body dim">The message is no longer there.</p>}
    </div>
  );
}

/** What started a thread's session: its brief, folded (Peter, 2026-12-04: "Your start  message"
 *  read broken and opened on nothing). The brief from its page's record where there is one, else
 *  the start's message file; a row with nothing to open is only its line. */
export function StartRow({ file, at }: { file?: string; at?: number }) {
  const recordBrief = useRecordPage((state) => state.data?.brief);
  const [open, setOpen] = useState(false);
  const raw = useProgramText(!recordBrief && open && file ? file : null);
  const text = recordBrief ?? (typeof raw === "string" ? messageFileText(raw) : undefined);
  const title = at ? new Date(at).toLocaleString() : undefined;
  const canOpen = Boolean(recordBrief || file);
  return (
    <div className={`brief${open ? " open" : ""}`}>
      <div className={`event system-line${canOpen ? " can-open" : ""}`} title={title} role={canOpen ? "button" : undefined} tabIndex={canOpen ? 0 : undefined} aria-expanded={canOpen ? open : undefined}
        onClick={() => canOpen && setOpen(!open)} onKeyDown={(event) => { if (canOpen && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); setOpen(!open); } }}>
        <Spark />
        <span className="what">Started on its brief</span>
        {canOpen && <svg className="chev" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>}
      </div>
      {open && text && (
        <div className="brief-body">
          <Suspense fallback={<p className="plain">{text}</p>}><Markdown text={text} streaming={false} /></Suspense>
        </div>
      )}
      {open && !text && raw === null && <p className="plain brief-body dim">The brief is no longer there.</p>}
    </div>
  );
}

/** The user's own words a message file holds (an envelope from="user"): the message without
 *  the line the CLI put before it ("From the user: …"); the summary until the file is read. */
export function useUserWords(file: string | undefined, summary: string): string {
  const raw = useProgramText(file ?? null);
  if (typeof raw !== "string") return summary;
  return userWordsIn(raw) || summary;
}

/** The text of a file the coordination wrote (a brief, a report), read through the view's host. */
function useProgramText(path: string | null): string | null | undefined {
  const host = useContext(ChipHostContext);
  const [text, setText] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (!path || !host) return;
    let live = true;
    host.hostJson<{ text: string }>(`/api/text?path=${encodeURIComponent(path)}`).then((value) => { if (live) setText(value.text); }, () => { if (live) setText(null); });
    return () => { live = false; };
  }, [path, host]);
  return text;
}

/** A worker's first prompt, as the brief its coordinator wrote: one row, folded; a click on it
 *  shows the brief. */
export function BriefRow({ task, brief, prompt, respawn }: { task: string; brief: string; prompt: string; respawn: boolean }) {
  const coordinator = useCoordination((state) => state.coordinator);
  const text = useProgramText(brief);
  const [open, setOpen] = useState(false);
  // The brief file starts with its title and where it came from; the brief itself is under "## Brief".
  // The ROLE line says what the row says already.
  const body = text ? briefBody(text) || null : null;
  const canOpen = Boolean(body) || (text === null && Boolean(prompt));
  const toggle = (event: React.MouseEvent | React.KeyboardEvent) => {
    // The chips in the row open what they name.
    if ((event.target as HTMLElement).closest(".chip") || window.getSelection()?.toString()) return;
    if (canOpen) setOpen(!open);
  };
  return (
    <div className={`brief${open ? " open" : ""}`}>
      <div className={`event${canOpen ? " can-open" : ""}`} role={canOpen ? "button" : undefined} tabIndex={canOpen ? 0 : undefined} aria-expanded={canOpen ? open : undefined}
        onClick={toggle} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggle(event); } }}>
        <Spark />
        <span className="what">
          {respawn ? "Taken over from an earlier worker: " : "Brief from the coordinator"}
          {coordinator && <> <Chip target={{ kind: "pane", id: coordinator.pane, state: coordinator.status }} label={coordinator.title ?? coordinator.pane} /></>}
          {" · "}<WorkerChip task={task} />
          {" "}<NamedChip name={brief} label="brief" fallback={<span />} />
        </span>
        {canOpen && <svg className="chev" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>}
      </div>
      {open && body && (
        <div className="brief-body">
          <Suspense fallback={<p className="plain">{body}</p>}><Markdown text={body} streaming={false} /></Suspense>
        </div>
      )}
      {open && !body && text === null && <p className="plain brief-body">{prompt}</p>}
    </div>
  );
}

/** An agent's coordination command (spawn, send, report, close) as an event row. */
export function AgentEventLine({ event, failed }: { event: AgentEvent; failed: boolean }) {
  const task = event.kind === "spawn" || event.kind === "send" ? event.task : undefined;
  return (
    <div className={`event agent-event${failed ? " failed" : ""}`}>
      <Spark />
      <span className="what">
        {event.kind === "spawn" && task
          ? <>Started worker <WorkerChip task={task} pane={event.pane} />{event.agent ? ` (${event.agent})` : ""}{event.pane ? <> in <Chip target={{ kind: "pane", id: event.pane }} /></> : null}</>
          : event.kind === "send" && task
            ? <>{event.steer ? "Steered" : "Sent a message to"} <WorkerChip task={task} /></>
            : event.kind === "close" && event.tasks.length
              ? <>Closed {event.tasks.map((name, index) => <span key={name}>{index > 0 ? ", " : ""}<WorkerChip task={name} /></span>)}</>
              : describeAgentEvent(event)}
        {event.kind === "report" && event.line && <span className="dim"> · {event.line}</span>}
        {failed && <span className="del"> · failed</span>}
      </span>
    </div>
  );
}
