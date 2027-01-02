// The user's reaction to what an agent said (Peter, 2027-01-01, the proposal's D4, D5): in the row
// its time has under it, whose room is there already. With a pointer 👍 👎 ❤️ and a face show as it
// is on the message. The face opens the system's own emojis. What was chosen stays, and a press on it
// takes it back. On a phone a message is held for them (Peter, 2027-01-02), and what was chosen sits
// on the edge of the message's ground.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { APP_HANDLERS, appHandler, HOSTED_APP } from "./bridge";
import { feel, PHONE } from "./phone";
import { askApp, coveredTop } from "./record-host-client";

const QUICK = ["👍", "👎", "❤️"];
const MORE = [...QUICK, "🎉", "👀"];
/** The system's emojis are the app's to open: on the Mac and the iPhone. */
const PICKS = PHONE || (typeof window !== "undefined" && /Mac/.test(navigator.platform) && Boolean(appHandler(APP_HANDLERS.record)));

const Face = () => <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d="M5.6 9.6c.6.9 1.4 1.3 2.4 1.3s1.8-.4 2.4-1.3" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" /><circle cx="6" cy="6.7" r=".8" fill="currentColor" /><circle cx="10" cy="6.7" r=".8" fill="currentColor" /></svg>;

/** The last sign of what a keyboard or the system's emojis wrote, when it is an emoji. */
export function lastEmoji(text: string): string | undefined {
  const sign = [...new Intl.Segmenter().segment(text)].at(-1)?.segment;
  return sign && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(sign) ? sign : undefined;
}

const named = (emoji: string, chosen: string | undefined) => (emoji === chosen ? `Take back ${emoji}` : `React with ${emoji}`);

export function Reactions({ emoji, react }: { emoji?: string; react: (emoji?: string) => void }) {
  const ref = useRef<HTMLSpanElement>(null);
  const field = useRef<HTMLInputElement>(null);
  // What was chosen stands first, but never changes place under the pointer that chose it.
  const [first, setFirst] = useState(emoji);
  useEffect(() => {
    const row = ref.current?.closest(".record-item");
    if (!row?.matches(":hover")) { setFirst(emoji); return; }
    const left = () => setFirst(emoji);
    row.addEventListener("pointerleave", left, { once: true });
    return () => row.removeEventListener("pointerleave", left);
  }, [emoji]);
  const choose = (chosen: string) => react(chosen === emoji ? undefined : chosen);
  // The system writes the emoji where the caret is: a field of its own, unseen, at the face.
  const pick = () => {
    field.current?.focus();
    appHandler(APP_HANDLERS.record)?.postMessage({ action: "emojis" });
  };
  const button = (each: string) => (
    <button key={each} type="button" className={`reaction${each === emoji ? " chosen" : ""}`} aria-pressed={each === emoji} aria-label={named(each, emoji)} title={each === emoji ? "Take back" : undefined} onClick={() => choose(each)}>{each}</button>
  );
  const row = first ? [first, ...QUICK.filter((each) => each !== first)] : QUICK;
  return (
    <span className="reactions" ref={ref}>
      {(emoji && !row.includes(emoji) ? [...row, emoji] : row).map(button)}
      {PICKS && <>
        <button type="button" className="reaction face" aria-label="More emojis" title="More emojis" onClick={pick}><Face /></button>
        <input ref={field} className="reaction-field" aria-hidden="true" tabIndex={-1} onInput={(event) => {
          const sign = lastEmoji(event.currentTarget.value);
          event.currentTarget.value = "";
          event.currentTarget.blur();
          if (sign) choose(sign);
        }} />
      </>}
    </span>
  );
}

/** How long a message is held before its reactions come: the system's own time for a long press. */
const HOLD_MS = 500;
/** A finger that has gone further than this scrolls. */
const STILL_PX = 10;
/** What has a press or a hold of its own in a message. */
const OWN_PRESS = "a[href], button, input, summary";

/** Tells when a finger rests on `post`'s words: where it is. The lift after it presses nothing. */
function whenHeld(post: HTMLElement, held: (at: { x: number; y: number }) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let from = { x: 0, y: 0 };
  let opened = false;
  const stop = () => { clearTimeout(timer); timer = undefined; };
  const down = (event: TouchEvent) => {
    stop();
    opened = false;
    const target = event.target as Element;
    if (event.touches.length !== 1 || "selecting" in post.dataset || target.closest(OWN_PRESS) || !target.closest(".words, .plain")) return;
    from = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    timer = setTimeout(() => { timer = undefined; opened = true; held(from); }, HOLD_MS);
  };
  const move = (event: TouchEvent) => {
    const { clientX, clientY } = event.touches[0];
    if (Math.hypot(clientX - from.x, clientY - from.y) > STILL_PX) stop();
  };
  const up = (event: TouchEvent) => { stop(); if (opened) event.preventDefault(); };
  post.addEventListener("touchstart", down, { passive: true });
  post.addEventListener("touchmove", move, { passive: true });
  post.addEventListener("touchend", up);
  post.addEventListener("touchcancel", stop);
  return () => {
    stop();
    post.removeEventListener("touchstart", down);
    post.removeEventListener("touchmove", move);
    post.removeEventListener("touchend", up);
    post.removeEventListener("touchcancel", stop);
  };
}

