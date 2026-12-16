import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { kiroSessionLock, kiroSessionLocks } from "./kiro-sessions.js";
import { agentWords, codexDaemonCommand, codexExitThreads, codexResumeCommand, codexThreadHasTurns, isPtyWrapper, planAcpRestart, sessionHeldBy, WORD_SPACE, wrapperOption, type PaneProcess } from "./acp-restart.js";
import { cmdQuote, pwshQuote } from "./windows-spawn.js";

const AGENTS_BIN = "/Users/me/.agents/agents-cli/app/agents";

function plan(
  processes: PaneProcess[],
  state: Record<string, { state?: string; externalSessionId?: string }>,
  panePid = 100,
  heldSession?: (registryId: string, pids: number[]) => string | undefined,
  hostProcessId?: number,
) {
  return planAcpRestart({ paneId: "%7", panePid, processes, stateOf: (agent) => state[agent], heldSession, agentsCommand: AGENTS_BIN, hostProcessId });
}

describe("acp-restart", () => {
  it("names an agent by its executable, or by the script node runs", () => {
    expect(agentWords("/opt/homebrew/bin/claude --model opus")).toEqual({ name: "claude", words: ["/opt/homebrew/bin/claude", "--model", "opus"] });
    expect(agentWords("node /Users/me/.nvm/versions/node/v24/bin/codex --model gpt-6.1 -a never")).toEqual({ name: "codex", words: ["/Users/me/.nvm/versions/node/v24/bin/codex", "--model", "gpt-6.1", "-a", "never"] });
    expect(agentWords("kiro-cli chat -a --v3")?.name).toBe("kiro-cli");
    expect(agentWords("-zsh")).toBeUndefined();
    expect(agentWords("vim notes.md")).toBeUndefined();
  });

  it("resumes Codex on its session with its own options, a resume it had replaced", () => {
    expect(codexResumeCommand(["codex", "--model", "gpt-6.1", "resume", "old"], "thread-1")).toBe("codex --model gpt-6.1 resume thread-1");
    expect(codexResumeCommand(["codex", "resume", "--last", "-a", "never"], "t")).toBe("codex -a never resume t");
  });

  it("restarts Codex started by hand in the pane's shell, under codex-session, typed into that shell", () => {
    const result = plan([
      { pid: 100, ppid: 1, args: "-zsh" },
      { pid: 200, ppid: 100, args: "node /x/bin/codex --model gpt-6.1" },
      { pid: 201, ppid: 200, args: "/x/vendor/codex --model gpt-6.1" },
    ], { codex: { state: "idle", externalSessionId: "thread-1" } });
    expect(result).toEqual({
      ok: true, agent: "codex", stateAgent: "codex", sessionId: "thread-1", agentPid: 200, viaShell: true, shell: "-zsh",
      command: `${AGENTS_BIN} codex-session --command '/x/bin/codex --model gpt-6.1 resume thread-1'`,
      argv: [AGENTS_BIN, "codex-session", "--command", "/x/bin/codex --model gpt-6.1 resume thread-1"],
      codexDaemon: ["/x/bin/codex", "--model", "gpt-6.1"],
      line: expect.stringContaining("to the view"),
    });
  });

  it("restarts a Codex on the shared daemon that reports nothing, on the thread its exit line names", () => {
    const processes = [{ pid: 100, ppid: 1, args: "-zsh" }, { pid: 200, ppid: 100, args: "codex -a never" }];
    const result = plan(processes, {});
    expect(result).toMatchObject({ ok: true, agent: "codex", sessionId: undefined, codexDaemon: ["codex", "-a", "never"] });
    // Its own app-server (--no-daemon) reports for itself: one that reports nothing is not known.
    expect(plan([processes[0], { pid: 200, ppid: 100, args: "codex --no-daemon" }], {})).toMatchObject({ ok: false, reason: expect.stringContaining("reports nothing") });
    // A turn on its screen: not now.
    const working = planAcpRestart({
      paneId: "%7", panePid: 100, processes, stateOf: () => undefined, agentsCommand: AGENTS_BIN,
      screen: "• Working (12s • esc to interrupt)\n› \n",
    });
    expect(working).toMatchObject({ ok: false, reason: expect.stringContaining("working") });
    const exit = "codex resume 01a27511-e818-7262-8d7b-b2e45bb3aee5\nDisconnected from this task. Any running work continues.\nTo reconnect, run:\n  codex resume 01a27517-2123-71b1-86ca-f2217e2f4b61\n";
    expect(codexExitThreads(exit)).toEqual(["01a27511-e818-7262-8d7b-b2e45bb3aee5", "01a27517-2123-71b1-86ca-f2217e2f4b61"]);
    expect(codexDaemonCommand(["codex", "-a", "never"], "01a27517-2123-71b1-86ca-f2217e2f4b61", { agentsCommand: AGENTS_BIN }).command)
      .toBe(`${AGENTS_BIN} codex-session --command 'codex -a never resume 01a27517-2123-71b1-86ca-f2217e2f4b61'`);
    expect(codexDaemonCommand(["codex", "-a", "never"], undefined, { agentsCommand: AGENTS_BIN }).command)
      .toBe(`${AGENTS_BIN} codex-session --command 'codex -a never'`);
  });

  it("tells a Codex thread a turn ran in from one Codex only opened", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-turns-"));
    try {
      const day = join(home, "sessions", "2026", "12", "14");
      mkdirSync(day, { recursive: true });
      writeFileSync(join(day, "rollout-2026-12-14T16-06-19-t-open.jsonl"), `{"type":"session_meta","payload":{}}\n`);
      writeFileSync(join(day, "rollout-2026-12-14T16-00-37-t-used.jsonl"), `{"type":"session_meta","payload":{}}\n{"type":"turn_context","payload":{}}\n`);
      const env = { HOME: home, CODEX_HOME: home };
      expect(codexThreadHasTurns("t-used", env)).toBe(true);
      expect(codexThreadHasTurns("t-open", env)).toBe(false);
      expect(codexThreadHasTurns("t-none", env)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("restarts a hand-off agent that is the pane's own command under acp-session --tui, by a respawn", () => {
    const result = plan([
      { pid: 100, ppid: 1, args: "kiro-cli chat -a --v3 --resume-id sess_old" },
    ], { kiro: { state: "idle", externalSessionId: "sess_new" } });
    expect(result).toMatchObject({ ok: true, agent: "kiro-cli", viaShell: false, agentPid: 100 });
    expect(result.ok && result.command).toBe(`${AGENTS_BIN} acp-session --agent kiro --tui 'kiro-cli chat -a --v3 --resume-id sess_new'`);
  });

  it("starts Claude again with the pane's title and in the mode its TUI shows (bd-3f39)", () => {
    const processes = [{ pid: 100, ppid: 1, args: "zsh" }, { pid: 200, ppid: 100, args: "/x/bin/claude --model sonnet" }];
    const screen = "❯ \n──────\n  ✓ demo-shop | Sonnet\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n\n";
    const resumed = planAcpRestart({
      paneId: "%7", panePid: 100, processes, stateOf: () => ({ state: "done", externalSessionId: "ses-1" }),
      sessionWritten: () => true, agentsCommand: AGENTS_BIN, paneTitle: "✳ Tea", screen,
    });
    expect(resumed.ok && resumed.command).toBe(`${AGENTS_BIN} acp-session --agent claude-acp --title Tea --tui '/x/bin/claude --model sonnet --permission-mode auto --resume ses-1'`);
    // A fresh one with no mode on its screen, under what runs in its place: as its command says.
    const fresh = planAcpRestart({
      paneId: "%7", panePid: 100, processes, stateOf: () => ({ state: "idle" }),
      agentsCommand: AGENTS_BIN, paneTitle: "2.1.340", screen: "starting…\n",
    });
    expect(fresh.ok && fresh.command).toBe(`${AGENTS_BIN} acp-session --agent claude-acp --tui '/x/bin/claude --model sonnet'`);
    // The screen's mode over the command's.
    const plan = planAcpRestart({
      paneId: "%7", panePid: 100, processes: [processes[0], { pid: 200, ppid: 100, args: "claude --permission-mode plan" }],
      stateOf: () => ({ state: "idle" }), agentsCommand: AGENTS_BIN, paneTitle: "Claude Code", screen: "  ⏸ manual mode on · ← for agents\n",
    });
    expect(plan.ok && plan.command).toBe(`${AGENTS_BIN} acp-session --agent claude-acp --title 'Claude Code' --tui 'claude --permission-mode default'`);
    expect(wrapperOption("agents acp-session --agent claude-acp --title Tea time --tui claude --resume s", "--tui")).toBe("claude --resume s");
  });

  it("restarts an agent that has not run a turn yet (no session named) as its command says, on a new session", () => {
    const opencode = plan([{ pid: 100, ppid: 1, args: "zsh" }, { pid: 200, ppid: 100, args: "opencode --model m" }], { opencode: { state: "idle" } });
    expect(opencode).toMatchObject({ ok: true, agent: "opencode", sessionId: undefined, viaShell: true });
    expect(opencode.ok && opencode.command).toBe(`${AGENTS_BIN} acp-session --agent opencode --tui 'opencode --model m'`);
    const codex = plan([{ pid: 100, ppid: 1, args: "zsh" }, { pid: 200, ppid: 100, args: "codex --model gpt-6.1" }], { codex: { state: "idle" } });
    expect(codex).toMatchObject({ ok: true, agent: "codex", sessionId: undefined });
    expect(codex.ok && codex.command).toBe(`${AGENTS_BIN} codex-session --command 'codex --model gpt-6.1'`);
  });

  it("says why it cannot: a working agent, one that reports nothing, no agent, or a host that is gone", () => {
    const claude = [{ pid: 100, ppid: 1, args: "zsh" }, { pid: 200, ppid: 100, args: "claude" }];
    expect(plan(claude, { claude: { state: "working", externalSessionId: "s" } })).toMatchObject({ ok: false, reason: expect.stringContaining("working") });
    expect(plan(claude, {})).toMatchObject({ ok: false, reason: expect.stringContaining("reports nothing") });
    expect(plan([{ pid: 100, ppid: 1, args: "zsh" }, { pid: 200, ppid: 100, args: "htop" }], {})).toMatchObject({ ok: false, reason: "This pane runs no agent with a chat view." });
    expect(plan([{ pid: 100, ppid: 1, args: "/x/agents codex-session --command codex" }, { pid: 200, ppid: 100, args: "/x/codex" }], { codex: { state: "idle", externalSessionId: "t" } }))
      .toMatchObject({ ok: false, waitForHost: true, reason: expect.stringContaining("restart its view host") });
    expect(plan([{ pid: 100, ppid: 1, args: "/x/agents acp-session --agent nobody --tui claude" }], {}))
      .toMatchObject({ ok: false, waitForHost: true, reason: expect.stringContaining("already runs with its chat view") });
    // Nothing comes of waiting for one that reports nothing.
    expect(plan(claude, {})).not.toHaveProperty("waitForHost");
  });

  // A hand-off agent whose host runs an earlier agents CLI: the pane's acp-session starts again,
  // on the session it has, whether its TUI or its view has it.
  it("restarts an agent already under acp-session on its session, by a respawn of the wrapper", () => {
    const inTerminal = plan([
      { pid: 100, ppid: 1, args: "/x/agents acp-session --agent claude-acp --tui claude --model opus --resume old" },
      { pid: 200, ppid: 100, args: "claude --model opus --resume old" },
    ], { claude: { state: "idle", externalSessionId: "new" } }, 100, undefined, 100);
    expect(inTerminal).toEqual({
      ok: true, agent: "claude", stateAgent: "claude", sessionId: "new", agentPid: 100, viaShell: false, wrapper: true,
      command: `${AGENTS_BIN} acp-session --agent claude-acp --tui 'claude --model opus --resume new'`,
      argv: [AGENTS_BIN, "acp-session", "--agent", "claude-acp", "--tui", "claude --model opus --resume new"],
    });
    const inView = plan([
      { pid: 100, ppid: 1, args: "/x/agents acp-session --agent claude-acp --tui claude --first-tui claude brief --first-prompt-file /tmp/b" },
      { pid: 300, ppid: 100, args: "/x/agents claude-acp" },
    ], { claude: { state: "idle", externalSessionId: "s1" } }, 100, undefined, 100);
    expect(inView).toMatchObject({ ok: true, agentPid: 100, wrapper: true, sessionId: "s1" });
    expect(inView.ok && inView.command).toBe(`${AGENTS_BIN} acp-session --agent claude-acp --tui 'claude --resume s1'`);
  });

  it("types the wrapper's restart into the shell it runs in, starts one that has no session afresh, and waits for a working one", () => {
    const viaShell = plan([
      { pid: 100, ppid: 1, args: "-zsh" },
      { pid: 200, ppid: 100, args: "/x/agents acp-session --agent kiro --tui kiro-cli chat -a" },
    ], {}, 100, undefined, 200);
    expect(viaShell).toMatchObject({ ok: true, agentPid: 200, viaShell: true, wrapper: true, sessionId: undefined });
    expect(viaShell.ok && viaShell.command).toBe(`${AGENTS_BIN} acp-session --agent kiro --tui 'kiro-cli chat -a'`);
    expect(plan([{ pid: 100, ppid: 1, args: "/x/agents acp-session --agent claude-acp --tui claude" }], { claude: { state: "working", externalSessionId: "s" } }, 100, undefined, 100))
      .toMatchObject({ ok: false, reason: expect.stringContaining("working") });
    // A wrapper still starting its host is waited for, not restarted.
    expect(plan([{ pid: 100, ppid: 1, args: "/x/agents acp-session --agent claude-acp --tui claude" }], { claude: { state: "idle", externalSessionId: "s" } }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("already runs with its chat view") });
  });

  // Kiro's shell integration (kiro-cli-term) runs the pane's shell in a pty of its own: the pane's
  // process is the wrapper, the shell its child, and Kiro the shell's (Peter's coordinator, 2026-11-06).
  const wrapped: PaneProcess[] = [
    { pid: 42197, ppid: 40694, args: "zsh (kiro-cli-term)" },
    { pid: 42292, ppid: 42197, args: "-zsh" },
    { pid: 58321, ppid: 42292, args: "kiro-cli chat -a" },
    { pid: 58330, ppid: 58321, args: "/Users/me/.local/bin/kiro-cli-chat chat -a" },
    { pid: 58353, ppid: 58330, args: "/Users/me/Library/Application Support/kiro-cli/bun /Users/me/Library/Application Support/kiro-cli/tui.js chat -a" },
    { pid: 58370, ppid: 58353, args: "/Users/me/.local/bin/kiro-cli-chat acp --trust-all-tools" },
  ];

  it("finds Kiro behind its shell integration's pty and types the restart into the wrapped shell", () => {
    const result = plan(wrapped, { kiro: { state: "idle", externalSessionId: "a28d" } }, 42197);
    expect(result).toMatchObject({ ok: true, agent: "kiro-cli", agentPid: 58321, viaShell: true, sessionId: "a28d" });
    expect(result.ok && result.command).toBe(`${AGENTS_BIN} acp-session --agent kiro --tui 'kiro-cli chat -a --resume-id a28d'`);
  });

  it("resumes the session Kiro's processes hold, before one its state reported, and without any report", () => {
    const held = (registryId: string, pids: number[]) => registryId === "kiro" && pids.includes(58370) ? "held" : undefined;
    expect(plan(wrapped, { kiro: { state: "idle", externalSessionId: "older" } }, 42197, held)).toMatchObject({ ok: true, sessionId: "held" });
    expect(plan(wrapped, {}, 42197, held)).toMatchObject({ ok: true, sessionId: "held" });
    expect(plan([{ pid: 100, ppid: 1, args: "kiro-cli chat --resume-id named" }], {})).toMatchObject({ ok: true, sessionId: "named" });
  });

  it("resumes Kiro 3's copy of a Kiro 2 session, not the Kiro 2 session again", () => {
    const result = planAcpRestart({
      paneId: "%1", panePid: 100, processes: [{ pid: 100, ppid: 1, args: "kiro-cli chat -a --v3 --resume-id a28d7390-f2ce" }],
      stateOf: () => ({ state: "idle", externalSessionId: "a28d7390-f2ce" }),
      continuedSession: (registryId, sessionId) => registryId === "kiro" ? `cli_${sessionId}_new` : sessionId,
      agentsCommand: AGENTS_BIN,
    });
    expect(result).toMatchObject({ ok: true, sessionId: "cli_a28d7390-f2ce_new" });
    expect(result.ok && result.command).toBe(`${AGENTS_BIN} acp-session --agent kiro --tui 'kiro-cli chat -a --v3 --resume-id cli_a28d7390-f2ce_new'`);
  });

  it("respawns the pane when the pty wrapper runs Kiro itself: no shell stays to type into", () => {
    const result = plan([
      { pid: 1335, ppid: 1, args: "zsh (kiro-cli-term)" },
      { pid: 1362, ppid: 1335, args: "kiro-cli chat -a" },
    ], { kiro: { state: "idle", externalSessionId: "s" } }, 1335);
    expect(result).toMatchObject({ ok: true, agentPid: 1362, viaShell: false });
    expect(isPtyWrapper("zsh (kiro-cli-term)")).toBe(true);
    expect(isPtyWrapper("-zsh")).toBe(false);
  });

  it("reads which session a process holds from the lock files, the newest when two name it", () => {
    const directory = mkdtempSync(join(tmpdir(), "acp-restart-locks-"));
    try {
      writeFileSync(join(directory, "stale.lock"), JSON.stringify({ pid: 58370, started_at: "2026-06-01T00:00:00Z" }));
      utimesSync(join(directory, "stale.lock"), new Date("2026-06-01"), new Date("2026-06-01"));
      writeFileSync(join(directory, "live.lock"), JSON.stringify({ pid: 58370, started_at: "2026-11-06T10:47:05Z" }));
      writeFileSync(join(directory, "other.lock"), JSON.stringify({ pid: 1 }));
      writeFileSync(join(directory, "notes.json"), "{}");
      const locks = ["stale", "live", "other", "missing"].map((sessionId) => ({ sessionId, path: join(directory, `${sessionId}.lock`) }));
      expect(sessionHeldBy(locks, [58321, 58370])).toBe("live");
      expect(sessionHeldBy(locks, [2])).toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("finds Kiro's session locks where Kiro 2 and Kiro 3 keep them", () => {
    const root = mkdtempSync(join(tmpdir(), "kiro-sessions-"));
    try {
      mkdirSync(join(root, "cli"));
      writeFileSync(join(root, "cli", "a28d7390.lock"), JSON.stringify({ pid: 1 }));
      writeFileSync(join(root, "cli", "a28d7390.json"), "{}");
      // Kiro 3.1: <root>/<workspace hash>/<session>/.lock beside session.json; .index is no session.
      mkdirSync(join(root, "b46ad781d995a6ec", "sess_6200"), { recursive: true });
      mkdirSync(join(root, "b46ad781d995a6ec", ".index"), { recursive: true });
      mkdirSync(join(root, "b46ad781d995a6ec", "sess_closed"), { recursive: true });
      writeFileSync(join(root, "b46ad781d995a6ec", "sess_6200", ".lock"), JSON.stringify({ pid: 5024 }));
      writeFileSync(join(root, "b46ad781d995a6ec", ".index", ".lock"), "");
      expect(kiroSessionLocks(root).map((lock) => lock.sessionId).sort()).toEqual(["a28d7390", "sess_6200"]);
      expect(sessionHeldBy(kiroSessionLocks(root), [5011, 5024])).toBe("sess_6200");
      expect(kiroSessionLock("sess_6200", root)).toBe(join(root, "b46ad781d995a6ec", "sess_6200", ".lock"));
      expect(kiroSessionLock("sess_closed", root)).toBe(join(root, "cli", "sess_closed.lock"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

});

describe("acp-restart on Windows", () => {
  // Windows lists a quoted word with its spaces as one word (WORD_SPACE between).
  const w = (text: string) => text.replace(/_/g, WORD_SPACE);
  const pwsh = w("C:/Program_Files/PowerShell/7/pwsh -NoLogo");

  it("finds an agent run from PowerShell under a path with spaces, and types the restart there", () => {
    const result = plan([
      { pid: 100, ppid: 1, args: pwsh },
      { pid: 200, ppid: 100, args: w("C:/Users/Some_One/AppData/Local/copilot --resume s1") },
    ], { copilot: { state: "idle", externalSessionId: "s1" } });
    expect(result).toMatchObject({ ok: true, agent: "copilot", viaShell: true, shell: "pwsh", agentPid: 200 });
    expect(result.ok && result.argv.slice(1)).toEqual(["acp-session", "--agent", "github-copilot-cli", "--tui", "'C:/Users/Some One/AppData/Local/copilot' --resume s1"]);
  });

  it("starts the wrapper afresh on a session its agent named but never wrote", () => {
    const result = planAcpRestart({
      paneId: "%7", panePid: 100, agentsCommand: AGENTS_BIN, hostProcessId: 200,
      processes: [{ pid: 100, ppid: 1, args: pwsh }, { pid: 200, ppid: 100, args: "C:/x/agents acp-session --agent github-copilot-cli --tui copilot" }],
      stateOf: () => ({ state: "idle", externalSessionId: "named-only" }),
      sessionWritten: (_, id) => id !== "named-only",
    });
    expect(result).toMatchObject({ ok: true, sessionId: undefined, viaShell: true, shell: "pwsh" });
    expect(result.ok && result.argv.at(-1)).toBe("copilot");
    const byHand = planAcpRestart({
      paneId: "%7", panePid: 100, agentsCommand: AGENTS_BIN,
      processes: [{ pid: 100, ppid: 1, args: pwsh }, { pid: 200, ppid: 100, args: "C:/x/copilot --model m" }],
      stateOf: () => ({ state: "idle", externalSessionId: "named-only" }),
      sessionWritten: (_, id) => id !== "named-only",
    });
    expect(byHand).toMatchObject({ ok: true, sessionId: undefined, agentPid: 200 });
    expect(byHand.ok && byHand.argv.at(-1)).toBe("C:/x/copilot --model m");
  });

  it("reads the wrapper's --tui as one word", () => {
    expect(wrapperOption(w("C:/x/agents acp-session --agent kiro --tui kiro-cli_chat_--resume-id_s --pane %1"), "--tui")).toBe("kiro-cli chat --resume-id s");
  });

  it("quotes words for PowerShell and cmd.exe", () => {
    expect(pwshQuote("C:/x/agents")).toBe("C:/x/agents");
    expect(pwshQuote("copilot --resume it's")).toBe("'copilot --resume it''s'");
    expect(cmdQuote("C:/Program Files/agents")).toBe('"C:/Program Files/agents"');
    expect(cmdQuote('say "hi"')).toBe('"say \\"hi\\""');
  });
});
