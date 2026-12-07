import { mkdtempSync, writeFileSync, existsSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import { nativeHookCommand, parseHookInput, planHook } from "./native-hook.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "native-hook-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const pane = { TMUX_PANE: "%7" };

describe("claude hooks", () => {
  it("reports working with the model split from its provider", () => {
    const plan = planHook("claude", "state", "working", { session_id: "s1", model: "anthropic/opus" }, { env: pane, bridgeDirs: [] });
    expect(plan.report).toEqual([
      "--agent", "claude", "--state", "working", "--session", "%7",
      "--external-session-id", "s1", "--clear-response-preview",
      "--provider", "anthropic", "--model-id", "opus", "--model-label", "opus", "--model-source", "hook",
    ]);
  });

  it("reads context use from the statusline bridge file", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "claude-ctx-s1.json"), JSON.stringify({ used_tokens: 1200, max_tokens: 200000 }));
    const plan = planHook("claude", "state", "idle", { session_id: "s1" }, { env: pane, bridgeDirs: [dir] });
    expect(plan.report).toContain("--context-tokens");
    expect(plan.report).toContain("200000");
  });

  it("uses the default session outside a pane", () => {
    const plan = planHook("claude", "state", "approval", {}, { env: {}, bridgeDirs: [] });
    expect(plan.report).toEqual(["--agent", "claude", "--state", "approval", "--session", "default"]);
  });

  it("asks a question when one of the last three lines has a question mark", () => {
    const message = "Done with the change.\n\nWhy not?\nShall I push it\n";
    const plan = planHook("claude", "stop", undefined, { last_assistant_message: message }, { env: pane, bridgeDirs: [] });
    expect(plan.report?.slice(0, 6)).toEqual(["--agent", "claude", "--state", "question", "--session", "%7"]);
    expect(plan.report).toContain("Done with the change. Why not? Shall I push it");
  });

  it("is idle when the question is further up", () => {
    const message = "Is it?\na\nb\nc";
    const plan = planHook("claude", "stop", undefined, { last_assistant_message: message }, { env: pane, bridgeDirs: [] });
    expect(plan.report?.[3]).toBe("idle");
  });

  it("does nothing while a stop hook is already active", () => {
    expect(planHook("claude", "stop", undefined, { stop_hook_active: true }, { env: pane })).toEqual({});
  });

  it("leaves steer and compact alone", () => {
    expect(planHook("claude", "steer", undefined, {}, { env: pane })).toEqual({});
    expect(planHook("claude", "compact", undefined, {}, { env: pane })).toEqual({});
  });
});

describe("codex hooks", () => {
  it("is idle from the start", () => {
    const plan = planHook("codex", "state", "started", { session_id: "t1", model: "gpt-5" }, { env: pane, runtimeTmpDir: tempDir() });
    expect(plan.report).toEqual([
      "--agent", "codex", "--state", "idle", "--session", "%7",
      "--model", "gpt-5", "--model-id", "gpt-5", "--model-source", "hook",
      "--external-session-id", "t1", "--clear-detail",
    ]);
  });

  it("skips the start after a compaction", () => {
    expect(planHook("codex", "state", "started", { source: "compact" }, { env: pane })).toEqual({});
  });

  it("keeps the first line of the prompt as intent", () => {
    const plan = planHook("codex", "state", "working", { prompt: [{ text: "  fix   the build \nmore" }], token_usage: { total: 10, limit: 99 } }, { env: pane, runtimeTmpDir: tempDir() });
    expect(plan.report).toEqual([
      "--agent", "codex", "--state", "working", "--session", "%7", "--clear-response-preview",
      "--intent", "fix the build", "--clear-detail", "--context-tokens", "10", "--context-max", "99",
    ]);
  });

  it("hides Codex's own memory sessions, start to stop", () => {
    const dir = tempDir();
    const ctx = { env: pane, runtimeTmpDir: dir };
    expect(planHook("codex", "state", "working", { session_id: "m/1", prompt: "## Memory Writing Agent: go" }, ctx)).toEqual({});
    expect(existsSync(join(dir, "codex-internal-m_1"))).toBe(true);
    expect(planHook("codex", "stop", undefined, { session_id: "m/1" }, ctx)).toEqual({ stdout: "{}\n" });
    expect(existsSync(join(dir, "codex-internal-m_1"))).toBe(false);
  });

  it("asks a question when the last line ends with one", () => {
    const plan = planHook("codex", "stop", undefined, { last_assistant_message: "Built it.\nShould I release?  " }, { env: pane, runtimeTmpDir: tempDir() });
    expect(plan.stdout).toBe("{}\n");
    expect(plan.report).toEqual([
      "--agent", "codex", "--session", "%7", "--response-preview", "Built it. Should I release?",
      "--state", "question", "--detail", "Built it.",
    ]);
  });

  it("is idle otherwise", () => {
    const plan = planHook("codex", "stop", undefined, { last_assistant_message: "" }, { env: pane, runtimeTmpDir: tempDir() });
    expect(plan.report).toEqual(["--agent", "codex", "--session", "%7", "--clear-response-preview", "--state", "idle", "--clear-detail"]);
  });
});

