// How a message of the user's went, as a small sign under its bubble with its word on hover (Peter,
// 2026-12-18: a sign, not a sentence; "Not sent" alone is said in words): ↳ for one steered into the
// turn under way (as Codex marks pending input), a clock for one queued for the turn's end. Thread
// pages, the agent view and its queue above the field share it.

export type MarkSign = "steered" | "steering" | "queued";

const WORDS: Record<MarkSign, string> = {
  steered: "Steered into the turn",
  steering: "Steering into the turn…",
  queued: "Queued for when the turn ends",
};

export function MarkIcon({ sign, title }: { sign: MarkSign; title?: string }) {
  const words = title ?? WORDS[sign];
  return (
    <span className={`mark-icon ${sign}`} title={words} aria-label={words} role="img">
      {sign === "queued"
        ? <svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.1" /><path d="M6 3.4V6l1.8 1.1" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" /></svg>
        : <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 2.2v4.3a1.3 1.3 0 0 0 1.3 1.3H9.6M7.6 5.6l2.1 2.2-2.1 2.2" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" /></svg>}
    </span>
  );
}
