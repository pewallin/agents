// What the agent last wrote while its turn runs, under the Working line of a project's or a
// thread's page (main.tsx LiveSaid, turns.ts latestSaid). Only the latest text shows: each one
// fades in over the one before, which fades out, and the box follows the new text's height over
// the same 120 ms, so the page slides instead of jumping (Peter, 2026-12-19). It is the work's own
// line (view.css .live-said), never a post. Its box goes, fading, when its post comes or the turn
// ends (said-leaving.ts).

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { SAID_ID } from "./said-leaving";

export interface Said { id: string; text: string; writing: boolean }

/** How long the text before the latest stays, fading out (a little over --duration-fast). */
const OUT_MS = 200;

export function LatestSaid({ said, box, render }: { said: Said; box: string; render: (text: string, writing: boolean) => ReactNode }) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [leaving, setLeaving] = useState<{ id: string; text: string } | null>(null);
  const shown = useRef(said);
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = said;
    if (before.id === said.id) return;
    setLeaving({ id: before.id, text: before.text });
    const timer = setTimeout(() => setLeaving(null), OUT_MS);
    return () => clearTimeout(timer);
  }, [said.id]);
  useLayoutEffect(() => {
    const box = outer.current;
    const text = inner.current;
    if (!box || !text) return;
    const follow = () => { box.style.height = `${text.getBoundingClientRect().height}px`; };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(text);
    return () => observer.disconnect();
  }, []);
  return (
    <div className="live-said" {...{ [SAID_ID]: box }}>
      <div className="live-said-box" ref={outer}>
        <div ref={inner}>
          <div key={said.id} className="say live-said-text">{render(said.text, said.writing)}</div>
        </div>
        {leaving && <div key={leaving.id} className="say live-said-text live-said-out" aria-hidden="true">{render(leaving.text, false)}</div>}
      </div>
    </div>
  );
}
