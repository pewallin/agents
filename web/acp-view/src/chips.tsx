// Everything the agent names becomes a chip: a file (with this turn's +/− when it changed), an
// image, a pane, a link, a bead, a commit. A chip peeks on hover (a small glass card after
// ~320 ms) and opens on click: beside the pane in Agents Next, with ⌥ in the editor or the
// default browser. Names are resolved by the pane's host, which reads only inside the pane's
// directory (src/acp-peek.ts); what is not found stays plain code.
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { diffLines } from "diff";
import { threadInPane, threadMark, threadNamed, useCoordination, workerInPane, workerNamed, workerState, type CoordinationPane, type WorkerState } from "./coordination";
import { WorkerChip } from "./coordination-view";
import type { FileChange } from "./turns";
import type { SentAttachment } from "./session-state";
import { shownAttachments } from "./attachments";
import { APP_HANDLERS, appHandler, THUMBNAIL_SCHEME } from "./bridge";
import { usePageVisible } from "./visibility";
import { linkedPath, looksLikePath, pathTokens } from "./paths";
import { PULL_REQUEST } from "./pull-requests";
import { keyNames } from "./keys";
import { isHub } from "./hub-client";
import { PHONE, phoneHref } from "./phone";
import { HOST_BACK } from "./record-host-client";

export type ChipTarget =
  | { kind: "file" | "image" | "dir"; path: string; rel: string; line?: number }
  | { kind: "pane"; id: string; state?: string }
  | { kind: "url"; url: string }
  | { kind: "ticket"; id: string; url: string }
  | { kind: "bead"; id: string; title: string; status: string }
  | { kind: "commit"; sha: string; short: string; subject: string };

/** What a chip needs of the view: the host's address book and how to open things. */
export interface ChipHost {
  cwd: string;
  /** On the Mac or the phone in Agents Next, which draws the files' pictures (thumbnailURL). */
  inApp: boolean;
  /** GET (or POST with a body) to the pane's host, with the pane's token. */
  hostJson: <T>(path: string, body?: unknown) => Promise<T>;
  /** A URL of the host's own that a plain <img> may load (the token rides in the query). */
  rawURL: (path: string) => string;
  /** The folders the agent worked in (workFolders): a relative name is looked up in their
   *  repositories too. */
  near?: () => string[];
  /** `alternate`: ⌥ was held (the editor, the default browser); `command`: ⌘ was, which does
   *  what a ⌘-click on the same link does in a terminal. */
  open: (target: ChipTarget, options: { alternate: boolean; command?: boolean; change?: FileChange }) => void;
}

export const ChipHostContext = createContext<ChipHost | null>(null);
/** The changes of the turn a chip is in: a changed file's chip shows its +/− and its hunks. */
export const TurnChangesContext = createContext<FileChange[]>([]);

// --- resolving names, batched ------------------------------------------------------------------

type Resolution = ChipTarget | null;
const resolved = new Map<string, Resolution>();
/** A name that named nothing, with the folders it was looked up in: asked again once the agent
 *  has worked somewhere new. */
const missed = new Map<string, string>();
const waiting = new Map<string, Array<(value: Resolution) => void>>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let currentHost: ChipHost | null = null;

/** How many names a host answers at a time (resolveNames). */
const NAMES_AT_A_TIME = 200;

function flush() {
  flushTimer = undefined;
  const host = currentHost;
  const all = [...waiting.keys()];
  if (host) for (let from = 0; from < all.length; from += NAMES_AT_A_TIME) ask(host, all.slice(from, from + NAMES_AT_A_TIME));
}

function ask(host: ChipHost, names: string[]) {
  const callbacks = new Map(names.map((name) => [name, waiting.get(name)!]));
  for (const name of names) waiting.delete(name);
  const near = host.near?.() ?? [];
  host.hostJson<{ resolved: Record<string, Resolution> }>("/api/resolve", { names, near })
    .then((value) => value.resolved ?? {}, () => ({}) as Record<string, Resolution>)
    // What the host does not know (or a host too old to say) the app may: it resolves names by
    // the terminal's rules, the coordinators' program folders included.
    .then(async (found) => {
      const unknown = names.filter((name) => !found[name]);
      if (unknown.length > 0) {
        const fromApp = await askApp(unknown);
        for (const name of unknown) if (fromApp[name]) found[name] = fromApp[name];
      }
      return found;
    })
    .then((found) => {
      for (const name of names) {
        const result = found[name] ?? null;
        if (result) resolved.set(name, result);
        else missed.set(name, near.join("\n"));
        for (const callback of callbacks.get(name) ?? []) callback(result);
      }
    });
}

/** The app's answer for names (Agents Next only): {} anywhere else, or when it does not answer. */
export async function askApp(names: string[]): Promise<Record<string, Resolution>> {
  const handler = typeof window !== "undefined"
    ? appHandler(APP_HANDLERS.resolve) as { postMessage: (body: unknown) => Promise<unknown> } | undefined
    : undefined;
  if (!handler) return {};
  try {
    const answer = await handler.postMessage({ names });
    return answer && typeof answer === "object" ? answer as Record<string, Resolution> : {};
  } catch {
    return {};
  }
}

/** The names a text's chips could stand for, as its markdown marks them: paths in the prose, `code`
 *  without spaces, `name #17`, and link targets. */
