import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync(new URL("./view.css", import.meta.url), "utf8");

it("leaves the reader's place to the page alone where the page keeps it: the browser's own anchoring moved it twice", () => {
  expect(css).toMatch(/\.record-page \.scroll, :root\[data-phone\] \.scroll \{ overflow-anchor: none; \}/);
});
