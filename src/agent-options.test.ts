import { describe, expect, it } from "vitest";
import { inheritedCommand, newSessionCommand, withoutSessionOptions } from "./agent-options.js";

describe("what a new agent takes over from the one that starts it", () => {
  it("is its settings: no session, prompt, folder, app-server or option not known here", () => {
    expect(inheritedCommand("claude --model opus --some-new-session abc --settings '{\"a\": 1}' 'fix the bug'")).toBe("claude --model opus --settings '{\"a\": 1}'");
    expect(inheritedCommand("/opt/bin/codex --remote ws://127.0.0.1:4500 -C /tmp/other -sread-only resume --yolo abc")).toBe("/opt/bin/codex -sread-only --yolo");
    expect(inheritedCommand("claude --disallowedTools Bash Edit --model=opus -- --resume abc")).toBe("claude --disallowedTools Bash Edit --model=opus");
    expect(inheritedCommand("env FOO=1 kiro-cli chat --resume --agent-engine v3 hello")).toBe("env FOO=1 kiro-cli chat --agent-engine v3");
    expect(inheritedCommand("hermes --resume abc")).toBe("hermes");
    expect(inheritedCommand("vim notes.md")).toBeUndefined();
  });

  it("is less than what a chosen command keeps: that one stays as written but for its session", () => {
    expect(newSessionCommand("claude  --some-option abc")).toBe("claude  --some-option abc");
    expect(newSessionCommand("claude --some-option abc -r def --from-pr 12")).toBe("claude --some-option abc");
    expect(newSessionCommand("codex resume --last --yolo abc")).toBe("codex --yolo");
    expect(newSessionCommand("cat --resume")).toBe("cat --resume");
  });

  it("reads an option's value as its value, also when it looks like a session option", () => {
    expect(withoutSessionOptions("codex", ["codex", "-c", "x=1", "-m", "resume", "hi"])).toEqual(["codex", "-c", "x=1", "-m", "resume", "hi"]);
    expect(withoutSessionOptions("claude", ["claude", "--append-system-prompt", "-c", "-c"])).toEqual(["claude", "--append-system-prompt", "-c"]);
  });
});
