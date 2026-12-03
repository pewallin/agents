import { useEffect, useRef, useState } from "react";
import { APP_HANDLERS, appHandler, PAGE_EVENTS } from "./bridge";

/** Text spoken into the field goes after what is there, a space between. */
export function withDictation(current: string, text: string): string {
  const spoken = text.trim();
  if (!spoken) return current;
  if (!current || /\s$/.test(current)) return current + spoken;
  return `${current} ${spoken}`;
}

export type DictationState = "idle" | "recording" | "transcribing";

/** Dictation by Agents Next: the field's microphone asks the app to record, the app's chosen
 *  transcription provider writes it down, and the words come back into the field. Its state and
 *  its text arrive as `agents-next-dictation` events; outside the app there is no microphone. */
export function useAppDictation(onText: (text: string) => void): { available: boolean; state: DictationState; error: string | null; toggle: () => void } {
  const handler = appHandler(APP_HANDLERS.dictation);
  const [state, setState] = useState<DictationState>("idle");
  const [error, setError] = useState<string | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  useEffect(() => {
    const onEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ state?: DictationState; text?: string; error?: string }>).detail ?? {};
      if (detail.state) setState(detail.state);
      setError(detail.error ?? null);
      if (detail.text) onTextRef.current(detail.text);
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

