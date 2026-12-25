// The field's two forms (Peter, 2026-12-25): one row at rest, and open with the row of settings
// under the text. On a phone it is one row until it is written in: it opens with the keyboard and
// goes back once the keyboard is down and nothing is in it. On a computer its pane's height decides
// (fold.ts), never a click: what is under the pointer stays where it is.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { fieldBusy, usePageSize } from "./fold";
import { FINGER } from "./phone";

/** The keyboard takes this long to go down, and a tap that moves the focus to one of the field's
 *  own buttons is over by then: the row never changes under a finger. */
export const FIELD_RESTS_MS = 300;
/** `--duration-base`: the time the field takes between its forms. */
export const FIELD_TURNS_MS = 180;

/** What the field has in it, or on its way there. */
export interface FieldHolds { text: boolean; files: boolean; dictating: boolean }

export function holdsAnything({ text, files, dictating }: FieldHolds): boolean {
  return text || files || dictating;
}

/** Whether the field is one row. `open`: a phone's field opened to be written in, not yet closed. */
export function isSlim({ finger, lowPane, open, holds }: { finger: boolean; lowPane: boolean; open: boolean; holds: FieldHolds }): boolean {
  return finger ? !open && !holdsAnything(holds) : lowPane;
}

/** What a phone's open field does once it has rested: `wait` while it is written in, a finger is
 *  down or a choice of its own is open, `keep` its form for what is in it, or `close`. */
export function afterRest({ focused, touched, choosing, holds }: { focused: boolean; touched: boolean; choosing: boolean; holds: FieldHolds }): "stay" | "wait" | "keep" | "close" {
  if (focused) return "stay";
  if (touched || choosing) return "wait";
  return holdsAnything(holds) ? "keep" : "close";
}

/** `turning`: on its way to a form, for as long as that is drawn. */
export interface FieldForm { slim: boolean; turning?: "opens" | "closes" }

/** A menu or a card of the field's is open, or one of its messages is being edited. */
const choosing = () => (document.activeElement instanceof HTMLSelectElement && document.activeElement.closest(".dock") !== null)
  || document.querySelector(".dock :is(.pop, .post-menu, .qd.editing)") !== null;

let turningUntil = 0;
/** Whether the field changes its form now: what stands over it glides along (glide.ts). */
export const fieldTurns = (): boolean => performance.now() < turningUntil;

export function useFieldForm(input: RefObject<HTMLTextAreaElement | null>, holds: FieldHolds): FieldForm {
  const lowPane = usePageSize((state) => state.slim);
  const [open, setOpen] = useState(false);
  const [turning, setTurning] = useState<FieldForm["turning"]>();
  const now = useRef(holds);
  now.current = holds;
  useEffect(() => {
    fieldBusy.current = () => holdsAnything(now.current) || choosing();
    return () => { fieldBusy.current = () => false; };
  }, []);
  useEffect(() => {
    const field = input.current;
    if (!FINGER || !field) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let touched = false;
    const touch = (event: TouchEvent) => { touched = event.touches.length > 0; };
    const rest = () => {
      // A keyboard the finger drew down leaves the field the page's active element, without the focus.
      const focused = document.activeElement === field && document.hasFocus();
      const next = afterRest({ focused, touched, choosing: choosing(), holds: now.current });
      if (next === "wait") timer = setTimeout(rest, FIELD_RESTS_MS);
      else if (next === "keep") setOpen(false);
      else if (next === "close") {
        // Or the next tap anywhere on the page gives it the focus for a moment, and it opens and closes.
        field.blur();
        clearTimeout(timer);
        setTurning("closes");
        timer = setTimeout(() => { setTurning(undefined); setOpen(false); }, FIELD_TURNS_MS);
      }
    };
    const opened = () => { clearTimeout(timer); setTurning((was) => (was === "closes" ? undefined : was)); setOpen(true); };
    const left = () => { clearTimeout(timer); timer = setTimeout(rest, FIELD_RESTS_MS); };
    field.addEventListener("focus", opened);
    field.addEventListener("blur", left);
    const passive = { capture: true, passive: true };
    for (const type of ["touchstart", "touchend", "touchcancel"] as const) window.addEventListener(type, touch, passive);
    return () => {
      clearTimeout(timer);
      field.removeEventListener("focus", opened);
      field.removeEventListener("blur", left);
      for (const type of ["touchstart", "touchend", "touchcancel"] as const) window.removeEventListener(type, touch, passive);
    };
  }, []);
  const slim = isSlim({ finger: FINGER, lowPane, open, holds });
  // Before the page is drawn, so the open field is never seen whole and then small again.
  const was = useRef(slim);
  if (was.current !== slim && FINGER) turningUntil = performance.now() + FIELD_TURNS_MS;
  useLayoutEffect(() => {
    if (was.current === slim) return;
    was.current = slim;
    if (!FINGER || slim) return;
    setTurning("opens");
    const timer = setTimeout(() => setTurning((what) => (what === "opens" ? undefined : what)), FIELD_TURNS_MS);
    return () => clearTimeout(timer);
  }, [slim]);
  return { slim, turning };
}
