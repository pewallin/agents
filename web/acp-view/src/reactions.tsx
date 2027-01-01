// The user's reaction to what an agent said (Peter, 2027-01-01, the proposal's D4, D5): in the row
// its time has under it, whose room is there already. With a pointer 👍 👎 ❤️ and a face show as it
// is on the message; on a phone the face is always there, and a tap opens the quick ones over it.
// The face opens the system's own emojis. What was chosen stays, and a press on it takes it back.
import { useEffect, useRef, useState } from "react";
import { APP_HANDLERS, appHandler, HOSTED_APP } from "./bridge";
import { FINGER, feel, PHONE } from "./phone";
import { askApp } from "./record-host-client";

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
  const [open, setOpen] = useState(false);
  // What was chosen stands first, but never changes place under the pointer that chose it.
  const [first, setFirst] = useState(emoji);
  useEffect(() => {
    const row = ref.current?.closest(".record-item");
    if (!row?.matches(":hover")) { setFirst(emoji); return; }
    const left = () => setFirst(emoji);
    row.addEventListener("pointerleave", left, { once: true });
    return () => row.removeEventListener("pointerleave", left);
  }, [emoji]);
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("pointerdown", away, true); window.removeEventListener("keydown", key); };
  }, [open]);
  const choose = (chosen: string) => { setOpen(false); feel("answer"); react(chosen === emoji ? undefined : chosen); };
  const pick = () => {
    if (PHONE) {
      setOpen(false);
      (window as unknown as Record<string, unknown>)[HOSTED_APP.emoji] = (text: unknown) => { const sign = lastEmoji(String(text)); if (sign) choose(sign); };
      void askApp({ ask: "emoji" });
      return;
    }
    // The system writes the emoji where the caret is: a field of its own, unseen, at the face.
    field.current?.focus();
    appHandler(APP_HANDLERS.record)?.postMessage({ action: "emojis" });
  };
  const button = (each: string) => (
    <button key={each} type="button" className={`reaction${each === emoji ? " chosen" : ""}`} aria-pressed={each === emoji} aria-label={named(each, emoji)} title={each === emoji ? "Take back" : undefined} onClick={() => choose(each)}>{each}</button>
  );
  if (FINGER) {
    return (
      <span className="reactions" ref={ref}>
        {emoji && button(emoji)}
        <button type="button" className="reaction face" aria-label="React" aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(!open)}><Face /></button>
        {open && <span className="reaction-card" role="group" aria-label="Reactions">
          {MORE.map(button)}
          {PICKS && <button type="button" className="reaction face" aria-label="More emojis" onClick={pick}><Face /></button>}
        </span>}
      </span>
    );
  }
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
