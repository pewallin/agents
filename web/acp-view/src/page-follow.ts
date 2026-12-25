// Whether a project's or a thread's page follows its end as things arrive: on until the user
// scrolls up by any amount (a wheel, a key, a drag), on again once they are back at the very end.
// One flag for every part that grows the page (rows, a post coming in, the agent's text under
// Working), so nothing pulls the page back down while the user scrolls away from the bottom
// (Peter, 2026-12-04: it stuttered when he scrolled up from the end while an agent wrote).

/** `touched`: a finger is on the page. Nothing else moves it then: what comes is followed once the
 *  finger is gone, if the page is still at its end. */
export interface PageFollow { atEnd: boolean; touched?: boolean }

/** Whether the record page follows its end now. */
export const pageFollow: PageFollow = { atEnd: true };

/** What the follow rules read of the page's scroll. */
export interface ScrollBox { scrollTop: number; scrollHeight: number; clientHeight: number }

/** Whether the page is pulled past its end: a finger or a trackpad stretches it there, and it
 *  springs back by itself once let go. */
export function isPastEnd(scroll: ScrollBox, top = scroll.scrollTop): boolean {
  return top > scroll.scrollHeight - scroll.clientHeight + 1;
}

/** Scrolls to the end, unless the page is there or pulled past it: set then, it would jump under
 *  the finger, or cut its spring back short. It is at its end anyway as it springs back. */
export function toPageEnd(scroll: ScrollBox): void {
  if (scroll.scrollTop < scroll.scrollHeight - scroll.clientHeight) scroll.scrollTop = scroll.scrollHeight;
}

/** Whether what is in sight glides as the page goes to its end. Not while the reader moves it, and
 *  not as it springs back from past its end: the system moves it then, and a slide begun at each
 *  step of that pulled the rows the other way (Peter, 2026-12-23: choppy as he let go). */
export function glidesToEnd(follow: PageFollow, scroll: ScrollBox, still = false): boolean {
  return !still && !follow.touched && !isPastEnd(scroll);
}

/** Whether the page follows its end after a scroll. Following stops the moment the user moves up
 *  (not after some distance, which let growth pull the page back while they scrolled), and starts
 *  again at the very end. A move that comes with the page changing size is the page's, not the
 *  user's: it keeps following. So is the way back from past the end with no finger on it, also
 *  when the end has moved on meanwhile. */
export function followsAfterScroll(atEnd: boolean, scroll: ScrollBox, lastTop: number, resized: boolean, touched = false): boolean {
  const distance = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight;
  if (distance > 2 && !touched && isPastEnd(scroll, lastTop)) return atEnd;
  if (scroll.scrollTop < lastTop - 1 && distance > 2 && (!resized || touched)) return false;
  if (distance <= 2) return true;
  return atEnd;
}

/** How far above a post's first line the page holds when the post is longer than the page. */
export const POST_HOLD_MARGIN = 16;

/** Brings the scroll to its end while the page follows it. A post that arrives longer than the
 *  page is read from its start: the page follows only until the post's first line is near its top,
 *  stays there and stops following, as a reader at the end starts reading it (Peter, 2026-12-16:
 *  a long post swept past in under a second and left him at its end). `postTop` is where that
 *  post begins in the scroll, only while it is still below where the page shows; following comes
 *  back once the user is at the very end again. */
export function keepAtEnd(follow: PageFollow, scroll: ScrollBox | null, postTop: number | null = null): void {
  if (!follow.atEnd || follow.touched || !scroll) return;
  const hold = postTop === null ? null : Math.max(0, postTop - POST_HOLD_MARGIN);
  if (hold !== null && hold >= scroll.scrollTop && scroll.scrollHeight - scroll.clientHeight > hold) {
    scroll.scrollTop = hold;
    follow.atEnd = false;
    return;
  }
  toPageEnd(scroll);
}

/** Sending brings the page to its end, where the message shows, however far up it was read, and
 *  the page follows its end from there as the reply comes in (Peter, 2026-12-16: after a send
 *  from higher up the page stayed where it was, and the message was out of sight). */
export function followSent(follow: PageFollow, scroll: ScrollBox | null): void {
  follow.atEnd = true;
  keepAtEnd(follow, scroll);
}

/** The arrow over the field: whether it shows, and whether an open question is what it leads to. */
export interface WayDown { shows: boolean; question: boolean }

/** The arrow shows once the end is more than a third of a page away. `questionTop`: where the first
 *  open question that begins below what shows stands in the scroll. Only a question is told of: new
 *  text further down is no news. */
export function wayDown(scroll: ScrollBox, questionTop: number | null): WayDown {
  const shows = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > scroll.clientHeight / 3;
  return { shows, question: shows && questionTop !== null };
}

/** Where the arrow brings the page: a question's first line near the top, as a long post is held,
 *  or the end. `over`: what of the page's top the app's bar covers. */
export function wayDownTo(scroll: ScrollBox, questionTop: number | null, over = 0): number {
  const end = scroll.scrollHeight - scroll.clientHeight;
  return questionTop === null ? end : Math.min(end, Math.max(0, questionTop - POST_HOLD_MARGIN - over));
}