export function chipNames(text: string): string[] {
  const names = pathTokens(text).map((token) => token.token);
  for (const match of text.matchAll(/`([^`\n]{1,300})`|\]\(([^)\s]+)\)/g)) {
    const code = match[1]?.trim();
    if (code !== undefined) { if (!/\s/.test(code) || PULL_REQUEST.test(code)) names.push(code); }
    else names.push(linkedPath(match[2]) ?? match[2]);
  }
  return names;
}

/** The names in what a page has got since it was last drawn. */
export function namesSince<Entry extends { id?: string }>(before: readonly Entry[], now: readonly Entry[], textOf: (entry: Entry) => string): string[] {
  const known = new Set(before.map((entry) => entry.id));
  return now.filter((entry) => !known.has(entry.id)).flatMap((entry) => chipNames(textOf(entry)));
}

/** The names among these that the host has not been asked of yet. */
export function unknownNames(names: string[], host: ChipHost): string[] {
  return [...new Set(names)].filter((name) => name && !/^%\d+$/.test(name) && immediate(name, host) === undefined);
}

/** Looks names up before a page shows (it waits a little for them), in the chips' own batch, so
 *  its chips are there in its first frame and no line wraps again under the reader. */
export function prefetchNames(names: string[], host: ChipHost): Promise<void> {
  const missing = unknownNames(names, host);
  if (missing.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let left = missing.length;
    currentHost = host;
    for (const name of missing) {
      const list = waiting.get(name) ?? [];
      list.push(() => { left -= 1; if (left === 0) resolve(); });
      waiting.set(name, list);
    }
    flushTimer ??= setTimeout(flush, 0);
  });
}

/** What a name the agent wrote stands for, as the host finds it; undefined while it asks. */
export function useResolved(name: string | null): Resolution | undefined {
  const host = useContext(ChipHostContext);
  const panes = usePanes(host, name !== null && /^%\d+$/.test(name));
  const [value, setValue] = useState<Resolution | undefined>(() => (name === null ? null : immediate(name, host)));
  useEffect(() => {
    if (name === null || !host) { setValue(null); return; }
    const now = immediate(name, host);
    if (now !== undefined) { setValue(now); return; }
    if (/^%\d+$/.test(name)) return;
    let live = true;
    currentHost = host;
    const list = waiting.get(name) ?? [];
    list.push((result) => { if (live) setValue(result); });
    waiting.set(name, list);
    flushTimer ??= setTimeout(flush, 30);
    return () => { live = false; };
  }, [name, host]);
  if (name !== null && /^%\d+$/.test(name)) {
    if (!panes) return undefined;
    const pane = panes.find((entry) => entry.id === name);
    return pane ? { kind: "pane", id: name, state: pane.state } : null;
  }
  return value;
}

/** What each of many names stands for (a code block's paths), in the same batches as the chips';
 *  a name not answered yet is missing from the map. */
export function useResolvedNames(names: string[]): Map<string, Resolution> {
  const host = useContext(ChipHostContext);
  const key = names.join("\n");
  const [values, setValues] = useState<Map<string, Resolution>>(() => new Map(names.flatMap((name) => {
    const now = resolved.get(name);
    return now === undefined ? [] : [[name, now] as const];
  })));
  useEffect(() => {
    if (!host || names.length === 0) return;
    let live = true;
    const found = new Map<string, Resolution>();
    let asked = false;
    for (const name of names) {
      const now = resolved.get(name);
      if (now !== undefined) { found.set(name, now); continue; }
      asked = true;
      currentHost = host;
      const list = waiting.get(name) ?? [];
      list.push((result) => { if (!live) return; found.set(name, result); setValues(new Map(found)); });
      waiting.set(name, list);
    }
    setValues(new Map(found));
    if (asked) flushTimer ??= setTimeout(flush, 30);
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, host]);
  return values;
}

function immediate(name: string, host: ChipHost | null): Resolution | undefined {
  if (/^https?:\/\/\S+$/i.test(name)) return { kind: "url", url: name };
  const found = resolved.get(name);
  if (found) return found;
  return missed.has(name) && missed.get(name) === (host?.near?.() ?? []).join("\n") ? null : undefined;
}

interface PaneSummary { id: string; command: string; title: string; state?: string }
let paneList: { at: number; panes: Promise<PaneSummary[]> } | undefined;

/** The panes of the pane's tmux session, with their agents' state, asked again every few seconds. */
function usePanes(host: ChipHost | null, wanted: boolean): PaneSummary[] | undefined {
  const [panes, setPanes] = useState<PaneSummary[] | undefined>(undefined);
  // Asked again only while the page is seen, and at once when it is shown.
  const visible = usePageVisible();
  useEffect(() => {
    if (!wanted || !host || !visible) return;
    let live = true;
    const load = () => {
      if (!paneList || Date.now() - paneList.at > 4000) {
        paneList = { at: Date.now(), panes: host.hostJson<{ panes: PaneSummary[] }>("/api/panes").then((value) => value.panes, () => []) };
      }
      void paneList.panes.then((value) => { if (live) setPanes(value); });
    };
    load();
    const timer = setInterval(load, 5000);
    return () => { live = false; clearInterval(timer); };
  }, [wanted, host, visible]);
  return panes;
}

/** The change of the turn a path names, if it changed. */
export function changeFor(changes: FileChange[], path: string): FileChange | undefined {
  return changes.find((change) => change.path === path);
}

// --- the chip ----------------------------------------------------------------------------------

const ICONS: Record<string, ReactNode> = {
  file: <path d="M3.5 1.5h4l3 3v8h-7z M7.5 1.5v3h3" />,
  dir: <path d="M1.5 3.5h4l1 1.5h6v6.5h-11z" />,
  image: <><rect x="1.5" y="2.5" width="11" height="9" rx="1.5" /><path d="M2 10l3-3 2.5 2.5L9.5 7.5 12 10" /></>,
  pane: <><rect x="1.5" y="2" width="11" height="10" rx="1.6" /><path d="M4 5.5l2 1.5-2 1.5M7.5 9h2.5" /></>,
  url: <><circle cx="7" cy="7" r="5.5" /><path d="M1.5 7h11M7 1.5c2 2 2 9 0 11M7 1.5c-2 2-2 9 0 11" /></>,
  ticket: <><path d="M1.5 4.5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v1.2a1.4 1.4 0 0 0 0 2.6v1.2a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V8.3a1.4 1.4 0 0 0 0-2.6z" /><path d="M5 5.5v3" strokeDasharray="1 1.2" /></>,
  bead: <><circle cx="7" cy="7" r="5" /><circle cx="7" cy="7" r="1.8" /></>,
  commit: <><circle cx="7" cy="7" r="2.4" /><path d="M1 7h3.6M9.4 7H13" /></>,
};

function Icon({ kind }: { kind: string }) {
  return <svg viewBox="0 0 14 14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">{ICONS[kind] ?? ICONS.file}</svg>;
}

const BUSY_STATES = new Set(["working", "compacting"]);
const ASKING_STATES = new Set(["approval", "question", "attention"]);

/** Whether this page is a project's own (a coordinator's or a thread's record page). */
const onProjectPage = typeof location !== "undefined" && new URLSearchParams(location.search).get("page") === "record";

/** Whether a thread's name stands for it without asking the host, which only finds files under names
 *  like these. Asked, it was plain text until the answer came, and the lines under it moved as it
 *  became a link (Peter, 2026-12-31). */
export const isThreadAtOnce = (name: string): boolean => !looksLikePath(name);

/** A chip for what a name stands for, or the fallback while it is not known to stand for anything.
 *  `faded` gives the chip the fade of the text it stands in. */
export function NamedChip({ name, label, fallback, counts = true, faded = (chip) => chip }: { name: string; label?: ReactNode; fallback: ReactNode; counts?: boolean; faded?: (chip: ReactNode) => ReactNode }) {
  // A worker's task name stands for its pane (in a coordinator's or a worker's view).
  const worker = useCoordination((state) => workerNamed(state, name));
  // A thread without a pane only when the name stands for nothing else (a file, a folder).
  const thread = useCoordination((state) => threadNamed(state, name));
  // A pane id that is a thread's pane stands for that thread: its chip, with its title, opening
  // its page; a pane id is never what a post shows (Peter, 2026-12-04: "● %61").
  const paneThread = useCoordination((state) => (/^%\d+$/.test(name) && !workerInPane(state, name) ? threadInPane(state, name) : undefined));
  const isThread = thread !== undefined && isThreadAtOnce(name);
  const target = useResolved(worker || paneThread || isThread ? null : name);
  if (paneThread) return faded(<WorkerChip task={paneThread.task} />);
  if (worker) return faded(<Chip target={{ kind: "pane", id: worker.pane, state: worker.status }} label={label ?? worker.threadTitle ?? name} />);
  // On a project's page a pane that is no thread is not a link: its id means nothing there.
  if (target?.kind === "pane" && onProjectPage) return <>{fallback}</>;
  if (target) return faded(<Chip target={target} label={label} counts={counts} />);
  if (isThread || (thread && target === null)) return faded(<WorkerChip task={name} />);
  return <>{fallback}</>;
}

/** A file the turn changed, as its chip: an image's with the image mark. */
export function fileTarget(path: string, rel: string): ChipTarget {
  return { kind: IMAGE_EXTENSIONS.test(path) ? "image" : "file", path, rel };
}

/** Where a worker stands, as a mark: a check when done, a spinner while working, a dot otherwise
 *  (orange when it waits for you, red when blocked). */
const STATE_WORDS: Record<WorkerState | "resolved", string> = { "needs-you": "Needs you", blocked: "Needs you", done: "Ready for review", working: "Working", idle: "Idle", dead: "Not responding", watches: "Waits on its own check", resolved: "Resolved" };

/** A thread's mark, a shape for each state so it reads without its colour, as the app draws it:
 *  a half-filled orange circle when it needs you (a blocker too), a green circle with a check
 *  when it is ready for review, the spinner while working, a dashed grey circle when
 *  idle (the Threads page's Idle rows too, Peter 2026-12-18), a red cross in a circle when
 *  its session is dead, a grey clock when it waits on a watch
 *  or reminder of its own. */
export function StateMark({ state }: { state: WorkerState | "resolved" }) {
  const word = STATE_WORDS[state];
  if (state === "working") return <span className="wk-mark spin" role="img" aria-label={word} title={word} />;
  return (
    <svg className={`wk-mark ${state}`} viewBox="0 0 10 10" role="img" aria-label={word}>
      <title>{word}</title>
      {(state === "needs-you" || state === "blocked") && <><circle cx="5" cy="5" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M5 0.8 A4.2 4.2 0 0 0 5 9.2 Z" fill="currentColor" /></>}
      {state === "done" && <><circle cx="5" cy="5" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M3 5.2l1.4 1.4 2.6-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></>}
      {state === "idle" && <circle cx="5" cy="5" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.2" strokeDasharray="2 1.6" />}
      {state === "dead" && <><circle cx="5" cy="5" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M3.4 3.4l3.2 3.2M6.6 3.4L3.4 6.6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></>}
      {state === "watches" && <><circle cx="5" cy="5" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d="M5 2.6V5l1.6 1.1" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" /></>}
      {state === "resolved" && <path d="M2.2 5.3l1.9 1.9 3.7-4.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

/** A hub's page in a browser has no pane to open the project's own things in: a click shows the peek. */
function peeksOnly(target: ChipTarget): boolean {
  return isHub && target.kind !== "url" && target.kind !== "ticket" && target.kind !== "pane";
}

/** `counts`: the lines the turn changed in the file, which a step's row shows at its end instead. */
export function Chip({ target, label, counts = true }: { target: ChipTarget; label?: ReactNode; counts?: boolean }) {
  const host = useContext(ChipHostContext);
  const changes = useContext(TurnChangesContext);
  const peek = useContext(PeekContext);
  const element = useRef<HTMLSpanElement>(null);
  const change = target.kind === "file" || target.kind === "image" ? changeFor(changes, target.path) : undefined;
  // A worker's pane shows where the worker stands (done, working, waits for you, blocked, idle);
  // another pane shows its agent's state.
  const worker = useCoordination((coordination) => target.kind === "pane" ? workerInPane(coordination, target.id) : undefined);
  // A pane that is a thread of the program, not a worker of this page's (its own, a sibling's):
  // the thread's mark and title (C4).
  const thread = useCoordination((coordination) => target.kind === "pane" && !worker ? threadInPane(coordination, target.id) : undefined);
  // A pane is named by its thread when it is one, never by its id (C4).
  const paneName = worker ? worker.threadTitle ?? worker.title ?? worker.task : thread?.title;
  const text = label ?? paneName ?? (target.kind === "file" || target.kind === "image" || target.kind === "dir"
    ? shortName(target.rel)
    : target.kind === "pane" ? target.id
      : target.kind === "url" ? siteOf(target.url)
        : target.kind === "ticket" ? target.id
        : target.kind === "bead" ? target.id
          : target.kind === "commit" ? target.short : "");
  // A changed file's chip has two parts: its name opens the file (a preview for Markdown and
  // HTML), its counts open the turn's changes to it.
  const split = change !== undefined && counts;
  const open = (event: React.MouseEvent | React.KeyboardEvent, toChanges = false) => {
    event.preventDefault();
    event.stopPropagation();
    peek?.hide(true);
    if (peeksOnly(target)) { if (element.current) peek?.show(target, element.current, toChanges ? change : undefined, true); return; }
    host?.open(target, { alternate: event.altKey, command: event.metaKey, change: toChanges ? change : undefined });
  };
  const state = target.kind === "pane" ? target.state : undefined;
  const mark = worker
    ? <StateMark state={workerState(worker)} />
    : thread
    ? <StateMark state={threadMark(thread.threadState)} />
    : target.kind === "pane" && state && BUSY_STATES.has(state)
    ? <StateMark state="working" />
    : target.kind === "pane" && state && ASKING_STATES.has(state)
    ? <StateMark state="needs-you" />
    : <Icon kind={target.kind} />;
  const name = <>
    {mark}
    <span className="nm">{text}</span>
    {(target.kind === "file" || target.kind === "image") && target.line !== undefined && <span className="at">:{target.line}</span>}
  </>;
  // On a phone it is a link, so holding it gives the link's menu.
  const Tag = (PHONE && phoneHref(target) ? "a" : "span") as "span";
  return (
    <Tag ref={element} {...(PHONE ? { href: phoneHref(target) } : {})} className={`chip ${target.kind}${worker ? " worker" : ""}${change ? " changed" : ""}${split ? " split" : ""}`} role="link" tabIndex={0}
      data-path={target.kind === "file" || target.kind === "image" || target.kind === "dir" ? `${target.path}${target.line ? `:${target.line}` : ""}` : target.kind === "url" || target.kind === "ticket" ? target.url : target.kind === "pane" ? target.id : undefined}
      draggable={target.kind === "file" || target.kind === "image"}
      onDragStart={(event) => {
        if (target.kind !== "file" && target.kind !== "image") return;
        event.dataTransfer.setData("text/uri-list", `file://${encodeURI(target.path)}`);
        event.dataTransfer.setData("text/plain", target.path);
      }}
      onClick={open}
      onKeyDown={(event) => { if (event.key === "Enter") open(event); }}
      onMouseEnter={() => { if (PHONE) return; prefetchTitle(target, host); if (element.current) peek?.show(target, element.current, change); }}
      onMouseLeave={() => peek?.hide(false)}>
      {split ? <span className="pick" title="Open the file">{name}</span> : name}
      {split && (
        <span className="st" role="button" title="Show the changes" onClick={(event) => open(event, true)}>
          <span className="add">+{change.added}</span> <span className="del">−{change.removed}</span>
        </span>
      )}
      {target.kind === "bead" && <span className="st">{target.status.replace(/_/g, " ")}</span>}
    </Tag>
  );
}

