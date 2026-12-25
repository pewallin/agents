// What a page shows follows its pane's height; there is no control to find (Peter, 2026-11-29). A
// tall pane has the top line and the whole field. A low one gives the field's rows back first: it
// is one row, its settings under ⋯ (Peter, 2026-12-25: small panes too gain from a smaller field).
// A lower one yet has no top line either, and its way to the threads stands first in the field.
// Width never takes a row: the line and the field's own row drop words instead.
import { create } from "zustand";

/** Below `low` a page gives something up, above `tall` it has it; between them it stays as it is,
 *  so a pane resized around one height does not change back and forth. */
export interface Heights { low: number; tall: number }

/** A project's page without its top line. */
export const PAGE_HEIGHT: Heights = { low: 340, tall: 400 };

/** The field as one row. */
export const FIELD_HEIGHT: Heights = { low: 520, tall: 580 };

/** How long a size has to stand still before the page follows it: nothing changes during a drag. */
export const RESIZE_REST = 200;

export function lowAt(height: number, was: boolean, { low, tall }: Heights): boolean {
  if (height <= 0) return was;
  if (height < low) return true;
  if (height >= tall) return false;
  return was;
}

/** `compact`: no top line. `slim`: the field is one row. */
export interface PageSize { compact: boolean; slim: boolean }

export function sizeAt(height: number, was: PageSize): PageSize {
  return { compact: lowAt(height, was.compact, PAGE_HEIGHT), slim: lowAt(height, was.slim, FIELD_HEIGHT) };
}

export interface PageSizeDeps {
  height: () => number;
  onResize: (listener: () => void) => void;
  /** Something is being written (text, a picture, a word an input method is composing, a dictation,
   *  an open menu): the prompt stays as it is until that is over. */
  busy: () => boolean;
  after: (ms: number, run: () => void) => unknown;
  cancel: (timer: unknown) => void;
}

/** The size of the page, followed once it rests and nothing is being written. */
export function makePageSize(deps: PageSizeDeps) {
  const store = create<PageSize>(() => sizeAt(deps.height(), { compact: false, slim: false }));
  let timer: unknown = null;
  const follow = () => {
    timer = null;
    const was = store.getState();
    const now = sizeAt(deps.height(), was);
    if (now.compact === was.compact && now.slim === was.slim) return;
    if (deps.busy()) { timer = deps.after(RESIZE_REST, follow); return; }
    store.setState(now);
  };
  deps.onResize(() => {
    if (timer !== null) deps.cancel(timer);
    timer = deps.after(RESIZE_REST, follow);
  });
  return store;
}

/** Whether something is being written or chosen in the field (composer.tsx keeps it), which the
 *  page's size waits for: what you type is never moved or hidden. */
export const fieldBusy: { current: () => boolean } = { current: () => false };

/** The page's own size. */
export const usePageSize = makePageSize({
  height: () => (typeof window === "undefined" ? 0 : window.innerHeight),
  onResize: (listener) => { if (typeof window !== "undefined") window.addEventListener?.("resize", listener); },
  busy: () => fieldBusy.current(),
  after: (ms, run) => setTimeout(run, ms),
  cancel: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
});
