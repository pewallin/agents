// What an agent asks the user to choose between (agents ask --user --choice, the ask tool's
// questions), and what an answer says of it. Pure: the CLI checks and keeps a question with it, and
// the page that draws one imports it too (web/acp-view/src/question-card.tsx).
//
// An answer is always words: a press sends the answer's label, which is what its agent reads. Which
// answers were chosen is read back from those words, by one rule, so "B" written in the field marks
// the same row as a press on it.

export interface Choice { label: string; detail?: string }

export interface Asked {
  /** The sentence that asks. */
  text: string;
  choices: Choice[];
  /** Its place in `choices`, from 0. */
  recommended?: number;
  /** Several answers may be chosen. */
  multi?: boolean;
}

export const ASKED_LIMITS = { questions: 4, choices: 4, question: 200, label: 60, detail: 140 };

const line = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");

/** `<label>: <detail>`, as --choice takes an answer. */
export function choiceOf(value: string): Choice {
  const text = line(value);
  const at = text.indexOf(": ");
  return at > 0 ? { label: text.slice(0, at).trim(), detail: text.slice(at + 2).trim() } : { label: text };
}

/** The questions as an agent gave them, checked: what is kept, or what is wrong with them in words
 *  the agent can act on. `recommended` is counted from 1 or is an answer's label. */
export function readAsked(given: unknown): { questions: Asked[]; error?: undefined } | { error: string } {
  if (!Array.isArray(given) || given.length === 0) return { error: "questions is a list of { question, choices: [{ label, detail }], recommended }." };
  if (given.length > ASKED_LIMITS.questions) return { error: `Ask at most ${ASKED_LIMITS.questions} questions at once; you gave ${given.length}.` };
  const questions: Asked[] = [];
  for (const [index, raw] of given.entries()) {
    const which = given.length > 1 ? `Question ${index + 1}` : "The question";
    const entry = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const text = line(entry.question ?? entry.text);
    if (!text) return { error: `${which} has no question: give the one sentence that asks.` };
    if (text.length > ASKED_LIMITS.question) return { error: `${which} is ${text.length} characters, at most ${ASKED_LIMITS.question}: keep the sentence that asks, and put what it rests on in the background.` };
    const choices = (Array.isArray(entry.choices) ? entry.choices : []).map((choice): Choice => {
      if (typeof choice === "string") return choiceOf(choice);
      const { label, detail } = (choice ?? {}) as Record<string, unknown>;
      return { label: line(label), ...(line(detail) ? { detail: line(detail) } : {}) };
    });
    if (choices.length < 2 || choices.length > ASKED_LIMITS.choices) return { error: `${which} has ${choices.length} choices: give 2 to ${ASKED_LIMITS.choices}, or ask without choices when the user must write the answer.` };
    for (const { label, detail } of choices) {
      if (!label) return { error: `${which} has a choice without a label.` };
      if (label.length > ASKED_LIMITS.label) return { error: `The choice "${label.slice(0, 40)}…" is ${label.length} characters, at most ${ASKED_LIMITS.label}: a few words, and the rest in its detail (--choice "<label>: <detail>").` };
      if (detail && detail.length > ASKED_LIMITS.detail) return { error: `What "${label}" means is ${detail.length} characters, at most ${ASKED_LIMITS.detail}: put the rest in the background.` };
    }
    if (new Set(choices.map(({ label }) => key(label))).size < choices.length) return { error: `${which} has the same choice twice.` };
    let recommended: number | undefined;
    if (entry.recommended !== undefined && entry.recommended !== null) {
      const number = Number(entry.recommended);
      recommended = Number.isInteger(number) ? number - 1 : choices.findIndex(({ label }) => key(label) === key(String(entry.recommended)));
      if (!choices[recommended]) return { error: `${which}: recommended is the number of a choice, 1 to ${choices.length}, or its label.` };
    }
    questions.push({ text, choices, ...(recommended !== undefined ? { recommended } : {}), ...(entry.multi === true ? { multi: true } : {}) });
  }
  return { questions };
}

/** An answer as it is compared: any case and spacing, no full stop at its end. */
const key = (text: string) => text.replace(/\s+/g, " ").trim().replace(/[.!]$/, "").toLowerCase();

const SEPARATOR = "; ";

/** What is sent when `picks` are chosen: the label, or a numbered line for each question. */
export function answerText(questions: Asked[], picks: number[][]): string {
  const said = questions.map(({ choices }, index) => (picks[index] ?? []).map((pick) => choices[pick]?.label ?? "").filter(Boolean).join(SEPARATOR));
  return questions.length === 1 ? said[0] : said.map((text, index) => `${index + 1}. ${text}`).join("\n");
}

function picked({ choices, multi }: Asked, text: string): number[] | undefined {
  const one = (words: string) => {
    const said = key(words);
    const named = choices.findIndex(({ label }) => key(label) === said);
    return named >= 0 ? named : /^[a-d]$/.test(said) && choices[said.charCodeAt(0) - 97] ? said.charCodeAt(0) - 97 : -1;
  };
  const whole = one(text);
  if (whole >= 0) return [whole];
  if (!multi) return undefined;
  const several = text.split(SEPARATOR).map(one);
  return several.every((pick) => pick >= 0) ? [...new Set(several)] : undefined;
}

/** The choices an answer's words name, for each question; undefined when they say anything else:
 *  then it is an answer in the user's own words. */
export function picksOf(questions: Asked[] | undefined, text: string | undefined): number[][] | undefined {
  if (!questions?.length || !text?.trim()) return undefined;
  if (questions.length === 1) {
    const only = picked(questions[0], text);
    return only && [only];
  }
  const lines = text.trim().split(/\n+/);
  if (lines.length !== questions.length) return undefined;
  const picks = lines.map((said, index) => {
    const match = /^\s*(\d)[.):]?\s+(.*)$/.exec(said);
    return match && Number(match[1]) === index + 1 ? picked(questions[index], match[2]) : undefined;
  });
  return picks.every((pick) => pick !== undefined) ? picks as number[][] : undefined;
}

/** What a question asks in one line, where there is room for one (its card's text, a row). */
export function askedLine(questions: Asked[]): string {
  return questions.length > 1 ? `${questions[0].text} (+${questions.length - 1})` : questions[0].text;
}

/** A question as its agent is reminded of it beside the answer. */
export function askedInFull(questions: Asked[]): string {
  return questions.length > 1 ? questions.map(({ text }, index) => `${index + 1}. ${text}`).join(" ") : questions[0].text;
}