function shortName(rel: string): string {
  const parts = rel.split("/");
  return parts.length > 2 ? parts.slice(-2).join("/") : rel;
}

function siteOf(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname.length > 24 ? `${parsed.pathname.slice(0, 22)}…` : parsed.pathname;
    return `${parsed.host.replace(/^www\./, "")}${path}`;
  } catch {
    return url;
  }
}

// --- peeks -------------------------------------------------------------------------------------

interface PeekControl {
  /** Shows it after the pointer has rested, or at once (`now`: a click that has nothing to open). */
  show: (target: ChipTarget, anchor: HTMLElement, change?: FileChange, now?: boolean) => void;
  /** Hides the peek, at once or after a moment in which the pointer can move onto it. */
  hide: (now: boolean) => void;
}

export const PeekContext = createContext<PeekControl | null>(null);

const PEEK_DELAY = 320;

/** The one peek of the view: a glass card beside the chip the pointer rests on. */
export function PeekLayer({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState<{ target: ChipTarget; anchor: DOMRect; change?: FileChange } | null>(null);
  const showTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Shown by a click, it stays until the next one: a finger's pointer is gone as it lifts.
  const pinned = useRef(false);
  const control = useMemo<PeekControl>(() => ({
    show(target, anchor, change, now) {
      clearTimeout(hideTimer.current);
      clearTimeout(showTimer.current);
      const show = () => setShown({ target, anchor: anchor.getBoundingClientRect(), change });
      if (now || !pinned.current) pinned.current = now === true;
      if (now) show(); else showTimer.current = setTimeout(show, PEEK_DELAY);
    },
    hide(now) {
      clearTimeout(showTimer.current);
      clearTimeout(hideTimer.current);
      if (now) { pinned.current = false; setShown(null); }
      else if (!pinned.current) hideTimer.current = setTimeout(() => setShown(null), 140);
    },
  }), []);
  useEffect(() => {
    if (!shown) return;
    const close = () => { pinned.current = false; setShown(null); };
    // A finger has no pointer to move away: a tap beside the card is that.
    const beside = (event: PointerEvent) => { if (!(event.target as Element | null)?.closest?.(".peek")) close(); };
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", close);
    if (isHub) window.addEventListener("pointerdown", beside);
    return () => { window.removeEventListener("pointerdown", beside); window.removeEventListener("scroll", close, true); window.removeEventListener("keydown", close); };
  }, [shown]);
  return (
    <PeekContext.Provider value={control}>
      {children}
      {shown && (
        <PeekCard anchor={shown.anchor} onEnter={() => clearTimeout(hideTimer.current)} onLeave={() => control.hide(false)} onClick={isHub ? () => control.hide(true) : undefined}>
          <PeekBody target={shown.target} change={shown.change} />
          {!peeksOnly(shown.target) && <div className="peek-hint">{clickHint(shown.target, Boolean(shown.change))}</div>}
        </PeekCard>
      )}
    </PeekContext.Provider>
  );
}

/** What the clicks on a link do, as the peek and the tooltips say it, by Agents Next's rule for
 *  links: a click opens a file or page beside the pane and a folder in Files, ⌥-click (or the
 *  middle button) opens it as a tab in the pane, ⌘-click in another app. */
export function clickHint(target: ChipTarget, changed = false): string {
  const asTab = `${keyNames.option}-click: as a tab`;
  const other = `${keyNames.command}-click`;
  // A coordinator's worker opens beside, in its project's tab (the app's link rule).
  const coordination = useCoordination.getState();
  const ownWorker = target.kind === "pane" && Boolean(coordination.role) && Boolean(workerInPane(coordination, target.id)?.task);
  switch (target.kind) {
    case "file": return changed
      ? `Click the name: open beside · the counts: this turn's changes · ${asTab} · ${other}: open in its app`
      : `Click: open beside · ${asTab} · ${other}: open in its app`;
    case "dir": return `Click: show in Files · ${other}: open in ${keyNames.folders}`;
    case "image": return `Click: Quick Look · ${asTab} · ${other}: open in its app`;
    case "url": case "ticket": return `Click: open beside · ${asTab} · ${other}: open in your browser`;
    case "pane": return ownWorker ? `Click: open beside · ${asTab}` : "Click: show the pane";
    case "bead": case "commit": return "Click: open beside";
  }
}


function PeekCard({ anchor, children, onEnter, onLeave, onClick }: { anchor: DOMRect; children: ReactNode; onEnter: () => void; onLeave: () => void; onClick?: () => void }) {
  const card = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const element = card.current;
    if (!element) return;
    const place = () => {
      const width = element.offsetWidth;
      const height = element.offsetHeight;
      const left = Math.max(12, Math.min(anchor.left, window.innerWidth - width - 12));
      const below = anchor.bottom + 6;
      const top = below + height <= window.innerHeight - 12 || anchor.top - height - 6 < 12 ? below : anchor.top - height - 6;
      setPosition({ left, top });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, [anchor]);
  return (
    <div ref={card} className="peek" role="tooltip" onMouseEnter={onEnter} onMouseLeave={onLeave} onClick={onClick}
      style={position ? { left: position.left, top: position.top } : { left: -9999, top: 0 }}>
      {children}
    </div>
  );
}

function useHost<T>(path: string | null, refreshMs?: number): { value?: T; failed: boolean } {
  const host = useContext(ChipHostContext);
  const [state, setState] = useState<{ value?: T; failed: boolean }>({ failed: false });
  useEffect(() => {
    if (!path || !host) return;
    let live = true;
    const load = () => host.hostJson<T>(path).then((value) => { if (live) setState({ value, failed: false }); }, () => { if (live) setState((previous) => ({ ...previous, failed: true })); });
    void load();
    const timer = refreshMs ? setInterval(load, refreshMs) : undefined;
    return () => { live = false; clearInterval(timer); };
  }, [path, host, refreshMs]);
  return state;
}

function PeekBody({ target, change }: { target: ChipTarget; change?: FileChange }) {
  if (change) return <ChangePeek change={change} />;
  switch (target.kind) {
    case "file": return <FilePeek path={target.path} line={target.line} />;
    case "dir": return <div className="peek-head"><Icon kind="dir" /> {target.rel}</div>;
    case "image": return <ImagePeek path={target.path} />;
    case "pane": return <PaneOrWorkerPeek id={target.id} />;
    case "url": return <LinkPeek url={target.url} />;
    case "ticket": return <TicketPeek id={target.id} url={target.url} />;
    case "bead": return <BeadPeek id={target.id} />;
    case "commit": return <CommitPeek sha={target.sha} />;
  }
}

function Loading({ failed }: { failed: boolean }) {
  return <div className="peek-dim">{failed ? "Not available" : "…"}</div>;
}

function FilePeek({ path, line }: { path: string; line?: number }) {
  const { value, failed } = useHost<{ rel: string; start: number; lines: string[]; total: number; line?: number }>(
    `/api/peek/file?path=${encodeURIComponent(path)}${line ? `&line=${line}` : ""}`,
  );
  if (!value) return <Loading failed={failed} />;
  return (
    <>
      <div className="peek-head"><span className="mono">{value.rel}</span><span className="peek-dim">{value.total} lines</span></div>
      <div className="peek-code">
        {value.lines.map((text, index) => {
          const number = value.start + index;
          return <div key={number} className={number === value.line ? "hl" : undefined}><span className="no">{number}</span>{text || " "}</div>;
        })}
      </div>
    </>
  );
}

/** The changed lines of this turn's edits, the first eight, + and − coloured. */
export function changedLines(change: FileChange, limit = 8): { lines: Array<{ sign: "+" | "-"; text: string }>; more: number } {
  const lines: Array<{ sign: "+" | "-"; text: string }> = [];
  let total = 0;
  for (const edit of change.edits) {
    // An edit that adds a line after a last line without its newline changes no line but adds one.
    const withEnd = (text: string) => (text && !text.endsWith("\n") ? `${text}\n` : text);
    for (const part of diffLines(withEnd(edit.oldText ?? ""), withEnd(edit.newText))) {
      if (!part.added && !part.removed) continue;
      for (const text of part.value.replace(/\n$/, "").split("\n")) {
        total += 1;
        if (lines.length < limit) lines.push({ sign: part.added ? "+" : "-", text });
      }
    }
  }
  return { lines, more: total - lines.length };
}

/** Changed lines of a unified diff. */
export function diffTextLines(diff: string, limit = 8): { lines: Array<{ sign: "+" | "-"; text: string }>; more: number } {
  const all = diff.split("\n").filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line));
  return { lines: all.slice(0, limit).map((line) => ({ sign: line[0] as "+" | "-", text: line.slice(1) })), more: Math.max(0, all.length - limit) };
}

