import { describe, expect, it } from "vitest";
import { youSpans, type Span } from "./you-text";

/** A compact form of the spans: **b**, *i*, ~~s~~, `c` drawn back as tags. */
function shown(spans: Span[]): string {
  return spans.map((span) => {
    switch (span.kind) {
      case "text": return span.text;
      case "code": return `<c>${span.text}</c>`;
      case "strong": return `<b>${shown(span.children)}</b>`;
      case "em": return `<i>${shown(span.children)}</i>`;
      case "strike": return `<s>${shown(span.children)}</s>`;
    }
  }).join("");
}

const draw = (text: string) => shown(youSpans(text));

describe("your messages' inline Markdown", () => {
  it("draws bold, italic, code and struck text", () => {
    expect(draw("this is **bold** and *italic* and _also_")).toBe("this is <b>bold</b> and <i>italic</i> and <i>also</i>");
    expect(draw("__bold__ `npm test` ~~old~~")).toBe("<b>bold</b> <c>npm test</c> <s>old</s>");
    expect(draw("***both***")).toBe("<b><i>both</i></b>");
    expect(draw("**a *b* c**")).toBe("<b>a <i>b</i> c</b>");
    expect(draw("**a *b***")).toBe("<b>a <i>b</i></b>");
  });

  it("leaves marks that are not emphasis as typed", () => {
    expect(draw("2 * 3 * 4")).toBe("2 * 3 * 4");
    expect(draw("snake_case_name and other_name")).toBe("snake_case_name and other_name");
    expect(draw("rm *.log")).toBe("rm *.log");
    expect(draw("** not bold **")).toBe("** not bold **");
    expect(draw("a lone * star")).toBe("a lone * star");
    expect(draw("****")).toBe("****");
    expect(draw("~one~")).toBe("~one~");
  });

  it("keeps a code span's marks its own", () => {
    expect(draw("`**x**` and **`y`**")).toBe("<c>**x**</c> and <b><c>y</c></b>");
    expect(draw("**a `*` b**")).toBe("<b>a <c>*</c> b</b>");
    expect(draw("an `unclosed tick")).toBe("an `unclosed tick");
  });

  it("takes a backslash as the mark itself", () => {
    expect(draw("\\*not italic\\*")).toBe("*not italic*");
  });

  it("keeps lines as typed and marks within a line", () => {
    expect(draw("# not a heading\n1. **one**\n- *two*")).toBe("# not a heading\n1. <b>one</b>\n- <i>two</i>");
    expect(draw("**starts\nends**")).toBe("**starts\nends**");
  });

  it("leaves a fenced block as written", () => {
    expect(draw("look:\n```\n**x** _y_\n```\n**after**")).toBe("look:\n```\n**x** _y_\n```\n<b>after</b>");
  });
});
