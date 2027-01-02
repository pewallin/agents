// A question with answers to press, where its agent asked it (Peter, 2027-01-01, the proposal's
// D1 A). Pressing answers: the last of several questions to be answered sends them all, and until
// then an answer can be changed. Only where a question takes several answers does a button say that
// they are all there. What the user writes in the field answers it too. Once answered only what was
// chosen stays under each question, as in Claude (Peter, 2027-01-02).
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { answerText, type Asked } from "../../../src/asked";
import { POINTER } from "./ask-card";
import { FINGER, feel } from "./phone";
import { coveredTop } from "./record-host-client";
import type { CardAnswer } from "./record-page";

const Check = () => <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2.8 7.4l2.8 2.8 5.6-6.4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>;

/** Yes and no, in the words an agent asks with. */
const YES = /^(yes|ja)\b/i, NO = /^(no|nej)\b/i;

/** What 👍 or 👎 on an open question answers: yes or no where those are its two choices, and 👍 what
 *  is recommended when every question has that. Nothing for what cannot be undone, which takes the
 *  choice itself. */
export function thumbPicks(questions: Asked[], up: boolean, final?: boolean): number[][] | undefined {
  if (final) return undefined;
  const [only] = questions, labels = only?.choices.map(({ label }) => label) ?? [];
  if (questions.length === 1 && labels.length === 2 && labels.some((label) => YES.test(label)) && labels.some((label) => NO.test(label))) return [[labels.findIndex((label) => (up ? YES : NO).test(label))]];
  return up && questions.every(({ recommended }) => recommended !== undefined) ? questions.map(({ recommended }) => [recommended!]) : undefined;
}

/** What is marked after a press on a choice, and whether that answers the questions: every one has
 *  an answer, and none takes more than one, where only the user knows when they are done. */
export function marksAfter(questions: Asked[], marked: number[][], asked: number, choice: number): { marked: number[][]; answers: boolean } {
  const after = questions.map((question, index) => {
    const own = marked[index] ?? [];
    if (index !== asked) return own;
    if (!question.multi) return [choice];
    return own.includes(choice) ? own.filter((each) => each !== choice) : [...own, choice].sort();
  });
  return { marked: after, answers: after.every((own) => own.length > 0) && !questions.some(({ multi }) => multi) };
}

