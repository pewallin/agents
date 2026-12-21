import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentChoices, approvalLevels, approvalsOf, sessionApprovals, commandWith, commandWithApprovals, effectiveSettings, nameThreadAgent, noApprovalsReason, noCompactionReason, noEffortReason, noteSettings, restCompaction, workersSettings, writeNoteSettings, writeRestCompaction, writeSettings } from "./agent-settings.js";
import { recordDir } from "./record.js";

let program: string;
// The machine's own Kiro settings (its engine, its default model) are not read: HOME is the test's.
const realHome = process.env.HOME;
beforeEach(() => {
  program = fs.mkdtempSync(path.join(os.tmpdir(), "agent-settings-"));
  process.env.HOME = program;
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Butik", folder: "/w", agent: "kiro-cli chat --agent agents-reporting" }));
  fs.mkdirSync(recordDir(program, "fix"), { recursive: true });
  fs.writeFileSync(path.join(recordDir(program, "fix"), "task.json"), JSON.stringify({ title: "Fix", launchCommand: "kiro-cli chat" }));
});
afterEach(() => { process.env.HOME = realHome; fs.rmSync(program, { recursive: true, force: true }); });

describe("an agent's command with a model and an effort", () => {
  it("uses each agent's own options, in place of those its command names", () => {
    expect(commandWith("claude --model sonnet --dangerously-skip-permissions", "opus", "high")).toBe("claude --dangerously-skip-permissions --model opus --effort high");
    expect(commandWith("codex -c model_reasoning_effort=low -m gpt-5", "gpt-5.1-codex", "high")).toBe("codex --model gpt-5.1-codex -c model_reasoning_effort=high");
    expect(commandWith("kiro-cli chat --agent agents-reporting", "claude-opus-4.5", "high")).toBe("kiro-cli chat --agent agents-reporting --model claude-opus-4.5 --effort high");
    expect(commandWith("opencode --model=a/b", "c/d")).toBe("opencode --model c/d");
    expect(commandWith("claude --model sonnet")).toBe("claude --model sonnet");
    expect(commandWith("cat", "x", "y")).toBe("cat");
  });
});

