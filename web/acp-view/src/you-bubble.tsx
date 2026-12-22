// The bubble of a message you sent, the same one in Chat and on a project's and a thread's page. A
// long one folds to its first lines, fading into the bubble, as in Claude; Show more opens it.
import { createContext, useContext, useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { SentAttachments } from "./chips";
import type { SentAttachment } from "./session-state";

/** How tall a message of yours stands before it folds: six lines, never more than 400px. */
const FOLDED_LINES = 6;
const FOLDED_MAX_PX = 400;
/** A line or two more than the fold is not worth a toggle. */
const SPARE_LINES = 1.5;

/** Whether a text this tall folds, and to what height. */
export function youFold(textHeight: number, lineHeight: number): { folds: boolean; limit: number } {
  const limit = Math.min(Math.round(lineHeight * FOLDED_LINES), FOLDED_MAX_PX);
  return { folds: textHeight > limit + lineHeight * SPARE_LINES, limit };
}

/** How far the conversation scrolls as a bubble opens or folds, so what is read stands still: a
 *  bubble whose top is in view keeps its top; one folded from below its top keeps its toggle, and
 *  so everything after it, where it was. */
export function foldScroll(before: { top: number; toggle: number }, after: { top: number; toggle: number }, viewTop: number): number {
  return before.top >= viewTop ? after.top - before.top : after.toggle - before.toggle;
}

/** Told once a bubble has opened or folded, with whether the conversation is still at its end: a
 *  page that follows its end stops there, or it would scroll the opened text away. */
export const YouFoldContext = createContext<(atEnd: boolean) => void>(() => undefined);

export function YouBubble({ text, children, head, attachments = [], className = "", ...rest }: {
  /** The text as sent, which the fold is measured for; `children` draws it. */
  text: string;
  children: ReactNode;
  head?: ReactNode;
  attachments?: SentAttachment[];
  className?: string;
} & Omit<HTMLAttributes<HTMLDivElement>, "children">) {
  const bubble = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [fold, setFold] = useState<{ folds: boolean; limit: number } | null>(null);
  const [open, setOpen] = useState(false);
  const toggled = useContext(YouFoldContext);
  // Before the first paint, so a message never shows whole and then folds.
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const measure = () => {
      const next = youFold(element.scrollHeight, parseFloat(getComputedStyle(element).lineHeight) || 22);
      setFold((now) => (now && now.folds === next.folds && now.limit === next.limit ? now : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);

  const places = () => ({ top: bubble.current?.getBoundingClientRect().top ?? 0, toggle: toggle.current?.getBoundingClientRect().top ?? 0 });
  const pressed = useRef<{ top: number; toggle: number } | null>(null);
  useLayoutEffect(() => {
    const before = pressed.current;
    pressed.current = null;
    const scroll = bubble.current?.closest<HTMLElement>(".scroll");
    if (!before || !scroll) return;
    scroll.scrollTop += foldScroll(before, places(), scroll.getBoundingClientRect().top);
    toggled(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 2);
  }, [open]);

  const folds = fold?.folds ?? false;
  const folded = folds && !open;
  return (
    <div {...rest} ref={bubble} className={`you${className && ` ${className}`}${fold ? "" : " unmeasured"}${folds ? " folds" : ""}${folded ? " folded" : ""}`}>
      {head}
      {text && <div ref={body} className="you-body" style={folded ? { maxHeight: fold?.limit } : undefined}>{children}</div>}
      {attachments.length > 0 && <SentAttachments attachments={attachments} />}
      {folds && (
        // Its press is its own: a forwarded message's bubble is itself something to press.
        <button ref={toggle} type="button" className="you-more" aria-expanded={open}
          onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") event.stopPropagation(); }}
          onClick={(event) => { event.stopPropagation(); pressed.current = places(); setOpen(!open); }}>
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}
