// Your own messages with their inline Markdown drawn (Peter, 2026-12-19): **bold**, *italic*,
// `code` and ~~struck~~, as an agent's reply draws them. Only inline marks: a message keeps its
// lines as typed (the bubble is pre-wrap), so a "# " or "1. " you type stays text, and a fenced
// block stays as written. It draws at once, with no module to wait for, so a sent bubble never
// changes its look a frame after it shows.
import { useMemo, type ReactNode } from "react";

export type Span =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong" | "em" | "strike"; children: Span[] };

const PUNCTUATION = /[!-/:-@[-`{-~\p{P}\p{S}]/u;
const SPACE = /\s/u;
const WORD = /[\p{L}\p{N}]/u;

function isSpace(char: string | undefined): boolean { return char === undefined || SPACE.test(char); }
function isPunctuation(char: string | undefined): boolean { return char !== undefined && PUNCTUATION.test(char); }

/** CommonMark's flanking rules: a run can open when text follows it, and close when text is before it. */
function canOpen(before: string | undefined, after: string | undefined, mark: string): boolean {
  if (isSpace(after)) return false;
  if (isPunctuation(after) && !isSpace(before) && !isPunctuation(before)) return false;
  // An underscore inside a word (snake_case_name) is never emphasis.
  return mark !== "_" || before === undefined || !WORD.test(before);
}

function canClose(before: string | undefined, after: string | undefined, mark: string): boolean {
  if (isSpace(before)) return false;
  if (isPunctuation(before) && !isSpace(after) && !isPunctuation(after)) return false;
  return mark !== "_" || after === undefined || !WORD.test(after);
}

function runLength(line: string, at: number): number {
  let end = at;
  while (line[end] === line[at]) end += 1;
  return end - at;
}

/** The inline spans of one line. */
function lineSpans(line: string): Span[] {
  const spans: Span[] = [];
  let text = "";
  const flush = () => { if (text) { spans.push({ kind: "text", text }); text = ""; } };
  let at = 0;
  while (at < line.length) {
    const char = line[at];
    if (char === "\\" && at + 1 < line.length && isPunctuation(line[at + 1])) {
      text += line[at + 1];
      at += 2;
      continue;
    }
    if (char === "`") {
      const fence = runLength(line, at);
      let close = line.indexOf("`".repeat(fence), at + fence);
      while (close !== -1 && runLength(line, close) !== fence) close = line.indexOf("`".repeat(fence), close + runLength(line, close));
      if (close === -1) { text += line.slice(at, at + fence); at += fence; continue; }
      let inner = line.slice(at + fence, close);
      if (inner.length > 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim()) inner = inner.slice(1, -1);
      flush();
      spans.push({ kind: "code", text: inner });
      at = close + fence;
      continue;
    }
    if (char === "*" || char === "_" || char === "~") {
      const run = runLength(line, at);
      const match = emphasis(line, at, run);
      if (match) {
        text += line.slice(at, at + run - match.size);
        flush();
        const children = lineSpans(match.inner);
        if (char === "~") spans.push({ kind: "strike", children });
        else if (match.size === 3) spans.push({ kind: "strong", children: [{ kind: "em", children }] });
        else spans.push({ kind: match.size === 2 ? "strong" : "em", children });
        at = match.end;
        continue;
      }
      text += line.slice(at, at + run);
      at += run;
      continue;
    }
    text += char;
    at += 1;
  }
  flush();
  return spans;
}

/** The emphasis a run of marks at `at` opens, if a run later in the line closes it: its size
 *  (1 italic, 2 bold, 3 both; ~~ only as 2), what it holds and where it ends. */
function emphasis(line: string, at: number, run: number): { size: number; inner: string; end: number } | null {
  const mark = line[at];
  const before = at > 0 ? line[at - 1] : undefined;
  const after = line[at + run];
  if (!canOpen(before, after, mark)) return null;
  const sizes = mark === "~" ? (run === 2 ? [2] : []) : [3, 2, 1].filter((size) => size <= run);
  for (const size of sizes) {
    const start = at + run;
    let close = start;
    while (close < line.length) {
      if (line[close] === "\\") { close += 2; continue; }
      if (line[close] === "`") {
        // A code span inside is skipped whole: its marks are its own.
        const fence = runLength(line, close);
        const end = line.indexOf("`".repeat(fence), close + fence);
        close = end === -1 ? close + fence : end + fence;
        continue;
      }
      if (line[close] !== mark) { close += 1; continue; }
      const length = runLength(line, close);
      const fits = mark === "~" ? length === 2 : length >= size;
      if (fits && close > start && canClose(line[close - 1], line[close + length], mark)) {
        // The closer is the run's last marks, so "**a *b***" closes the bold after the italic.
        const inner = line.slice(start, close + length - size);
        if (inner.trim()) return { size, inner, end: close + length };
      }
      close += length;
    }
  }
  return null;
}

/** The spans of a message: its lines as typed, each with its inline marks; a fenced block's lines
 *  stay as written. */
export function youSpans(text: string): Span[] {
  const spans: Span[] = [];
  let fenced = false;
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const fence = /^\s{0,3}(```|~~~)/.test(line);
    const own = fenced || fence ? [{ kind: "text", text: line } as Span] : lineSpans(line);
    if (fence) fenced = !fenced;
    if (index < lines.length - 1) own.push({ kind: "text", text: "\n" });
    for (const span of own) {
      const last = spans[spans.length - 1];
      if (span.kind === "text" && last?.kind === "text") spans[spans.length - 1] = { kind: "text", text: last.text + span.text };
      else spans.push(span);
    }
  });
  return spans;
}

function render(spans: Span[], plain: (text: string, key: number) => ReactNode): ReactNode[] {
  return spans.map((span, key) => {
    switch (span.kind) {
      case "text": return plain(span.text, key);
      case "code": return <code key={key}>{span.text}</code>;
      case "strong": return <strong key={key}>{render(span.children, plain)}</strong>;
      case "em": return <em key={key}>{render(span.children, plain)}</em>;
      case "strike": return <del key={key}>{render(span.children, plain)}</del>;
    }
  });
}

/** Text you typed with its inline marks drawn; `plain` draws the text between them (ticket chips). */
export function YouText({ text, plain = (part) => part }: { text: string; plain?: (text: string, key: number) => ReactNode }) {
  // Most messages have no mark at all, and draw as the plain text they are.
  const spans = useMemo(() => (/[*_~`]/.test(text) ? youSpans(text) : []), [text]);
  if (!spans.some((span) => span.kind !== "text")) return <>{plain(text, 0)}</>;
  return <>{render(spans, plain)}</>;
}
