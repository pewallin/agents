import { useEffect, useRef, useState } from "react";
import { APP_HANDLERS, appHandler, PAGE_EVENTS } from "./bridge";

/** Where a dictation's words go in the field: they start where the caret was when it began,
 *  `placed` is what of them stands in the field now (with the spaces that join it to the text
 *  around), and `consumed` counts the words an edit of the user's already settled, so later
 *  words go on from where the edit left off. */
export interface SpokenSpot {
  start: number;
  placed: string;
  consumed: number;
}

export function spotAt(draft: string, caret: number | null | undefined): SpokenSpot {
  const start = caret == null ? draft.length : Math.max(0, Math.min(caret, draft.length));
  return { start, placed: "", consumed: 0 };
}

function words(text: string): string[] {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

/** The field with what was said so far in its place, the text around it kept as it is: a space
 *  joins the words to the text before and after. `caret` is the end of the words. */
export function placeSpoken(draft: string, spot: SpokenSpot, spoken: string): { draft: string; spot: SpokenSpot; caret: number } {
  const text = words(spoken).slice(spot.consumed).join(" ");
  const before = draft.slice(0, spot.start);
  const after = draft.slice(spot.start + spot.placed.length);
  if (!text) return { draft: before + after, spot: { ...spot, placed: "" }, caret: spot.start };
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = after && !/^\s/.test(after) ? " " : "";
  const placed = lead + text + trail;
  return { draft: before + placed + after, spot: { ...spot, placed }, caret: spot.start + lead.length + text.length };
}

/** Where the caret goes when the words change: with them when it was in or at the end of them,
 *  along with the text after them, and left alone before them. */
export function caretAfterPlacing(caret: number, before: SpokenSpot, placedCaret: number, after: SpokenSpot): number {
  const end = before.start + before.placed.length;
  if (caret < before.start) return caret;
  if (caret > end) return caret + after.placed.length - before.placed.length;
  return placedCaret;
}

/** The user edited the field while words stream in. An edit before them moves them along; one
 *  after them leaves them be; one that touches them settles what is there as the user left it,
 *  and the words said next go in where the edit ended. `spoken` is everything said so far. */
export function followEdit(previous: string, next: string, spot: SpokenSpot, spoken: string): SpokenSpot {
  let prefix = 0;
  const shortest = Math.min(previous.length, next.length);
  while (prefix < shortest && previous[prefix] === next[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < shortest - prefix && previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix += 1;
  const editEnd = previous.length - suffix;
  const end = spot.start + spot.placed.length;
  if (editEnd <= spot.start) return { ...spot, start: spot.start + next.length - previous.length };
  if (prefix > end) return spot;
  // After the settled words, or after the edit when it reached past them.
  return { start: Math.max(next.length - suffix, end + next.length - previous.length), placed: "", consumed: words(spoken).length };
}

/** The text a dictation ends with. The app's final text comes from a model that heard the whole
 *  recording, so it is worded differently from the live words: it replaces them. But once the
 *  user's edit has settled some of the live words, the final text cannot be lined up with what is
 *  left, so the live words stand as they are. */
export function endingText(final: string, spoken: string, spot: SpokenSpot): string {
  return spot.consumed > 0 ? spoken : final;
}

/** The field's height for its text, up to `limit`. Right after a dictation's final text replaced
 *  the live words it does not shrink below `held` (its height before), so the field holds still
 *  when the final text is a line shorter; the next edit lets it fit again. */
export function fieldHeight(scrollHeight: number, limit: number, held: number): number {
  return Math.max(Math.min(scrollHeight, limit), Math.min(held, limit));
}

/** The words of a dictation that are not final yet, as a stretch of the field: they stand dimmed
 *  until the final text takes their place (`done`), then turn the field's colour. */
export interface SpokenMark {
  start: number;
  end: number;
  done: boolean;
}

/** The stretch the words placed at `spot` take, without the spaces that join them to the text
 *  around; none while nothing of them stands in the field. */
export function spokenMark(spot: SpokenSpot | null, done = false): SpokenMark | null {
  if (!spot) return null;
  const lead = spot.placed.length - spot.placed.trimStart().length;
  const text = spot.placed.trim();
  if (!text) return null;
  return { start: spot.start + lead, end: spot.start + lead + text.length, done };
}

/** The field's text cut around the mark: before, the marked words, after. None when the mark no
 *  longer lies inside the text (the field was cleared meanwhile). */
export function markedParts(draft: string, mark: SpokenMark | null): [string, string, string] | null {
  if (!mark || mark.start < 0 || mark.end > draft.length || mark.start >= mark.end) return null;
  return [draft.slice(0, mark.start), draft.slice(mark.start, mark.end), draft.slice(mark.end)];
}

export type DictationState = "idle" | "recording" | "transcribing";

/** What Send does to a dictation: nothing is said into the field, so the message goes; it is being
 *  listened to, so the microphone closes as a click on it does and the message goes when the words
 *  are written down; or it is being written down already (or the message waits already), so the
 *  message waits. */
export function sendDuring(state: DictationState, waiting: boolean): "send" | "stop" | "wait" {
  if (waiting) return "wait";
  return state === "idle" ? "send" : state === "recording" ? "stop" : "wait";
}

/** What becomes of a message that waits for its words: it goes with the final text in it, and stays
 *  in the field with what stands there when the words could not be written down. */
export function waitingSend(state: DictationState, error: string | null): "wait" | "send" | "keep" {
  if (state !== "idle") return "wait";
  return error ? "keep" : "send";
}

export interface DictationHandlers {
  /** A dictation begins: words will follow. */
  onStart: () => void;
  /** Everything said so far, while it is spoken. */
  onLive: (text: string) => void;
  /** The whole text, final; `undefined` when the dictation ended without one. */
  onEnd: (text: string | undefined) => void;
}

/** Dictation by Agents Next: the field's microphone asks the app to listen, and the words come
 *  back into the field: while they are spoken (`live`, all said so far) when the chosen provider
 *  streams, and as the final `text` when it stops. Its state and its text arrive as
 *  `agents-next-dictation` events; outside the app there is no microphone. */
export function useAppDictation(handlers: DictationHandlers): { available: boolean; state: DictationState; error: string | null; toggle: () => void } {
  const handler = appHandler(APP_HANDLERS.dictation);
  const [state, setState] = useState<DictationState>("idle");
  const [error, setError] = useState<string | null>(null);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const stateRef = useRef<DictationState>("idle");
  useEffect(() => {
    const onEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ state?: DictationState; text?: string; live?: string; error?: string }>).detail ?? {};
      if (detail.state === "recording" && stateRef.current === "idle") handlersRef.current.onStart();
      if (detail.live !== undefined) handlersRef.current.onLive(detail.live);
      if (detail.state === "idle" && stateRef.current !== "idle") handlersRef.current.onEnd(detail.text);
      else if (detail.text) {
        // A text for a dictation this page did not see begin (it loaded meanwhile).
        handlersRef.current.onStart();
        handlersRef.current.onEnd(detail.text);
      }
      if (detail.state) {
        stateRef.current = detail.state;
        setState(detail.state);
      }
      if (detail.state || detail.error) setError(detail.error ?? null);
    };
    window.addEventListener(PAGE_EVENTS.dictation, onEvent);
    return () => window.removeEventListener(PAGE_EVENTS.dictation, onEvent);
  }, []);
  return {
    available: Boolean(handler),
    state,
    error,
    toggle: () => handler?.postMessage({ action: "toggle" }),
  };
}
