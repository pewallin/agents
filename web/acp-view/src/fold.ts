// What a project's page shows follows its pane's height; there is no control to find (Peter,
// 2026-11-29). A tall pane has the top line and the whole prompt. A low one gives both rows back: the
// line goes, its way to the threads stands first in the prompt, and the prompt is one line with its
// settings under ⋯. Width never takes a row: the line and the prompt's own row drop words instead.
import { create } from "zustand";

/** Below `low` the page is compact, above `tall` it is whole; between them it stays as it is, so a
 *  pane resized around one height does not change back and forth. */
export const PAGE_HEIGHT = { low: 340, tall: 400 };

/** How long a size has to stand still before the page follows it: nothing changes during a drag. */
export const RESIZE_REST = 200;

export function compactAt(height: number, compact: boolean): boolean {
  if (height <= 0) return compact;
  if (height < PAGE_HEIGHT.low) return true;
  if (height >= PAGE_HEIGHT.tall) return false;
  return compact;
}

export interface PageSize { compact: boolean }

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
  const store = create<PageSize>(() => ({ compact: compactAt(deps.height(), false) }));
  let timer: unknown = null;
  const follow = () => {
    timer = null;
    const compact = compactAt(deps.height(), store.getState().compact);
    if (compact === store.getState().compact) return;
    if (deps.busy()) { timer = deps.after(RESIZE_REST, follow); return; }
    store.setState({ compact });
  };
  deps.onResize(() => {
    if (timer !== null) deps.cancel(timer);
    timer = deps.after(RESIZE_REST, follow);
  });
  return store;
}
