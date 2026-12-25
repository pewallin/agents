// The bar over every page of a hub's (hub-pages.tsx), as the iPhone app has it: Back, where you are
// on up to two lines with the project under it, and Threads as an icon. A page opened from a Home
// Screen has no browser around it, so the bar is all the way there is. It is as high on every page,
// so nothing moves as the user goes between them.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { StateMark } from "./chips";
import { threadMark } from "./coordination";
import { hubName, useHubState } from "./hub-client";
import { above, goBack, goPlace, useHubPlace, useHubWide } from "./hub-place";

export interface BarAct { label: string; count?: number; run: () => void }

interface HubBarProps {
  title: string;
  /** What the page is under: a thread's project (and where it runs), an agents list's thread. */
  under?: string;
  /** Before the title: a project's symbol. */
  symbol?: ReactNode;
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

export function HubBar({ title, under, symbol, state, threads, acts = [], since, alone }: HubBarProps) {
  const place = useHubPlace((held) => held.place);
  const wide = useHubWide((held) => held.wide);
  const away = useHubState((held) => held.state) === "away";
  // Beside the Threads rows every page is one tap away; an agents list has only this way back.
  const back = !alone && above(place) !== undefined && (!wide || place.page === "subagents");
  const waits = threads?.waiting ? `, ${threads.waiting} ${threads.waiting === 1 ? "needs" : "need"} you` : "";
  return (
    <header className="crumb-bar hub-bar">
      {back && <button type="button" className="hub-icon" aria-label="Back" title="Back" onClick={goBack}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M12.5 4l-6 6 6 6" /></svg></button>}
      {symbol}
      <div className="hub-title">
        <h1>
          <span title={title}>{title}</span>
          {state && ["working", "needs-you", "failed"].includes(state) && <span className="crumb-mark"><StateMark state={threadMark(state === "failed" ? "dead" : state)} /></span>}
        </h1>
        {under && <span className="hub-under">{under}</span>}
      </div>
      {threads && !wide && (
        <button type="button" className="hub-icon" aria-label={`Threads, ${threads.open} open${waits}`} title="Threads" onClick={() => goPlace({ base: place.base, page: "threads" })}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5l1.3 1.3L6.8 3.8M3 10.5l1.3 1.3 2.5-2.5M3 16l1.3 1.3 2.5-2.5M10 5h7M10 10.5h7M10 16h7" /></svg>
          <span className="hub-count">{threads.open || ""}</span>
          {threads.waiting > 0 && <span className="hub-dot" />}
        </button>
      )}
      {acts.length > 0 && <BarMenu acts={acts} />}
      {away && <div className="hub-away" role="status">{hubName(location.hostname)} does not answer{since ? ` · ${since}` : ""}</div>}
    </header>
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