/** Where the card stands for a finger at `at`: over it and clear of it, under it where there is no
 *  room, always whole within the page. `byButton`: from the message's foot, so under it first. */
export function cardPlace(at: { x: number; y: number; byButton?: true }, card: { width: number; height: number }, page: { width: number; top: number; bottom: number }): { left: number; top: number } {
  const CLEAR = 20;
  const SIDE = 8;
  const over = at.y - CLEAR - card.height;
  const under = at.y + CLEAR;
  const top = at.byButton ? (under + card.height <= page.bottom - SIDE ? under : over) : over >= page.top + SIDE ? over : under;
  return {
    left: Math.max(SIDE, Math.min(at.x - card.width / 2, page.width - SIDE - card.width)),
    top: Math.max(page.top + SIDE, Math.min(top, page.bottom - SIDE - card.height)),
  };
}

/** Lets the system's own selection take over the message, all of it marked to begin with, until
 *  nothing in it is marked. */
function selectText(post: HTMLElement): void {
  const words = post.querySelector(":scope > .words, :scope > .plain");
  const selection = window.getSelection();
  if (!words || !selection) return;
  post.dataset.selecting = "";
  selection.selectAllChildren(words);
  const changed = () => {
    if (!selection.isCollapsed && post.contains(selection.anchorNode)) return;
    delete post.dataset.selecting;
    document.removeEventListener("selectionchange", changed);
  };
  // The first change is this one.
  requestAnimationFrame(() => document.addEventListener("selectionchange", changed));
}

/** A message's reaction on a phone, last in its `.record-post` after the words: holding the words
 *  opens the emojis with Copy and Select Text, and what was chosen sits on the ground's lower edge,
 *  where a tap opens them again. Without one a button no eye sees is there for VoiceOver. */
export function HeldReactions({ emoji, text, react }: { emoji?: string; text: string; react: (emoji?: string) => void }) {
  const edge = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ x: number; y: number; byButton?: true } | null>(null);
  // One that was there as the page opened does not come in.
  const [there] = useState(emoji);
  useEffect(() => whenHeld(edge.current!.parentElement!, (place) => { feel("hold"); setAt(place); }), []);
  useLayoutEffect(() => {
    const post = edge.current!.parentElement!;
    if (!at || !card.current) return;
    const { width, height } = card.current.getBoundingClientRect();
    const place = cardPlace(at, { width, height }, { width: window.innerWidth, top: coveredTop(), bottom: window.innerHeight });
    card.current.style.left = `${place.left}px`;
    card.current.style.top = `${place.top}px`;
    if (at.byButton) card.current.querySelector("button")?.focus();
    post.dataset.held = "";
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setAt(null); };
    window.addEventListener("keydown", key);
    return () => { delete post.dataset.held; window.removeEventListener("keydown", key); };
  }, [at]);
  const choose = (chosen: string) => { setAt(null); feel("answer"); react(chosen === emoji ? undefined : chosen); };
  const pick = () => {
    setAt(null);
    (window as unknown as Record<string, unknown>)[HOSTED_APP.emoji] = (sent: unknown) => { const sign = lastEmoji(String(sent)); if (sign) choose(sign); };
    void askApp({ ask: "emoji" });
  };
  const close = () => { setAt(null); if (at?.byButton) opener.current?.focus(); };
  const shown = emoji && !MORE.includes(emoji) ? [emoji, ...MORE.slice(0, -1)] : MORE;
  return (
    <div className="ground-edge" ref={edge}>
      <button ref={opener} type="button" className={`reaction-badge${emoji ? "" : " unseen"}${emoji && emoji !== there ? " comes" : ""}`} key={emoji ?? ""}
        aria-haspopup="dialog" aria-expanded={at !== null} aria-label={emoji ? `Your reaction: ${emoji}` : "React"}
        onClick={(event) => { const { left, top, width } = event.currentTarget.getBoundingClientRect(); setAt({ x: left + width / 2, y: top + 12, byButton: true }); }}>{emoji}</button>
      {at && createPortal(
        <>
          <button type="button" className="held-away" aria-label="Close" onClick={close} onTouchMove={close} />
          <div ref={card} className="held-card" role="dialog" aria-modal="true" aria-label="React to the message">
            <div className="held-emojis">
              {shown.map((each) => (
                <button key={each} type="button" className={`reaction${each === emoji ? " chosen" : ""}`} aria-pressed={each === emoji} aria-label={named(each, emoji)} onClick={() => choose(each)}>{each}</button>
              ))}
              {PICKS && <button type="button" className="reaction face" aria-label="More emojis" onClick={pick}><Face /></button>}
            </div>
            <button type="button" className="held-row" onClick={() => { setAt(null); void navigator.clipboard.writeText(text); }}>Copy</button>
            <button type="button" className="held-row" onClick={() => { setAt(null); selectText(edge.current!.parentElement!); }}>Select Text</button>
          </div>
        </>, document.body)}
    </div>
  );
}
