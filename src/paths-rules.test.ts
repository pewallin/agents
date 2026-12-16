import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PRODUCT_DIRNAME, getAppRuntimeDir, getProductHome, getRuntimeTempDir, getSharedCLIPath } from "./paths.js";

// The same rules as Agents Next's AgentsPaths (AgentsCore): both sides must find the same folders.
describe("folders shared with Agents Next", () => {
  const base = { HOME: "/Users/me" };

  it("puts the ordinary app's files under ~/.agents/agents-next", () => {
    expect(getProductHome(base)).toBe("/Users/me/.agents/agents-next");
    expect(getRuntimeTempDir(base)).toBe("/Users/me/.agents/agents-next/runtime/tmp");
    expect(getAppRuntimeDir(base)).toBe("/Users/me/.agents/agents-next/app/runtime");
    expect(getSharedCLIPath(base)).toBe("/Users/me/.agents/agents-next/bin/agents");
  });

  it("keeps a private instance's files in its own folder", () => {
    const env = { ...base, AGENTS_PRODUCT_DIRNAME: "agents-test-1" };
    expect(getRuntimeTempDir(env)).toBe("/Users/me/.agents/agents-test-1/runtime/tmp");
    expect(getAppRuntimeDir(env)).toBe("/Users/me/.agents/agents-test-1/app/runtime");
  });

  it("lets the overrides win in the same order", () => {
    expect(getRuntimeTempDir({ ...base, AGENTS_HOME: "/h" })).toBe("/h/runtime/tmp");
    expect(getRuntimeTempDir({ ...base, AGENTS_HOME: "/h", AGENTS_RUNTIME_DIR: "/r" })).toBe("/r/tmp");
    expect(getRuntimeTempDir({ ...base, AGENTS_TMP_DIR: "/t" })).toBe("/t");
    expect(getProductHome({ ...base, AGENTS_SHARED_HOME: "/s" })).toBe("/s/agents-next");
    // AGENTS_HOME moves the CLI's state, not the app's own folder.
    expect(getAppRuntimeDir({ ...base, AGENTS_HOME: "/h" })).toBe("/Users/me/.agents/agents-next/app/runtime");
  });

  it("never writes the user's launcher from a CLI with a home of its own", () => {
    expect(getSharedCLIPath({ ...base, AGENTS_PRODUCT_DIRNAME: "agents-test-1" })).toBe("/Users/me/.agents/agents-test-1/bin/agents");
    // A test rig that set AGENTS_HOME but forgot its instance's name keeps it in that home.
    expect(getSharedCLIPath({ ...base, AGENTS_HOME: "/h" })).toBe("/h/bin/agents");
    // The app's own folder named as AGENTS_HOME is the ordinary launcher.
    expect(getSharedCLIPath({ ...base, AGENTS_HOME: "/Users/me/.agents/agents-next" })).toBe("/Users/me/.agents/agents-next/bin/agents");
  });
});

// The hook scripts run without this CLI, so each has the app's folder name as its own fallback.
describe("the hook scripts' fallback for the app's folder", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "extensions");
  const scripts = ["codex/report-state.sh", "codex/stop-hook.sh", "lib/agents-hook.sh", "copilot/extension.mjs", "opencode/index.mjs", "pi/extension.ts"];

  it.each(scripts)("%s falls back to DEFAULT_PRODUCT_DIRNAME", (script) => {
    const text = readFileSync(join(root, script), "utf-8");
    const fallbacks = [...text.matchAll(/AGENTS_PRODUCT_DIRNAME(?::-|\s*\|\|\s*)["']?([\w.-]+)/g)].map((m) => m[1]);
    expect(fallbacks.length).toBeGreaterThan(0);
    expect(new Set(fallbacks)).toEqual(new Set([DEFAULT_PRODUCT_DIRNAME]));
  });
});