export function QuestionCard({ head, final, questions, answer, time, background, files, send }: {
  /** Who asks: "The thread"; none where the line over it says so. */
  head?: string; /** What it asks for cannot be undone. */ final?: true; questions: Asked[]; answer?: CardAnswer; time?: string; background?: ReactNode; files?: ReactNode; send: (text: string) => void;
}) {
  const over = answer !== undefined;
  const [marked, setMarked] = useState<number[][]>(() => questions.map(() => []));
  // The row the pointer or the arrows are on, counted over all questions; none until one is.
  const [at, setAt] = useState<number | null>(null);
  const keys = head !== undefined;
  const atOnce = questions.length === 1 && !questions[0].multi;
  const rows = questions.flatMap((question, asked) => question.choices.map((_, choice) => ({ asked, choice })));
  const picks = answer ? answer.picks ?? [] : marked;
  const whole = questions.every((_, index) => marked[index]?.length);
  const some = questions.some(({ multi }) => multi);
  // One that is answered while it is read past, above the page's top, takes its height out of the
  // scroll, or what is read would move.
  const card = useRef<HTMLDivElement>(null);
  const was = useRef({ over, height: 0 });
  useLayoutEffect(() => {
    const element = card.current!, { height, top } = element.getBoundingClientRect(), before = was.current;
    was.current = { over, height };
    const scroll = element.closest(".scroll");
    if (over && !before.over && scroll && top + before.height < scroll.getBoundingClientRect().top + coveredTop()) scroll.scrollTop -= before.height - height;
  });
  const advised = questions.every(({ recommended }) => recommended !== undefined);

  const say = (chosen: number[][]) => { feel("answer"); send(answerText(questions, chosen)); };
  const press = (asked: number, choice: number) => {
    if (over) return;
    const after = marksAfter(questions, marked, asked, choice);
    // One question that did not get sent looks as it did before.
    if (!atOnce) setMarked(after.marked);
    if (after.answers) say(after.marked); else feel("answer");
  };

  // ↑ ↓ and ⏎ while the field is empty. Nothing is chosen before an arrow is pressed: ⏎ alone
  // answers nothing. No digits or letters: they begin an answer in words.
  const keyed = useRef<(event: KeyboardEvent) => void>(() => {});
  keyed.current = (event) => {
    const target = event.target as HTMLElement | null;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing) return;
    if (target?.tagName === "INPUT" || (target?.tagName === "TEXTAREA" && (target as HTMLTextAreaElement).value.length > 0)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setAt((now) => (now === null ? (event.key === "ArrowDown" ? 0 : rows.length - 1) : (now + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length));
    } else if (event.key === "Enter" && at !== null && !(target?.tagName === "BUTTON")) {
      event.preventDefault();
      press(rows[at].asked, rows[at].choice);
    } else if (event.key === "Escape" && at !== null) {
      event.preventDefault();
      setAt(null);
    }
  };
  useEffect(() => {
    // Several may stand in the project's chat: the arrows are the page's own question's alone.
    if (over || !keys) return;
    const key = (event: KeyboardEvent) => keyed.current(event);
    // Before the field: its own ⏎ and arrows are for what is written in it.
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [over, keys]);

  let row = -1;
  return (
    <div ref={card} className={`record-question${over ? " over" : ""}${atOnce ? "" : " several"}`} role="group" aria-label={over ? "Asked" : "Waits for your answer"} {...(over ? {} : { "data-waits": "" })}>
      {head && <div className="record-question-head">{!over && <span className="record-question-dot" aria-hidden="true" />}<span>{head} {over ? "asked" : "asks"} you</span></div>}
      {(background || files) && <div className="say">{background}{files}</div>}
      {questions.map((question, asked) => (
        <div className="asked" key={asked} role="group" aria-label={question.text}>
          <p className="asked-text">{questions.length > 1 ? `${asked + 1}. ` : ""}{question.text}</p>
          {(!over || Boolean(picks[asked]?.length)) && <div className="choices" onPointerLeave={() => { if (!over) setAt(null); }}>
            {question.choices.map((choice, index) => {
              row += 1;
              const own = row;
              const chosen = Boolean(picks[asked]?.includes(index));
              if (over && !chosen) return null;
              return (
                <button key={index} type="button" disabled={over} aria-pressed={atOnce && !over ? undefined : chosen}
                  className={`choice${!over && at === own ? " sel" : ""}${chosen ? " picked" : ""}`}
                  onPointerMove={(event) => { if (!over && event.pointerType !== "touch" && POINTER.count > 0) setAt(own); }}
                  onClick={() => press(asked, index)}>
                  <span className="k2" aria-hidden="true">{"ABCD"[index]}</span>
                  <span className="lbl">{choice.label}{question.recommended === index && <>{" "}<span className="advised">Recommended</span></>}
                    {choice.detail && <span className="detail">{choice.detail}</span>}</span>
                  {chosen ? <span className="end"><Check /></span> : !over && at === own ? <kbd aria-hidden="true">⏎</kbd> : !atOnce && <span className="end" />}
                </button>
              );
            })}
          </div>}
        </div>
      ))}
      <div className="asked-foot" role="status">
        {answer ? (answer.closed ?? `Answered ${time ?? ""}`.trim())
          : !atOnce && <>
            {advised && <button type="button" className="pbtn" onClick={() => say(questions.map(({ recommended }) => [recommended!]))}>All as Recommended</button>}
            {some && <button type="button" className="pbtn send" disabled={!whole} onClick={() => say(marked)}>Send Answers</button>}
          </>}
        {/* A thumb is an answer here; one that answers nothing points at the choices. */}
        {!over && !FINGER && <span className="reactions">{[true, false].map((up) => (
          <button key={String(up)} type="button" className="reaction" aria-label={up ? "Yes, as recommended" : "No"} onClick={() => { const chosen = thumbPicks(questions, up, final); if (chosen) say(chosen); else setAt(0); }}>{up ? "👍" : "👎"}</button>))}</span>}
      </div>
    </div>
  );
}