describe("an agent's effort and approval levels", () => {
  it("says why an agent takes no effort: none at all, or Kiro on its Auto model", () => {
    expect(noEffortReason("opencode", undefined, "OpenCode")).toBe("OpenCode has no effort setting.");
    const none = () => undefined;
    expect(noEffortReason("kiro-cli chat", undefined, "Kiro", none)).toMatch(/Auto model takes no effort/);
    expect(noEffortReason("kiro-cli chat", "auto", "Kiro", none)).toMatch(/Auto model/);
    // The model its command names, or Kiro's own default, counts too.
    expect(noEffortReason("kiro-cli chat --model claude-opus-5.5", undefined, "Kiro", none)).toBeUndefined();
    expect(noEffortReason("kiro-cli chat", undefined, "Kiro", (key) => key === "chat.defaultModel" ? "claude-opus-5.5" : undefined)).toBeUndefined();
    expect(noEffortReason("kiro-cli chat --v3 --model m", undefined, "Kiro", none)).toMatch(/V3 engine/);
    expect(noEffortReason("kiro-cli chat --model m", undefined, "Kiro", (key) => key === "chat.agentEngine" ? "v3" : undefined)).toMatch(/V3 engine/);
    expect(noEffortReason("kiro-cli chat", "claude-opus-4.5", "Kiro", none)).toBeUndefined();
    expect(noEffortReason("claude", undefined, "Claude")).toBeUndefined();
  });

  it("has each agent's own levels, Auto for Claude and Codex, and none for Pi", () => {
    expect(approvalLevels("claude").map((level) => level.name)).toEqual(["Manual", "Accept edits", "Auto", "Bypass permissions"]);
    expect(approvalLevels("codex").map((level) => level.name)).toEqual(["Read-only", "Workspace access", "Auto review", "Full access"]);
    expect(approvalLevels("kiro-cli chat").map((level) => level.name)).toEqual(["Ask", "Allow all"]);
    expect(approvalLevels("pi")).toEqual([]);
    expect(noApprovalsReason("pi", "Pi")).toMatch(/asks about nothing/);
  });

  it("reads the level a command gives, and puts the chosen one in place of it", () => {
    expect(approvalsOf("claude --dangerously-skip-permissions")).toBe("bypassPermissions");
    expect(approvalsOf("claude")).toBe("default");
    expect(approvalsOf("codex --full-auto")).toBe("workspace-write");
    expect(approvalsOf("codex")).toBe("agent");
    expect(approvalsOf("kiro-cli chat -a")).toBe("all");
    expect(approvalsOf("kiro-cli chat")).toBe("ask");
    expect(commandWithApprovals("claude --dangerously-skip-permissions --model opus", "auto")).toBe("claude --model opus --permission-mode auto");
    expect(commandWithApprovals("codex -s read-only -a on-request -c approval_policy=never -m x", "agent-full-access")).toBe("codex -m x --dangerously-bypass-approvals-and-sandbox");
    expect(commandWithApprovals("codex --yolo", "agent")).toBe("codex");
    expect(commandWithApprovals("kiro-cli", "all")).toBe("kiro-cli chat --trust-all-tools");
    expect(commandWithApprovals("kiro-cli chat -a --agent x", "ask")).toBe("kiro-cli chat --agent x");
    expect(commandWithApprovals("opencode", "all")).toBe("opencode --auto");
    expect(commandWithApprovals("pi", "all")).toBe("pi");
  });

  it("has Copilot's own Permissions levels: only Allow All is an option of its command", () => {
    expect(approvalLevels("copilot").map((level) => level.name)).toEqual(["Manual", "Assisted", "Allow All"]);
    expect(approvalsOf("copilot --allow-all-tools")).toBe("on");
    expect(approvalsOf("copilot")).toBeUndefined();
    expect(commandWithApprovals("copilot --model x", "on")).toBe("copilot --model x --allow-all-tools");
    expect(commandWithApprovals("copilot --yolo --model x", "auto")).toBe("copilot --model x");
    // By name, as Copilot's own session names the level.
    expect(commandWithApprovals("copilot", "allow-all", [{ value: "allow-all", name: "Allow All" }])).toBe("copilot --allow-all-tools");
  });

  it("takes an agent's levels from what its sessions offer, as its chat view shows them", () => {
    const copilot = { configOptions: [
      { id: "mode", category: "mode", currentValue: "interactive", options: [{ value: "interactive", name: "Interactive" }, { value: "plan", name: "Plan" }] },
      { id: "allow_all", name: "Permissions", currentValue: "auto", options: [{ value: "off", name: "Manual" }, { value: "auto", name: "Assisted" }, { value: "on", name: "Allow All" }] },
    ] };
    expect(sessionApprovals("copilot", copilot)).toEqual({ levels: [{ value: "off", name: "Manual" }, { value: "auto", name: "Assisted" }, { value: "on", name: "Allow All" }], current: "auto" });
    // Claude's are its modes, without Plan; Kiro's modes are its agents, no levels.
    const claude = { modes: { currentModeId: "plan", availableModes: [{ id: "default", name: "Manual" }, { id: "plan", name: "Plan" }, { id: "auto", name: "Auto" }] } };
    expect(sessionApprovals("claude", claude)).toEqual({ levels: [{ value: "default", name: "Manual" }, { value: "auto", name: "Auto" }], current: "plan" });
    expect(sessionApprovals("kiro", claude)).toBeUndefined();
    expect(approvalLevels("copilot", [{ value: "x", name: "X" }])).toEqual([{ value: "x", name: "X" }]);
    expect(approvalLevels("kiro-cli chat", [{ value: "x", name: "X" }]).map((level) => level.value)).toEqual(["ask", "all"]);
  });
});

