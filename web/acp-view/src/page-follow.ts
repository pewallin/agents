// Whether a project's or a thread's page follows its end as things arrive: on until the user
// scrolls up by any amount (a wheel, a key, a drag), on again once they are back at the very end.
// One flag for every part that grows the page (rows, a post coming in, the agent's text under
// Working), so nothing pulls the page back down while the user scrolls away from the bottom
// (Peter, 2026-12-04: it stuttered when he scrolled up from the end while an agent wrote).

export interface PageFollow { atEnd: boolean }

/** What the follow rules read of the page's scroll. */
export interface ScrollBox { scrollTop: number; scrollHeight: number; clientHeight: number }

/** Whether the page follows its end after a scroll. Following stops the moment the user moves up
 *  (not after some distance, which let growth pull the page back while they scrolled), and starts
 *  again at the very end. A move that comes with the page changing size is the page's, not the
 *  user's: it keeps following. */
export function followsAfterScroll(atEnd: boolean, scroll: ScrollBox, lastTop: number, resized: boolean): boolean {
  const distance = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight;
  if (scroll.scrollTop < lastTop - 1 && distance > 2 && !resized) return false;
  if (distance <= 2) return true;
  return atEnd;
}

/** Brings the scroll to its end while the page follows it. */
export function keepAtEnd(follow: PageFollow, scroll: ScrollBox | null): void {
  if (follow.atEnd && scroll) scroll.scrollTop = scroll.scrollHeight;
}

/** Sending brings the page to its end, where the message shows, however far up it was read, and
 *  the page follows its end from there as the reply comes in (Peter, 2026-12-16: after a send
 *  from higher up the page stayed where it was, and the message was out of sight). */
export function followSent(follow: PageFollow, scroll: ScrollBox | null): void {
  follow.atEnd = true;
  keepAtEnd(follow, scroll);
}