describe("kiro hooks", () => {
  const ctx = { env: pane };

  it("is idle when the agent spawns", () => {
    expect(planHook("kiro", "report", undefined, { hook_event_name: "agentSpawn", session_id: "k1" }, ctx).report).toEqual([
      "--agent", "kiro", "--state", "idle", "--session", "%7", "--external-session-id", "k1", "--clear-detail",
    ]);
  });

  it("works on a prompt, with its first line as intent", () => {
    expect(planHook("kiro", "report", undefined, { hook_event_name: "userPromptSubmit", prompt: [{ data: " fix  it \nnow" }] }, ctx).report).toEqual([
      "--agent", "kiro", "--state", "working", "--session", "%7", "--intent", "fix it", "--clear-detail", "--clear-response-preview",
    ]);
  });

  it("names the tool it runs", () => {
    expect(planHook("kiro", "report", undefined, { hook_event_name: "preToolUse", tool_name: "fs_write" }, ctx).report).toEqual([
      "--agent", "kiro", "--state", "working", "--session", "%7", "--detail", "fs_write",
    ]);
  });

  it("asks when a stop ends with a question", () => {
    expect(planHook("kiro", "report", undefined, { hook_event_name: "stop", assistant_response: [{ text: "Done." }, { text: "Push it?" }] }, ctx).report).toEqual([
      "--agent", "kiro", "--state", "question", "--session", "%7", "--detail", "Done.", "--response-preview", "Done. Push it?",
    ]);
  });

  it("leaves Kiro v3's runs of a v2 agent's hooks to the v3 hook", () => {
    expect(planHook("kiro", "report", "v2", { hook_event_name: "UserPromptSubmit" }, ctx)).toEqual({});
    expect(planHook("kiro", "report", "v2", { hook_event_name: "userPromptSubmit" }, ctx).report?.[3]).toBe("working");
  });
});

describe("hook plumbing", () => {
  it("ignores input that is not a JSON object", () => {
    expect(parseHookInput("")).toEqual({});
    expect(parseHookInput("[1]")).toEqual({});
    expect(parseHookInput('{"a":1}')).toEqual({ a: 1 });
  });

  it("writes a command every Windows shell runs", () => {
    expect(nativeHookCommand(["C:\\Users\\me\\.agents\\agents.exe"], ["claude", "state", "idle"]))
      .toBe("C:/Users/me/.agents/agents.exe hook claude state idle");
    expect(nativeHookCommand(["C:\\Program Files\\node.exe", "C:\\a b\\cli.js"], ["codex", "stop"]))
      .toBe('"C:/Program Files/node.exe" "C:/a b/cli.js" hook codex stop');
  });
});