function ChangePeek({ change }: { change: FileChange }) {
  const fromGit = change.edits.length === 0 && change.snapshot;
  const { value, failed } = useHost<{ diff: string }>(fromGit
    ? `/api/git/diff?from=${change.snapshot!.from}&to=${change.snapshot!.to}&path=${encodeURIComponent(change.path)}`
    : null);
  const shown = fromGit ? (value ? diffTextLines(value.diff) : null) : changedLines(change);
  return (
    <>
      <div className="peek-head"><span className="mono">{change.path.split("/").pop()}</span>
        <span className="peek-dim"><span className="add">+{change.added}</span> <span className="del">−{change.removed}</span> this turn</span></div>
      {!shown ? <Loading failed={failed} /> : (
        <div className="peek-code diff">
          {shown.lines.map((line, index) => <div key={index} className={line.sign === "+" ? "a" : "d"}><span className="no">{line.sign}</span>{line.text || " "}</div>)}
          {shown.more > 0 && <div className="peek-dim more">… {shown.more} more {shown.more === 1 ? "change" : "changes"}</div>}
        </div>
      )}
    </>
  );
}

function ImagePeek({ path }: { path: string }) {
  const host = useContext(ChipHostContext);
  const [whole, setWhole] = useState(false);
  const src = host ? (whole ? rawImageURL(host, path) : thumbnailURL(host, path, 640)) : undefined;
  return <img className="peek-image" alt="" src={src} onError={() => setWhole(true)} />;
}


