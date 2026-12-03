import { describe, expect, it } from "vitest";
import { postText } from "./post.js";

describe("a post's text", () => {
  it("turns line breaks an agent escaped for the shell into paragraphs, and leaves a text with its own alone", () => {
    expect(postText("Två trådar:\\n\\n**A** väntar.\\r\\nVill du?")).toBe("Två trådar:\n\n**A** väntar.\nVill du?");
    expect(postText("rad ett\nkod: \\n")).toBe("rad ett\nkod: \\n");
  });
});
