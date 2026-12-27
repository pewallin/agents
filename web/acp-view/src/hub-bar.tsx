// The bar over every page of a hub's (hub-pages.tsx). In a narrow window it is the iPhone app's:
// Back, where you are on up to two lines with the project under it, and Threads as an icon; a page
// opened from a Home Screen has no browser around it, so the bar is all the way there is. In a wide
// one it is the Mac's top line: "Shop · Threads", "Shop › Threads › Fix the cart". It is as high on
// every page, so nothing moves as the user goes between them.
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { StateMark } from "./chips";
import { threadMark } from "./coordination";
import { hubName, useHubState } from "./hub-client";
import { above, goBack, goPlace, useHubPlace, useHubWide, type Place } from "./hub-place";

export interface BarAct { label: string; count?: number; run: () => void }

interface HubBarProps {
  /** A page that is in no project: its name. */
  name?: string;
  /** The project the page is in, and its symbol. */
  project?: string;
  symbol?: ReactNode;
  /** The title of the thread the page is about, and the other computer it runs on. */
  thread?: string;
  runner?: string;
  /** The thread's or coordinator's state, as its row in Threads marks it. */
  state?: string;
  /** The project's open threads and how many of them wait on the user; none where they are no use. */
  threads?: { open: number; waiting: number };
  /** Behind "…": what can be done with the page itself. */
  acts?: BarAct[];
  /** That the hub does not answer, and since when: under the bar, over the page, so nothing moves. */
  since?: string;
  /** A page with no other to go to: the browser is not connected. */
  alone?: boolean;
}

interface Crumb { text: string; href?: string }

/** The way to a page from its project, the page itself last; each is a link the hub's pages follow
 *  (hub-router.ts, linkedPlace). */
export function hubCrumbs({ page, task }: Place, project: string, thread?: string): Crumb[] {
  const top = { text: project, href: "agents-coordinator:" };
  const threads = { text: "Threads", href: "agents-thread:" };
  const way = task ? [top, threads, { text: thread ?? task, href: `agents-thread:${encodeURIComponent(task)}` }]
    : page === "threads" ? [top, threads] : [top];
  if (page === "subagents") return [...way, { text: "Agents" }];
  return [...way.slice(0, -1), { text: way.at(-1)!.text }];
}

export function HubBar({ name, project = "", symbol, thread, runner, state, threads, acts = [], since, alone }: HubBarProps) {
  const place = useHubPlace((held) => held.place);
  const wide = useHubWide((held) => held.wide);
  const away = useHubState((held) => held.state) === "away";
  const mark = state && ["working", "needs-you", "failed"].includes(state) && <span className="crumb-mark"><StateMark state={threadMark(state === "failed" ? "dead" : state)} /></span>;
  return (
    <header className="crumb-bar hub-bar">
      {wide && !alone ? (
        <nav className="crumb" aria-label="Where you are">
          {(name === undefined ? hubCrumbs(place, project, thread) : [{ text: name } as Crumb]).map(({ text, href }, index) => (
            <Fragment key={index}>
              {index > 0 && <span className="crumb-sep" aria-hidden="true">›</span>}
              {href ? <a className="crumb-link" href={href}>{text}</a> : <h1 className="crumb-here" title={text}>{text}</h1>}
            </Fragment>
          ))}
          {name === undefined && place.page === "record" && !place.task && <>
            <span className="crumb-sep" aria-hidden="true">·</span>
            <a className="crumb-link" href="agents-thread:">Threads{threads?.open ? ` ${threads.open}` : ""}</a>
          </>}
          {mark}
          {runner && <span className="crumb-runner">on {runner}</span>}
        </nav>
      ) : <NarrowBar {...{ name, project, symbol, thread, runner, threads, alone, mark }} place={place} />}
      {acts.length > 0 && <BarMenu acts={acts} />}
      {away && <div className="hub-away" role="status">{hubName(location.hostname)} does not answer{since ? ` · ${since}` : ""}</div>}
    </header>
  );
}

function NarrowBar({ name, project, symbol, thread, runner, threads, alone, mark, place }: Pick<HubBarProps, "name" | "project" | "symbol" | "thread" | "runner" | "threads" | "alone"> & { mark: ReactNode; place: Place }) {
  const own = name === undefined;
  const [title, under] = !own ? [name]
    : place.page === "threads" ? ["Threads", project]
    : place.page === "subagents" ? ["Agents", place.task ? thread ?? place.task : project]
    : place.task ? [thread ?? place.task, `${project}${runner ? ` · on ${runner}` : ""}`] : [project];
  const waits = threads?.waiting ? `, ${threads.waiting} ${threads.waiting === 1 ? "needs" : "need"} you` : "";
  return (
    <>
      {!alone && above(place) !== undefined && <button type="button" className="hub-icon" aria-label="Back" title="Back" onClick={goBack}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M12.5 4l-6 6 6 6" /></svg></button>}
      {own && place.page === "record" && !place.task && symbol}
      <div className="hub-title">
        <h1><span title={title}>{title}</span>{mark}</h1>
        {under && <span className="hub-under">{under}</span>}
      </div>
      {threads && (
        <button type="button" className="hub-icon" aria-label={`Threads, ${threads.open} open${waits}`} title="Threads" onClick={() => goPlace({ base: place.base, page: "threads" })}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5l1.3 1.3L6.8 3.8M3 10.5l1.3 1.3 2.5-2.5M3 16l1.3 1.3 2.5-2.5M10 5h7M10 10.5h7M10 16h7" /></svg>
          <span className="hub-count">{threads.open || ""}</span>
          {threads.waiting > 0 && <span className="hub-dot" />}
        </button>
      )}
    </>
  );
}

function BarMenu({ acts }: { acts: BarAct[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const press = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", press);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", press); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <div className="hub-more" ref={box}>
      <button type="button" className="hub-icon" aria-label="More" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4.5 10h.01M10 10h.01M15.5 10h.01" className="dots" /></svg>
      </button>
      {open && (
        <div className="pop more-pop" role="menu">
          {acts.map(({ label, count, run }) => (
            <button key={label} type="button" role="menuitem" className="it" onClick={() => { setOpen(false); run(); }}>{label}{count ? <small>{count}</small> : null}</button>
          ))}
        </div>
      )}
    </div>
  );
}
