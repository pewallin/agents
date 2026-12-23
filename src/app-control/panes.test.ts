import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTMuxStart } from "./panes.js";

// A tmux that says each line of `answers` in turn, and works once they are out.
let dir: string;
const realPath = process.env.PATH;
const fake = (...answers: string[]) => {
  fs.writeFileSync(path.join(dir, "answers"), answers.map((answer) => `${answer}\n`).join(""));
  fs.writeFileSync(path.join(dir, "tmux"), `#!/bin/sh\ncd "${dir}"; echo x >> calls\nline=$(head -1 answers)\n[ -z "$line" ] && { echo "@1"; exit 0; }\ntail -n +2 answers > rest; mv rest answers\necho "$line" >&2; exit 1\n`, { mode: 0o755 });
};
const calls = () => fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").length;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "panes-")); process.env.PATH = `${dir}:${realPath}`; });
afterEach(() => { process.env.PATH = realPath; fs.rmSync(dir, { recursive: true, force: true }); });

describe.skipIf(process.platform === "win32")("starting a program in tmux", () => {
  const refused = "respawn pane failed: fork failed: Device not configured";

  it("tries again when macOS had no terminal to give at that moment", () => {
    fake(refused, refused);
    expect(runTMuxStart(["respawn-pane"], "start")).toBe("@1");
    expect(calls()).toBe(3);
  });

  it("throws what went wrong, at once when it is something else, so the start can be taken back", () => {
    fake("can't find pane: %9");
    expect(() => runTMuxStart(["respawn-pane"], "start")).toThrow("start failed: can't find pane: %9");
    expect(calls()).toBe(1);
    fake(...Array(20).fill(refused));
    expect(() => runTMuxStart(["respawn-pane"], "start")).toThrow("Device not configured");
  });
});
