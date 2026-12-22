import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { toolSearchPath, toolSearchPathShellLines } from "./tool-path.js";

describe("the tool search path", () => {
  it("puts the user's own tools first, then nvm's, Homebrew's and the system's, then what was there", () => {
    const home = mkdtempSync(join(tmpdir(), "tool-path-"));
    try {
      mkdirSync(join(home, ".nvm", "versions", "node", "v24.1.0", "bin"), { recursive: true });
      expect(toolSearchPath("/usr/bin:/custom/bin", home).split(":")).toEqual([
        join(home, ".local/bin"), join(home, ".npm-global/bin"), join(home, ".bun/bin"), join(home, ".cargo/bin"),
        join(home, ".nvm/versions/node/v24.1.0/bin"),
        "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin", "/custom/bin",
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // zsh is macOS's own login shell; a Linux computer may have none.
  const shells = ["/bin/sh", "/bin/zsh"].filter((shell) => existsSync(shell));
  const pathIn = (shell: string, home: string) =>
    execFileSync(shell, ["-c", [...toolSearchPathShellLines("p"), `printf %s "$PATH"`].join("; ")], { env: { HOME: home, PATH: "/custom/bin" }, encoding: "utf8" }).split(":");

  it.each(shells)("gives %s the same order, with nvm and without", (shell) => {
    const home = mkdtempSync(join(tmpdir(), "tool-path-"));
    try {
      mkdirSync(join(home, ".local", "bin"), { recursive: true });
      const without = pathIn(shell, home);
      expect(without[0]).toBe(join(home, ".local/bin"));
      expect(without.at(-1)).toBe("/custom/bin");
      for (const version of ["v22.1.0", "v24.1.0"]) mkdirSync(join(home, ".nvm/versions/node", version, "bin"), { recursive: true });
      expect(pathIn(shell, home).slice(0, 3)).toEqual([".local/bin", ".nvm/versions/node/v24.1.0/bin", ".nvm/versions/node/v22.1.0/bin"].map((dir) => join(home, dir)));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
