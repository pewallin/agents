import { homedir } from "os";
import * as nodeOs from "node:os";
import { resolve } from "path";
import { describe, expect, it, vi } from "vitest";

describe("the tests' home", () => {
  it("is never the user's own, and the code's home follows HOME on every platform", () => {
    const own = resolve(process.env.AGENTS_TEST_USER_HOME!).toLowerCase();
    expect(resolve(homedir()).toLowerCase()).not.toBe(own);
    expect(resolve(nodeOs.homedir()).toLowerCase()).not.toBe(own);
    if (process.platform === "win32") expect(resolve(process.env.USERPROFILE!).toLowerCase()).not.toBe(own);
    vi.stubEnv("HOME", resolve("/tmp/agents-some-test-home"));
    expect(homedir()).toBe(resolve("/tmp/agents-some-test-home"));
    expect(nodeOs.default.homedir()).toBe(resolve("/tmp/agents-some-test-home"));
    vi.unstubAllEnvs();
  });
});
