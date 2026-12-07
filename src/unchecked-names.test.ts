import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Most files here are `// @ts-nocheck`, so the build never says that a name they use is neither
// defined nor imported: ask.ts called usersTurn without its import, every queued message failed
// to go in, and only the app's node suites showed it (2026-12-07). This compiles the sources with
// the checks back on and keeps only that one kind of error.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UNKNOWN_NAME = new Set([2304, 2552]);

describe("the sources the build does not check", () => {
  it("use no name that is neither defined nor imported", () => {
    const config = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile).config;
    const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root);
    const host = ts.createCompilerHost(parsed.options);
    const src = path.join(root, "src") + path.sep;
    host.getSourceFile = (file, language) => {
      const text = ts.sys.readFile(file);
      if (text === undefined) return undefined;
      return ts.createSourceFile(file, path.resolve(file).startsWith(src) ? text.replace(/^\/\/ @ts-nocheck/, "") : text, language);
    };
    const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true }, host);
    const unknown = ts.getPreEmitDiagnostics(program)
      .filter((diagnostic) => UNKNOWN_NAME.has(diagnostic.code) && diagnostic.file)
      .map((diagnostic) => {
        const { line } = diagnostic.file!.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
        return `${path.relative(root, diagnostic.file!.fileName)}:${line + 1} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`;
      });
    expect(unknown).toEqual([]);
  }, 120_000);
});
