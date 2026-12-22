import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Some files here are `// @ts-nocheck`, so the build never says that a name they use is neither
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

// The files the build still does not check. A file leaves this list when it is typed and never
// comes back, and a new one is typed from the start: the build then fails on a wrong type in it.
const UNCHECKED = [
  "app-control/alive.ts",
  "app-control/answer-edits.ts",
  "app-control/app-commands.test.ts",
  "app-control/app-commands.ts",
  "app-control/ask.ts",
  "app-control/command.ts",
  "app-control/consent.test.ts",
  "app-control/consent.ts",
  "app-control/coordinator-wakes.test.ts",
  "app-control/forward.ts",
  "app-control/home.ts",
  "app-control/language.ts",
  "app-control/main.ts",
  "app-control/mcp.ts",
  "app-control/note-screening.ts",
  "app-control/notify.ts",
  "app-control/own-record.ts",
  "app-control/post.ts",
  "app-control/promote.ts",
  "app-control/questions.test.ts",
  "app-control/quiet.ts",
  "app-control/record-delete.ts",
  "app-control/record-resume.ts",
  "app-control/record-send.ts",
  "app-control/report.ts",
  "app-control/send.ts",
  "app-control/spawn-support.ts",
  "app-control/spawn.ts",
  "app-control/steer.ts",
  "app-control/steps.ts",
  "app-control/supervisor.ts",
  "app-control/surface-run.ts",
  "app-control/taken.ts",
  "app-control/thread-commands.ts",
  "app-control/web-page.test.ts",
];

describe("the files the build does not check", () => {
  it("are only the ones not typed yet", () => {
    const src = path.join(root, "src");
    const unchecked = ts.sys.readDirectory(src, [".ts", ".tsx"])
      .filter((file) => ts.sys.readFile(file)?.startsWith("// @ts-nocheck"))
      .map((file) => path.relative(src, file).split(path.sep).join("/"))
      .sort();
    expect(unchecked).toEqual(UNCHECKED);
  });
});