describe("a project's agent settings", () => {
  it("runs threads as the workers, the workers as the coordinator, unless they have their own", () => {
    expect(effectiveSettings(program)).toMatchObject({ agent: "kiro-cli chat --agent agents-reporting", from: "coordinator" });
    expect(effectiveSettings(program, "fix")).toMatchObject({ agent: "kiro-cli chat --agent agents-reporting", from: "coordinator" });
    writeSettings(program, { kind: "workers" }, { agent: "codex", effort: "high" });
    expect(effectiveSettings(program, "fix")).toMatchObject({ agent: "codex", effort: "high", from: "workers", command: "codex -c model_reasoning_effort=high" });
    writeSettings(program, { kind: "thread", task: "fix" }, { model: "gpt-5.1-codex" });
    expect(effectiveSettings(program, "fix")).toMatchObject({ agent: "codex", model: "gpt-5.1-codex", effort: "high", from: "thread" });
    writeSettings(program, { kind: "thread", task: "fix" }, { follow: true });
    expect(effectiveSettings(program, "fix").from).toBe("workers");
    writeSettings(program, { kind: "workers" }, { follow: true });
    expect(workersSettings(program)).toMatchObject({ agent: "kiro-cli chat --agent agents-reporting", from: "coordinator" });
    expect(JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8"))).toEqual({ name: "Butik", folder: "/w", agent: "kiro-cli chat --agent agents-reporting" });
  });

  it("takes an agent a coordinator names for a thread as the thread's own choice, and the workers' agent as following them", () => {
    writeSettings(program, { kind: "workers" }, { agent: "kiro-cli", approvals: "all" });
    nameThreadAgent(program, "fix", {});
    expect(effectiveSettings(program, "fix").from).toBe("workers");
    // Started on Claude: its own choice, shown on its page.
    nameThreadAgent(program, "fix", { agent: "claude" });
    expect(effectiveSettings(program, "fix")).toMatchObject({ agent: "claude", from: "thread" });
    expect(effectiveSettings(program, "fix").approvals).toBeUndefined();
    // Started again on Kiro, the workers' agent: it follows the workers again.
    nameThreadAgent(program, "fix", { agent: "kiro-cli chat" });
    expect(effectiveSettings(program, "fix")).toMatchObject({ agent: "kiro-cli", approvals: "all", from: "workers" });
    // A model of its own on the workers' agent keeps their approval level.
    nameThreadAgent(program, "fix", { model: "claude-sonnet-5.5" });
    expect(effectiveSettings(program, "fix")).toMatchObject({ agent: "kiro-cli", model: "claude-sonnet-5.5", approvals: "all", from: "thread" });
  });

  it("puts model and effort back to the agent's defaults with another agent, and keeps them with the same", () => {
    writeSettings(program, {kind: "coordinator"}, { model: "claude-opus-4.5" });
    expect(effectiveSettings(program)).toMatchObject({ model: "claude-opus-4.5" });
    writeSettings(program, { kind: "coordinator" }, { agent: "claude" });
    expect(effectiveSettings(program).model).toBeUndefined();
    writeSettings(program, { kind: "coordinator" }, { model: "opus", effort: "high" });
    writeSettings(program, { kind: "coordinator" }, { effort: "default" });
    expect(effectiveSettings(program)).toMatchObject({ agent: "claude", model: "opus", command: "claude --model opus" });
    expect(effectiveSettings(program).effort).toBeUndefined();
  });

  it("starts each record with its approval level, and refuses one its agent does not have", () => {
    writeSettings(program, { kind: "coordinator" }, { agent: "kiro-cli chat", approvals: "all" });
    expect(effectiveSettings(program).command).toBe("kiro-cli chat --trust-all-tools");
    expect(() => writeSettings(program, { kind: "coordinator" }, { approvals: "auto" })).toThrow(/not an approval level of kiro/);
    // Another agent starts from its command's own level.
    writeSettings(program, { kind: "coordinator" }, { agent: "claude" });
    expect(effectiveSettings(program).approvals).toBeUndefined();
    writeSettings(program, { kind: "workers" }, { approvals: "auto" });
    expect(workersSettings(program).command).toBe("claude --permission-mode auto");
  });

  it("refuses what a command line could not carry as one word", () => {
    expect(() => writeSettings(program, { kind: "coordinator" }, { model: "opus; rm -rf /" })).toThrow(/not a model/);
    expect(() => writeSettings(program, { kind: "thread", task: "nope" }, { model: "opus" })).toThrow(/No thread/);
  });
});

describe("what an agent offers", () => {
  it("lists the models and efforts of its newest session that had them", () => {
    const root = path.join(program, "sessions");
    fs.mkdirSync(path.join(root, "claude"), { recursive: true });
    const write = (name: string, opened: unknown, at: number) => {
      const file = path.join(root, "claude", `${name}.meta.json`);
      fs.writeFileSync(file, JSON.stringify({ opened }));
      fs.utimesSync(file, at, at);
    };
    write("old", { configOptions: [{ id: "model", category: "model", type: "select", options: [{ value: "sonnet", name: "Sonnet" }] }] }, 1000);
    write("new", { configOptions: [
      { id: "model", category: "model", type: "select", options: [{ value: "default", name: "Default" }, { value: "opus", name: "Opus" }, { value: "sonnet", name: "Sonnet" }] },
      { id: "effort", category: "thought_level", type: "select", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    ] }, 2000);
    write("none", {}, 3000);
    expect(agentChoices("claude", root)).toEqual({
      model: [{ value: "opus", name: "Opus" }, { value: "sonnet", name: "Sonnet" }],
      effort: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
    });
    fs.mkdirSync(path.join(root, "kiro"), { recursive: true });
    fs.writeFileSync(path.join(root, "kiro", "k.meta.json"), JSON.stringify({ opened: { models: { currentModelId: "auto", availableModels: [{ modelId: "auto", name: "Auto" }, { modelId: "claude-opus-4.5" }] } } }));
    expect(agentChoices("kiro", root)).toEqual({ model: [{ value: "auto", name: "Auto" }, { value: "claude-opus-4.5", name: "claude-opus-4.5" }] });
    expect(agentChoices("pi", root)).toEqual({});
  });
});

describe("Compact when resting", () => {
  it("is on for the coordinator and every thread until it is turned off", () => {
    expect(restCompaction(program)).toEqual({ on: true, from: "coordinator", workers: true });
    expect(restCompaction(program, "fix")).toEqual({ on: true, from: "workers", workers: true });
  });

  it("keeps the coordinator's, the workers' default and a thread's own apart; a thread follows again", () => {
    writeRestCompaction(program, { kind: "workers" }, false);
    expect(restCompaction(program)).toEqual({ on: true, from: "coordinator", workers: false });
    expect(restCompaction(program, "fix")).toEqual({ on: false, from: "workers", workers: false });
    writeRestCompaction(program, { kind: "thread", task: "fix" }, true);
    expect(restCompaction(program, "fix")).toEqual({ on: true, from: "thread", workers: false });
    writeRestCompaction(program, { kind: "coordinator" }, false);
    expect(restCompaction(program).on).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8")).restCompact).toEqual({ coordinator: false, workers: false });
    writeRestCompaction(program, { kind: "thread", task: "fix" }, undefined);
    expect(restCompaction(program, "fix")).toEqual({ on: false, from: "workers", workers: false });
    // On again is the default: nothing is kept for it, and the rest of program.json stays.
    writeRestCompaction(program, { kind: "workers" }, true);
    writeRestCompaction(program, { kind: "coordinator" }, true);
    const meta = JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8"));
    expect(meta.restCompact).toBeUndefined();
    expect(meta.name).toBe("Butik");
    expect(() => writeRestCompaction(program, { kind: "workers" }, undefined)).toThrow(/Only a thread/);
    expect(() => writeRestCompaction(program, { kind: "thread", task: "none" }, true)).toThrow(/No thread/);
  });

  it("says why an agent cannot compact: one with no compaction, or a session that offered none", () => {
    for (const agent of ["claude", "codex", "copilot", "pi", "kiro-cli chat", "opencode"]) expect(noCompactionReason(agent, agent)).toBeUndefined();
    expect(noCompactionReason("hermes", "Hermes")).toMatch(/Hermes cannot compact/);
    expect(noCompactionReason("copilot", "Copilot", false)).toMatch(/Update Copilot to 1\.0\.39/);
    expect(noCompactionReason("claude", "Claude", false)).toMatch(/did not offer/);
    expect(noCompactionReason("claude", "Claude", true)).toBeUndefined();
  });
});

describe("How the coordinator takes its threads' notes", () => {
  it("screens with the coordinator's agent and its cheapest model until the project chooses", () => {
    expect(noteSettings(program)).toEqual({ mode: "screen", agent: "kiro", agents: ["claude", "kiro"], fallback: "kiro" });
    // A coordinator whose agent cannot screen: Claude screens.
    writeSettings(program, { kind: "coordinator" }, { agent: "codex" });
    expect(noteSettings(program).agent).toBe("claude");
  });

  it("keeps the mode, the agent and its model; another agent starts from its cheapest", () => {
    expect(writeNoteSettings(program, { mode: "hold" }).mode).toBe("hold");
    expect(writeNoteSettings(program, { agent: "claude" })).toMatchObject({ agent: "claude", chosen: "claude" });
    expect(writeNoteSettings(program, { model: "sonnet" }).model).toBe("sonnet");
    expect(JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8"))).toMatchObject({ name: "Butik", noteWakes: "hold", noteScreener: { agent: "claude", model: "sonnet" } });
    expect(writeNoteSettings(program, { agent: "kiro" }).model).toBeUndefined();
    // Defaults are not kept.
    writeNoteSettings(program, { mode: "screen", agent: "default" });
    const meta = JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8"));
    expect(meta.noteWakes).toBeUndefined();
    expect(meta.noteScreener).toBeUndefined();
    expect(() => writeNoteSettings(program, { mode: "sometimes" })).toThrow(/screen, hold or always/);
    expect(() => writeNoteSettings(program, { agent: "codex" })).toThrow(/Only claude or kiro/);
  });
});
