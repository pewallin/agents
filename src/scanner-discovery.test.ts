import { describe, expect, it } from "vitest";
import { findAgentLeafInTree, findAgentOnTtyProcessInTree } from "./scanner-discovery.js";
import type { ProcEntry, ProcessTree } from "./scanner-discovery.js";

function proc(
  pid: number,
  ppid: number,
  comm: string,
  tty: string,
  cpuPercent: number,
  memoryMB: number,
  args: string,
): ProcEntry {
  return { pid, ppid, comm, tty, cpuPercent, memoryMB, args };
}

function tree(entries: ProcEntry[]): ProcessTree {
  const byPid = new Map<number, ProcEntry>();
  const children = new Map<number, number[]>();
  const byTty = new Map<string, ProcEntry[]>();

  for (const entry of entries) {
    byPid.set(entry.pid, entry);
    const siblings = children.get(entry.ppid) || [];
    siblings.push(entry.pid);
    children.set(entry.ppid, siblings);
    if (entry.tty !== "??" && entry.tty !== "?") {
      const ttyEntries = byTty.get(entry.tty) || [];
      ttyEntries.push(entry);
      byTty.set(entry.tty, ttyEntries);
    }
  }

  return { byPid, children, byTty };
}

describe("findAgentLeafInTree", () => {
  it("prefers the deepest codex process over the node wrapper", () => {
    const processTree = tree([
      proc(41095, 1, "node", "ttys035", 0, 27, "node"),
      proc(42632, 41095, "node", "ttys035", 0, 0, "node /Users/peter/.nvm/versions/node/v22.20.0/bin/codex --full-auto"),
      proc(42633, 42632, "codex", "ttys035", 1, 73, "/Users/peter/.nvm/versions/node/v22.20.0/lib/node_modules/@openai/codex/vendor/codex/codex --full-auto"),
    ]);

    expect(findAgentLeafInTree(41095, processTree)).toEqual({
      agentName: "codex",
      process: processTree.byPid.get(42633),
    });
  });

  it("prefers the direct Codex process over a deeper helper whose path contains Codex", () => {
    const processTree = tree([
      proc(
        10,
        1,
        "codex",
        "ttys001",
        1,
        20,
        "codex --dangerously-bypass-approvals-and-sandbox resume thread-live",
      ),
      proc(
        11,
        10,
        "SkyComputerUseClient",
        "??",
        0,
        5,
        "/Users/peter/.codex/computer-use/Codex Computer Use.app/Contents/MacOS/SkyComputerUseClient mcp",
      ),
    ]);

    expect(findAgentLeafInTree(10, processTree)).toEqual({
      agentName: "codex",
      process: processTree.byPid.get(10),
    });
  });

  // A thread's Claude ran `codex exec` for four minutes and its pane read as a Codex that had
  // reported nothing (2026-12-24).
  it("keeps the pane's agent while it runs another agent as a tool", () => {
    const processTree = tree([
      proc(100, 1, "agents", "ttys001", 0, 60, "agents acp-session --agent claude-acp --tui claude"),
      proc(101, 100, "agents", "??", 0, 40, "agents claude-acp"),
      proc(102, 101, "claude", "??", 1, 160, "/Users/peter/.local/bin/claude --output-format stream-json"),
      proc(103, 102, "zsh", "??", 0, 2, "/bin/zsh -c codex exec -"),
      proc(104, 103, "node", "??", 0, 40, "node /usr/local/bin/codex exec -"),
      proc(105, 104, "codex", "??", 9, 300, "/usr/local/lib/codex/codex exec -"),
      proc(106, 103, "claude", "??", 9, 300, "claude -p --model haiku"),
    ]);

    expect(findAgentLeafInTree(100, processTree)).toEqual({ agentName: "claude", process: processTree.byPid.get(102) });
  });

  it("does not take an agent's fork, before it runs its command, for the agent", () => {
    const processTree = tree([
      proc(100, 1, "zsh", "ttys001", 0, 8, "-zsh"),
      proc(102, 100, "claude", "ttys001", 1, 160, "claude"),
      proc(103, 102, "claude", "ttys001", 0, 2, "claude"),
    ]);

    expect(findAgentLeafInTree(100, processTree)?.process?.pid).toBe(102);
  });

  it("follows Kiro's own chain of programs, and not a Kiro it runs as a tool", () => {
    const processTree = tree([
      proc(100, 1, "kiro-cli", "ttys001", 0, 10, "kiro-cli chat"),
      proc(101, 100, "kiro-cli-chat", "ttys001", 1, 90, "kiro-cli-chat chat"),
      proc(102, 101, "bash", "??", 0, 2, "bash -c kiro-cli chat --no-interactive"),
      proc(103, 102, "kiro-cli-chat", "??", 5, 200, "kiro-cli-chat chat --no-interactive"),
    ]);

    expect(findAgentLeafInTree(100, processTree)?.process?.pid).toBe(101);
  });
});

describe("findAgentOnTtyProcessInTree", () => {
  it("prefers the deepest tty-matching agent process", () => {
    const processTree = tree([
      proc(69627, 1, "copilot", "ttys024", 0, 3, "copilot --yolo"),
      proc(69629, 69627, "copilot", "ttys024", 0, 6, "/Users/peter/.local/bin/copilot --yolo"),
      proc(69927, 69629, "copilot", "ttys024", 1, 18, "/Users/peter/.local/bin/copilot extension_bootstrap.mjs"),
    ]);

    expect(findAgentOnTtyProcessInTree("/dev/ttys024", processTree)).toEqual({
      agentName: "copilot",
      process: processTree.byPid.get(69927),
    });
  });

  it("normalizes kiro-cli-chat process names", () => {
    const processTree = tree([
      proc(71000, 1, "zsh", "ttys030", 0, 8, "zsh"),
      proc(71042, 71000, "kiro-cli-chat", "ttys030", 2, 90, "kiro-cli-chat chat --tui"),
    ]);

    expect(findAgentOnTtyProcessInTree("/dev/ttys030", processTree)).toEqual({
      agentName: "kiro",
      process: processTree.byPid.get(71042),
    });
  });

  it("detects hermes when launched from a shell via python", () => {
    const processTree = tree([
      proc(72000, 1, "-zsh", "ttys016", 0, 8, "-zsh"),
      proc(
        72042,
        72000,
        "/Users/clawd/.he",
        "ttys016",
        2,
        214,
        "/Users/clawd/.hermes/hermes-agent/venv/bin/python3 /Users/clawd/.local/bin/hermes",
      ),
    ]);

    expect(findAgentOnTtyProcessInTree("/dev/ttys016", processTree)).toEqual({
      agentName: "hermes",
      process: processTree.byPid.get(72042),
    });
  });
});