/** A worker's pane: its thread, where it stands and its latest report (the app lists the thread
 *  with its sessions; the pane itself is a click away). Any other pane: its last lines. */
function PaneOrWorkerPeek({ id }: { id: string }) {
  const worker = useCoordination((coordination) => workerInPane(coordination, id));
  if (!worker) return <PanePeek id={id} />;
  return <WorkerPeek worker={worker} />;
}

/** A step's mark in a plan: a check when done, a ring (spinning while the agent works) when under
 *  way, an empty ring to do. */
export function PlanMark({ status, working }: { status: string; working: boolean }) {
  if (status === "completed") {
    return <svg className="pl-mark done" viewBox="0 0 12 12" aria-label="Done"><path d="M2.2 6.4l2.5 2.5 5.1-5.4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>;
  }
  if (status === "in_progress") return <span className={`pl-mark now${working ? " spin" : ""}`} aria-label="Under way" />;
  return <span className="pl-mark todo" aria-label="To do" />;
}

export function WorkerPeek({ worker }: { worker: CoordinationPane }) {
  const state = workerState(worker);
  const title = worker.threadTitle ?? worker.task ?? worker.pane;
  return (
    <>
      <div className="peek-head"><span className="peek-title"><StateMark state={state} />{title}</span></div>
      <div className="peek-dim">
        {[worker.threadTitle && worker.task ? worker.task : undefined, worker.agent, STATE_WORDS[state]].filter(Boolean).join(" · ")}
      </div>
      {state === "needs-you" && worker.threadWaiting
        ? <div className="peek-text">{worker.threadWaiting}</div>
        : state === "working" && worker.threadStep
          ? <div className="peek-text">{worker.threadStep}</div>
          : worker.reportLine && <div className="peek-text">{worker.reportLine}</div>}
      {state === "working" && worker.threadPlan?.length ? (
        <ol className="pl-list peek-plan">
          {worker.threadPlan.map((step, index) => (
            <li key={index} className={`pl-item ${step.status}`}>
              <PlanMark status={step.status} working={false} />
              <span className="pl-text">{step.text}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </>
  );
}

function PanePeek({ id }: { id: string }) {
  const { value, failed } = useHost<{ text: string }>(`/api/panes/${encodeURIComponent(id)}/text?lines=40`, 1000);
  if (!value) return <Loading failed={failed} />;
  const lines = value.text.split("\n").filter((line) => line.trim()).slice(-8);
  return (
    <>
      <div className="peek-head"><span className="mono">{id}</span></div>
      <div className="peek-code term">{lines.map((line, index) => <div key={index}>{line}</div>)}</div>
    </>
  );
}

// A page's or ticket's title is asked for as the pointer reaches its chip (`prefetchTitle`), not
// when the peek opens a moment later, and kept: a page through the pane's host, a ticket through
// the app, which reads it with the user's logins (its tracker's page needs them; outside the app,
// through the host). A ticket with no title is asked again on the next hover: the user may have
// signed in since.
type TitleInfo = { title: string | null; site?: string };
const titles = new Map<string, Promise<TitleInfo>>();

function askTitle(target: ChipTarget, host: ChipHost | null): Promise<TitleInfo> | undefined {
  if (target.kind !== "url" && target.kind !== "ticket") return undefined;
  const key = `${target.kind} ${target.url}`;
  const known = titles.get(key);
  if (known) return known;
  const app = target.kind === "ticket" ? appHandler(APP_HANDLERS.ticketTitle) : undefined;
  const fromHost = () => host
    ? host.hostJson<TitleInfo>(`/api/link?url=${encodeURIComponent(target.url)}`)
    : Promise.reject(new Error("no host"));
  const asked: Promise<TitleInfo> = (app
    ? Promise.resolve(app.postMessage({ url: target.url }) as Promise<{ title?: string | null }>).then((value) => ({ title: value?.title ?? null }))
    : fromHost()
  ).catch(() => ({ title: null }));
  titles.set(key, asked);
  if (titles.size > 300) titles.delete(titles.keys().next().value!);
  if (target.kind === "ticket") void asked.then((value) => { if (!value.title && titles.get(key) === asked) titles.delete(key); });
  return asked;
}

/** Starts asking for a link's or ticket's title, so the peek has it when it opens. */
export function prefetchTitle(target: ChipTarget, host: ChipHost | null): void {
  void askTitle(target, host);
}

function useTitle(target: ChipTarget): TitleInfo | undefined {
  const host = useContext(ChipHostContext);
  const [value, setValue] = useState<TitleInfo | undefined>(undefined);
  const key = "url" in target ? `${target.kind} ${target.url}` : "";
  useEffect(() => {
    let live = true;
    setValue(undefined);
    void askTitle(target, host)?.then((info) => { if (live) setValue(info); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, host]);
  return value;
}

function LinkPeek({ url }: { url: string }) {
  const value = useTitle({ kind: "url", url });
  return (
    <>
      <div className="peek-title">{value?.title ?? (value ? url : "…")}</div>
      <div className="peek-dim">{value?.site ?? siteOf(url)}</div>
    </>
  );
}

function TicketPeek({ id, url }: { id: string; url: string }) {
  const value = useTitle({ kind: "ticket", id, url });
  const site = siteOf(url).split("/")[0];
  return (
    <>
      <div className="peek-head"><span className="mono">{id}</span><span className="peek-dim">{site}</span></div>
      {value === undefined ? <div className="peek-dim">…</div>
        : value.title ? <div className="peek-title">{value.title}</div>
          : <div className="peek-dim">No title: sign in to {site} in a web pane of the app to see it.</div>}
    </>
  );
}

function BeadPeek({ id }: { id: string }) {
  const { value, failed } = useHost<{ id: string; title: string; status: string; priority?: number; type?: string; description?: string }>(`/api/bead/${encodeURIComponent(id)}`);
  if (!value) return <Loading failed={failed} />;
  return (
    <>
      <div className="peek-head"><span className="mono">{value.id}</span>
        <span className="peek-dim">{[value.type, value.status.replace(/_/g, " "), value.priority !== undefined ? `P${value.priority}` : null].filter(Boolean).join(" · ")}</span></div>
      <div className="peek-title">{value.title}</div>
      {value.description && <div className="peek-text">{value.description.split("\n").filter(Boolean).slice(0, 3).join(" ").slice(0, 280)}</div>}
    </>
  );
}

function CommitPeek({ sha }: { sha: string }) {
  const { value, failed } = useHost<{ short: string; author: string; when: string; subject: string; files: Array<{ rel: string; added: number; removed: number }> }>(`/api/commit/${sha}`);
  if (!value) return <Loading failed={failed} />;
  return (
    <>
      <div className="peek-head"><span className="mono">{value.short}</span><span className="peek-dim">{value.author}, {value.when}</span></div>
      <div className="peek-title">{value.subject}</div>
      <div className="peek-files">
        {value.files.slice(0, 6).map((file) => <div key={file.rel}><span className="mono">{file.rel}</span><span><span className="add">+{file.added}</span> <span className="del">−{file.removed}</span></span></div>)}
        {value.files.length > 6 && <div className="peek-dim">… {value.files.length - 6} more files</div>}
      </div>
    </>
  );
}

/** A picture of a file: the app's thumbnail, else the image itself from the page's host
 *  (`fallback`), else the file's icon. An app that makes no thumbnails (Windows) or will not make
 *  this one leaves the picture to the host. */
export function Thumbnail({ src, fallback }: { src?: string; fallback?: string }) {
  // By address: another picture (the theme changed) may load where this one did not.
  const [failed, setFailed] = useState<string[]>([]);
  // One that failed while the computer was away is asked for again, in the same tile.
  const hasFailed = failed.length > 0;
  useEffect(() => {
    if (!hasFailed) return;
    const again = () => setFailed([]);
    window.addEventListener(HOST_BACK, again);
    return () => window.removeEventListener(HOST_BACK, again);
  }, [hasFailed]);
  const shown = [src, fallback].find((value): value is string => Boolean(value) && !failed.includes(value!));
  if (!shown) return <Icon kind="file" />;
  return <img key={shown} alt="" src={shown} loading="lazy" onError={() => setFailed((list) => [...list, shown])} />;
}

// --- thumbnails ------------------------------------------------------------------------------

const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|svg|bmp|ico|heic|tiff?)$/i;
const RESULT_EXTENSIONS = /\.(png|jpe?g|gif|webp|svg|bmp|heic|tiff?|pdf|html?|md)$/i;

const PAGE_EXTENSIONS = /\.(md|markdown|html?)$/i;

/** The view's scheme (data-theme on <html>, which the app or the system sets), kept current. */
export function useTheme(): string {
  const read = () => document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  const [theme, setTheme] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

/** A picture of a file: in Agents Next the app makes it (FileThumbnails.swift), so PDFs, pages
 *  and reports have one too, a report or a page drawn in the view's theme; in a browser only
 *  images have one. */
export function thumbnailURL(host: ChipHost, path: string, size = 256, version = "", theme = ""): string | undefined {
  if (host.inApp) {
    const scheme = theme && PAGE_EXTENSIONS.test(path) ? `&theme=${theme}` : "";
    return `${THUMBNAIL_SCHEME}://thumbnail?path=${encodeURIComponent(path)}&size=${size}${version ? `&v=${encodeURIComponent(version)}` : ""}${scheme}`;
  }
  return rawImageURL(host, path);
}

/** An image as the page's host serves it, whole: what a browser shows, and what the app shows
 *  where it makes no thumbnail of it. */
export function rawImageURL(host: ChipHost, path: string): string | undefined {
  return IMAGE_EXTENSIONS.test(path) ? host.rawURL(`/api/raw?path=${encodeURIComponent(path)}`) : undefined;
}

/** The names in an answer that could be result files (images, PDFs, pages, reports). */
export function resultNames(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/`([^`\n]+)`|\]\(([^)\s]+)\)|(?:^|\s)((?:[\w.~-]+\/)*[\w.-]+\.[A-Za-z]{2,5})(?=[\s,.;:)]|$)/gm)) {
    const name = (match[1] ?? match[2] ?? match[3] ?? "").trim().replace(/^file:\/\//, "");
    if (RESULT_EXTENSIONS.test(name.replace(/[:#].*$/, ""))) names.add(name);
  }
  return [...names];
}

/** The turn's results as pictures: files named or linked in the answer, and images the turn
 *  made; one entry per file, at most four, then "+N". Each is a link to its file. A markdown file is a result only when the
 *  turn wrote it: one the agent just mentions is a chip in the text. */
export function ResultStrip({ answer, changes, version }: { answer: string; changes: FileChange[]; version: string }) {
  const host = useContext(ChipHostContext);
  const names = useMemo(() => resultNames(answer).filter((name) => {
    const bare = name.replace(/[:#].*$/, "");
    return !/\.md$/i.test(bare) || changes.some((change) => change.path === bare || change.path.endsWith(`/${bare.replace(/^\.?\//, "")}`));
  }), [answer, changes]);
  const made = changes.filter((change) => IMAGE_EXTENSIONS.test(change.path)).map((change) => change.path);
  return <ResolvedStrip names={names} made={made} host={host} version={version} />;
}

/** What `/api/resolve` said of a result name, kept for the page's life: a conversation drawn again
 *  (a reload, a turn that ends) shows its pictures at once instead of growing under them. */
const resolvedResults = new Map<string, ChipTarget | null>();

/** Looks up the result names of a conversation before it shows (the view waits a little for it),
 *  so the strips under its answers are there in its first frame and nothing grows after. */
export function prefetchResults(names: string[], ask: (names: string[]) => Promise<Record<string, ChipTarget | null>>): Promise<void> {
  const missing = [...new Set(names)].filter((name) => !resolvedResults.has(name));
  if (missing.length === 0) return Promise.resolve();
  return ask(missing).then((found) => { for (const name of missing) resolvedResults.set(name, found[name] ?? null); }, () => undefined);
}

function resolvedPaths(names: string[], made: string[]): string[] | null {
  if (!names.every((name) => resolvedResults.has(name))) return null;
  const files = names.map((name) => resolvedResults.get(name)).flatMap((target) => (target && (target.kind === "file" || target.kind === "image") && RESULT_EXTENSIONS.test(target.path) ? [target.path] : []));
  return [...new Set([...files, ...made])];
}

function resultFiles(names: string[], found: Record<string, ChipTarget | null>, made: string[]): string[] {
  const files = names.map((name) => found[name]).flatMap((target) => (target && (target.kind === "file" || target.kind === "image") && RESULT_EXTENSIONS.test(target.path) ? [target.path] : []));
  return [...new Set([...files, ...made])];
}

function ResolvedStrip({ names, made, host, version }: { names: string[]; made: string[]; host: ChipHost | null; version: string }) {
  const [paths, setPaths] = useState<string[] | null>(() => resolvedPaths(names, made));
  // The host did not answer: the names are asked for again when it is back.
  const [unanswered, setUnanswered] = useState(false);
  // What came late waits until it can stand there without moving what is on the screen.
  const [late, setLate] = useState<string[] | null>(null);
  const place = useRef<HTMLDivElement>(null);
  const key = `${names.join("\n")}|${made.join("\n")}`;
  const ask = () => host!.hostJson<{ resolved: Record<string, ChipTarget | null> }>("/api/resolve", { names, near: host!.near?.() ?? [] }).then((value) => {
    for (const name of names) resolvedResults.set(name, value.resolved[name] ?? null);
    return value.resolved;
  }, () => null);
  useEffect(() => {
    if (!host) return;
    setUnanswered(false);
    setLate(null);
    const known = resolvedPaths(names, made);
    if (known) { setPaths(known); return; }
    let live = true;
    void ask().then((answer) => {
      if (!live) return;
      setPaths(resultFiles(names, answer ?? {}, made));
      setUnanswered(!answer);
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, host]);
  useEffect(() => {
    if (!host || !unanswered) return;
    let live = true;
    const again = () => void ask().then((answer) => {
      if (!live || !answer) return;
      setUnanswered(false);
      setLate(resultFiles(names, answer, made));
    });
    window.addEventListener(HOST_BACK, again);
    return () => { live = false; window.removeEventListener(HOST_BACK, again); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, host, unanswered]);
  useEffect(() => {
    if (!late || !place.current) return;
    const watch = new IntersectionObserver(([entry]) => {
      if (entry && standsBelow(entry.boundingClientRect.top, window.innerHeight)) { setPaths(late); setLate(null); }
    });
    watch.observe(place.current);
    return () => watch.disconnect();
  }, [late]);
  if (!paths) return null;
  return <>{late && <div ref={place} aria-hidden="true" style={{ position: "absolute" }} />}<FileStrip paths={paths} version={version} /></>;
}

/** Whether something put in at `top` leaves what is on the screen where it is. */
export function standsBelow(top: number, height: number): boolean { return top >= height; }

/** Words that shimmer while something works (`.shim .txt`): a bright copy of them moves across
 *  by transform alone (view.css), never a repaint of the page each frame. */
export function ShimmerText({ text, className = "" }: { text: string; className?: string }) {
  return (
    <span className={`txt${className ? ` ${className}` : ""}`}>
      {text}
      <span className="glint" aria-hidden="true"><span>{text}</span></span>
    </span>
  );
}

/** Files as the view's result strip draws them: a picture of each (the app's thumbnail, drawn in
 *  the view's theme) and its name, at most four, then "+N"; a click opens the file by the app's
 *  rule. A turn's results use it, and a post's attached files (a plan, a report) on a project's
 *  page (Peter, 2026-12-05: the preview the ACP view already has). */
export function FileStrip({ paths, version = "", ref }: { paths: string[]; version?: string; ref?: React.Ref<HTMLDivElement> }) {
  const host = useContext(ChipHostContext);
  const peek = useContext(PeekContext);
  const theme = useTheme();
  // A result is a link: in Agents Next the app takes the click first (by data-path) and opens the
  // file by its rule, beside the pane, as a tab (⌥, middle button) or in another app (⌘); this is
  // the click outside it.
  const open = useCallback((path: string, rel: string, event: React.MouseEvent) => {
    const kind = IMAGE_EXTENSIONS.test(path) ? "image" : "file";
    if (isHub) { peek?.show({ kind, path, rel }, event.currentTarget as HTMLElement, undefined, true); return; }
    host?.open({ kind, path, rel }, { alternate: event.altKey, command: event.metaKey });
  }, [host, peek]);
  if (!host || paths.length === 0) return null;
  const shown = paths.slice(0, 4);
  return (
    <div className="strip" ref={ref}>
      {shown.map((path) => {
        const rel = path.startsWith(`${host.cwd}/`) ? path.slice(host.cwd.length + 1) : path.split("/").pop()!;
        const src = thumbnailURL(host, path, 256, version, theme);
        const file = <figure key={path} className="snap result" data-path={path} onClick={(event) => open(path, rel, event)} title={rel}>
          <div className="mini"><Thumbnail src={src} fallback={rawImageURL(host, path)} /></div>
          <figcaption>{rel.split("/").pop()}</figcaption>
        </figure>;
        // On a phone it is a link, as a chip is, so holding it gives the link's menu.
        return PHONE ? <a key={path} href={phoneHref({ kind: "file", path })} onClick={(event) => event.preventDefault()}>{file}</a> : file;
      })}
      {paths.length > 4 && <div className="snap more">+{paths.length - 4}</div>}
    </div>
  );
}

/** A picked element (Pick Element in Agents Next) as one chip: its picture, small, and its name.
 *  It stands for two files, its details and its picture; a click opens the details. */
export function PickChip({ name, picture, title, onOpen, onRemove }: {
  name: string;
  picture?: { data?: string; mimeType?: string; path?: string; preview?: string };
  title?: string;
  onOpen?: () => void;
  onRemove?: () => void;
}) {
  const host = useContext(ChipHostContext);
  const theme = useTheme();
  const src = picture?.preview
    ?? (picture?.data ? `data:${picture.mimeType || "image/png"};base64,${picture.data}` : undefined)
    ?? (host && picture?.path ? thumbnailURL(host, picture.path, 64, "", theme) : undefined);
  const fallback = !picture?.data && host && picture?.path ? rawImageURL(host, picture.path) : undefined;
  return (
    <span className={`att pick${onOpen ? " openable" : ""}`} title={title ?? name} role={onOpen ? "button" : undefined} tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen} onKeyDown={onOpen ? (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpen(); } } : undefined}>
      <Thumbnail src={src} fallback={fallback} />
      <span className="nm">{name}</span>
      {onRemove && (
        <button type="button" className="qx" aria-label={`Remove ${name}`} onClick={(event) => { event.stopPropagation(); onRemove(); }}>
          <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 2.5l5 5M7.5 2.5l-5 5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>
        </button>
      )}
    </span>
  );
}

/** The images and files sent with a message of ours, under its text: a picture of each, opened
 *  on click (Quick Look in Agents Next). An image the view has only as bytes (pasted, or replayed
 *  from the session's history) is saved to a file first. */
export function SentAttachments({ attachments }: { attachments: SentAttachment[] }) {
  const host = useContext(ChipHostContext);
  const peek = useContext(PeekContext);
  const theme = useTheme();
  const saved = useRef(new Map<SentAttachment, Promise<string>>());
  const open = useCallback((attachment: SentAttachment, anchor?: HTMLElement) => {
    if (!host) return;
    const pathOf = (): Promise<string> => {
      if (attachment.path) return Promise.resolve(attachment.path);
      let saving = saved.current.get(attachment);
      if (!saving) {
        const extension = attachment.mimeType?.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
        saving = host.hostJson<{ path: string }>("/api/attachment", { name: attachment.name || `Image.${extension}`, data: attachment.data ?? "" }).then((value) => value.path);
        saving.catch(() => saved.current.delete(attachment));
        saved.current.set(attachment, saving);
      }
      return saving;
    };
    void pathOf().then((path) => {
      const rel = path.startsWith(`${host.cwd}/`) ? path.slice(host.cwd.length + 1) : path.split("/").pop()!;
      if (isHub) { if (anchor) peek?.show({ kind: attachment.kind, path, rel }, anchor, undefined, true); return; }
      host.open({ kind: attachment.kind, path, rel }, { alternate: false });
    }, () => {});
  }, [host, peek]);
  if (attachments.length === 0) return null;
  return (
    <div className="strip you-attachments">
      {shownAttachments(attachments).map((shown, index) => {
        if ("pick" in shown) {
          const { name, details, picture } = shown.pick;
          const openable = Boolean(host && (details.path || details.data));
          return <PickChip key={index} name={name} picture={picture} title={details.path ?? details.name} onOpen={openable ? () => open(details) : undefined} />;
        }
        const attachment = shown.single;
        const src = attachment.data
          ? `data:${attachment.mimeType || "image/png"};base64,${attachment.data}`
          : host && attachment.path ? thumbnailURL(host, attachment.path, 256, "", theme) : undefined;
        const fallback = !attachment.data && host && attachment.path ? rawImageURL(host, attachment.path) : undefined;
        const openable = Boolean(host && (attachment.path || attachment.data));
        const file = (
          <figure key={index} className={`snap${openable ? "" : " still"}`} title={attachment.path ?? attachment.name}
            onClick={openable ? (event) => open(attachment, event.currentTarget) : undefined}>
            <div className="mini">{attachment.kind === "image" || src ? <Thumbnail src={src} fallback={fallback} /> : <Icon kind="file" />}</div>
            {/* A picture needs no name under it (its tooltip has it); another file does. */}
            {attachment.name && attachment.kind !== "image" && <figcaption>{attachment.name}</figcaption>}
          </figure>
        );
        // On a phone it is a link, as a result is: it opens from the page's copy too, while the
        // computer has not answered yet, and holding it gives the link's menu.
        return PHONE && attachment.path ? <a key={index} href={phoneHref({ kind: "file", path: attachment.path })} onClick={(event) => event.preventDefault()}>{file}</a> : file;
      })}
    </div>
  );
}

/** The approvals mark: a shield, checked while tool calls run without asking (Allow all). */
export function ApprovalsIcon({ on }: { on: boolean }) {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true">
      <path d="M6 1.2 2.2 2.6v3c0 2.4 1.6 4.2 3.8 5.2 2.2-1 3.8-2.8 3.8-5.2v-3z" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" />
      {on && <path d="M4.2 6.1 5.5 7.4 7.9 4.8" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}
