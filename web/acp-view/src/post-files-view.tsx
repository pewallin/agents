// The files under a post or a question on a project's or a thread's page, and how they go when a
// later post shows them (filesOnce in record-page.ts): never so that what the user reads moves
// (Peter's rule: nothing jumps).
import { useLayoutEffect, useRef, useState } from "react";
import { FileStrip } from "./chips";
import { pageFollow } from "./page-follow";

const NONE: string[] = [];

/** How long the scroll is still before files out of sight are taken out: the page moves its scroll
 *  by their height then, which would stop a scroll under way. */
const SCROLL_REST_MS = 160;

/** Whether any of the element's row shows in the page's scroll. The whole row counts, not the files
 *  alone: a row partly above the top keeps its top in place, so what follows its files would move. */
function rowInSight(element: HTMLElement, scroll: HTMLElement): boolean {
  const row = (element.closest(".record-item") ?? element).getBoundingClientRect();
  const page = scroll.getBoundingClientRect();
  return row.bottom > page.top && row.top < page.bottom;
}

/** The files a post or a question shows. Those a later post shows from now on leave this one: on a
 *  page that follows its end in the same frame the new post comes in with them, so the room they
 *  took is the room they take there; on one read further up, which stands still, once their row is
 *  out of sight and the scroll rests. */
export function PostFiles({ files = NONE }: { files?: string[] }) {
  const [shown, setShown] = useState(files);
  const strip = useRef<HTMLDivElement>(null);
  const wanted = files.join("\n");
  const drawn = shown.join("\n");
  useLayoutEffect(() => {
    if (wanted === drawn) return;
    const element = strip.current;
    const scroll = element?.closest<HTMLElement>(".scroll");
    if (pageFollow.atEnd || !element || !scroll || shown.every((file) => files.includes(file))) { setShown(files); return; }
    let rest: ReturnType<typeof setTimeout>;
    const wait = () => {
      clearTimeout(rest);
      rest = setTimeout(() => { if (!rowInSight(element, scroll)) setShown(files); }, SCROLL_REST_MS);
    };
    wait();
    scroll.addEventListener("scroll", wait, { passive: true });
    return () => { clearTimeout(rest); scroll.removeEventListener("scroll", wait); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, drawn]);
  return shown.length ? <FileStrip paths={shown} ref={strip} /> : null;
}
