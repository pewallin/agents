import { describe, expect, it } from "vitest";
import { appended, quoted } from "./compose";

describe("quoted", () => {
  it("quotes each line of the selection below the draft", () => {
    expect(quoted("first\nsecond\n", "")).toBe("> first\n> second\n\n");
    expect(quoted("a\n\nb", "Look here  ")).toBe("Look here\n\n> a\n>\n> b\n\n");
  });

  it("leaves the draft alone for an empty selection", () => {
    expect(quoted("  \n", "draft")).toBe("draft");
  });
});

describe("appended", () => {
  it("puts the app's text below the draft with room to write under it", () => {
    expect(appended("The element I picked:\n\n- Selector: `p`\n", "")).toBe("The element I picked:\n\n- Selector: `p`\n\n");
    expect(appended("Picked\n", "Why is this blue?  ")).toBe("Why is this blue?\n\nPicked\n\n");
  });

  it("leaves the draft alone for empty text", () => {
    expect(appended(" \n", "draft")).toBe("draft");
  });
});
