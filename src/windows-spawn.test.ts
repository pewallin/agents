import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findWindowsExecutable, windowsSpawnOf, windowsSpawnOfArgv } from "./windows-spawn.js";

describe("windows spawn", () => {
  const dir = mkdtempSync(join(tmpdir(), "win-spawn-"));
  writeFileSync(join(dir, "tool.exe"), "");
  writeFileSync(join(dir, "shim.cmd"), "");
  writeFileSync(join(dir, "script.ps1"), "");
  const env = { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

  it("finds an executable on PATH with PATHEXT, or by its path", () => {
    expect(findWindowsExecutable("tool", env)).toBe(join(dir, "tool.exe"));
    expect(findWindowsExecutable("shim", env)).toBe(join(dir, "shim.cmd"));
    expect(findWindowsExecutable(join(dir, "tool"), env)).toBe(join(dir, "tool.exe"));
    expect(findWindowsExecutable("missing", env)).toBeUndefined();
  });

  it("starts an .exe directly, with the line's leading assignments as its environment", () => {
    const plan = windowsSpawnOf("FOO=1 tool --resume 'a b'", env);
    expect(plan).toMatchObject({ file: join(dir, "tool.exe"), args: ["--resume", "a b"], env: { FOO: "1" }, verbatim: false });
  });

  it("starts an npm shim through cmd.exe, its line quoted once", () => {
    const plan = windowsSpawnOfArgv("shim", ["acp", "a b"], env);
    expect(plan.verbatim).toBe(true);
    expect(plan.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(plan.args[3]).toBe(`"${join(dir, "shim.cmd")} acp "a b""`);
  });

  it("starts a PowerShell script through PowerShell", () => {
    const plan = windowsSpawnOfArgv(join(dir, "script.ps1"), ["x"], env);
    expect(plan.file).toBe("powershell.exe");
    expect(plan.args.slice(-3)).toEqual(["-File", join(dir, "script.ps1"), "x"]);
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));
});
