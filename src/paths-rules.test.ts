import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PRODUCT_DIRNAME, getAppRuntimeDir, getCommonHome, getProductHome, getRuntimeTempDir, getSharedCLIPath, getSharedSkillsDir, getUserInstructionsPath } from "./paths.js";

// The same rules as Agents Next's AgentsPaths (AgentsCore): both sides must find the same folders.
describe("folders shared with Agents Next", () => {
  const base = { HOME: "/Users/me" };

  it("puts the ordinary app's files under ~/.local/share/agents-next", () => {
    expect(getProductHome(base)).toBe("/Users/me/.local/share/agents-next");
    expect(getRuntimeTempDir(base)).toBe("/Users/me/.local/share/agents-next/runtime/tmp");
    expect(getAppRuntimeDir(base)).toBe("/Users/me/.local/share/agents-next/app/runtime");
    expect(getSharedCLIPath(base)).toBe("/Users/me/.local/share/agents-next/bin/agents");
  });

  // Other tools share ~/.agents: only the skills they read there are ours (Peter, 2026-12-24).
  it("keeps nothing but the skills in ~/.agents", () => {
    expect(getSharedSkillsDir(base)).toBe("/Users/me/.agents/skills");
    expect(getCommonHome(base)).toBe("/Users/me/.local/share/agents-next");
    expect(getUserInstructionsPath(base)).toBe("/Users/me/.local/share/agents-next/instructions.md");
    // A private instance shares them; XDG_DATA_HOME, which each process may see differently, moves nothing.
    expect(getCommonHome({ ...base, AGENTS_PRODUCT_DIRNAME: "agents-test-1", XDG_DATA_HOME: "/x" })).toBe("/Users/me/.local/share/agents-next");
    expect(getSharedSkillsDir({ ...base, AGENTS_SHARED_HOME: "/s" })).toBe("/s/skills");
  });

  it("keeps a private instance's files in its own folder", () => {
    const env = { ...base, AGENTS_PRODUCT_DIRNAME: "agents-test-1" };
    expect(getRuntimeTempDir(env)).toBe("/Users/me/.local/share/agents-test-1/runtime/tmp");
    expect(getAppRuntimeDir(env)).toBe("/Users/me/.local/share/agents-test-1/app/runtime");
  });

  it("lets the overrides win in the same order", () => {
    expect(getRuntimeTempDir({ ...base, AGENTS_HOME: "/h" })).toBe("/h/runtime/tmp");
    expect(getRuntimeTempDir({ ...base, AGENTS_HOME: "/h", AGENTS_RUNTIME_DIR: "/r" })).toBe("/r/tmp");
    expect(getRuntimeTempDir({ ...base, AGENTS_TMP_DIR: "/t" })).toBe("/t");
    expect(getProductHome({ ...base, AGENTS_SHARED_HOME: "/s" })).toBe("/s/agents-next");
    // AGENTS_HOME moves the CLI's state, not the app's own folder.
    expect(getAppRuntimeDir({ ...base, AGENTS_HOME: "/h" })).toBe("/Users/me/.local/share/agents-next/app/runtime");
  });

  it("never writes the user's launcher from a CLI with a home of its own", () => {
    expect(getSharedCLIPath({ ...base, AGENTS_PRODUCT_DIRNAME: "agents-test-1" })).toBe("/Users/me/.local/share/agents-test-1/bin/agents");
    // A test rig that set AGENTS_HOME but forgot its instance's name keeps it in that home.
    expect(getSharedCLIPath({ ...base, AGENTS_HOME: "/h" })).toBe("/h/bin/agents");
    // The app's own folder named as AGENTS_HOME is the ordinary launcher.
    expect(getSharedCLIPath({ ...base, AGENTS_HOME: "/Users/me/.local/share/agents-next" })).toBe("/Users/me/.local/share/agents-next/bin/agents");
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

  it.each(scripts)("%s looks in ~/.local/share", (script) => {
    const text = readFileSync(join(root, script), "utf-8");
    expect(text).toMatch(/AGENTS_SHARED_HOME(:-\$HOME\/\.local\/share\}| \|\| .*"\.local", "share"\))/);
  });
});
