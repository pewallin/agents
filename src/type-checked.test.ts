import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// A `// @ts-nocheck` file hides more than its types: ask.ts called usersTurn without its import,
// the build said nothing, and every queued message failed to go in (2026-12-07). Every file was
// typed by 2026-12-22; a new one is typed from the start.
describe("the build's type check", () => {
  it("leaves out no file", () => {
    const src = path.dirname(fileURLToPath(import.meta.url));
    const unchecked = ts.sys.readDirectory(src, [".ts", ".tsx"])
      .filter((file) => /^\s*\/\/ @ts-nocheck/m.test(ts.sys.readFile(file) ?? ""))
      .map((file) => path.relative(src, file).split(path.sep).join("/"))
      .filter((file) => file !== "type-checked.test.ts");
    expect(unchecked).toEqual([]);
  });
});
