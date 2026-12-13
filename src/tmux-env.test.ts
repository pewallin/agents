import { describe, expect, it } from "vitest";
import { fillInUTF8CharacterSet } from "./tmux-env.js";

describe("fillInUTF8CharacterSet", () => {
  it("gives a process without a locale a UTF-8 character set", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", LANG: " " };
    fillInUTF8CharacterSet(env);
    expect(env.LC_CTYPE).toBe("C.UTF-8");
  });

  it("keeps a locale the user set", () => {
    for (const env of [{ LANG: "sv_SE.UTF-8" }, { LC_ALL: "C" }, { LC_CTYPE: "en_US.ISO8859-1" }] as NodeJS.ProcessEnv[]) {
      const before = { ...env };
      fillInUTF8CharacterSet(env);
      expect(env).toEqual(before);
    }
  });
});
