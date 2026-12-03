import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentChoices, commandWith, effectiveSettings, workersSettings, writeSettings } from "./agent-settings.js";
import { recordDir } from "./record.js";

let program: string;
beforeEach(() => {
  program = fs.mkdtempSync(path.join(os.tmpdir(), "agent-settings-"));
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Butik", folder: "/w", agent: "kiro-cli chat --agent agents-reporting" }));
  fs.mkdirSync(recordDir(program, "fix"), { recursive: true });
  fs.writeFileSync(path.join(recordDir(program, "fix"), "task.json"), JSON.stringify({ title: "Fix", launchCommand: "kiro-cli chat" }));
});
afterEach(() => { fs.rmSync(program, { recursive: true, force: true }); });

describe("an agent's command with a model and an effort", () => {
  it("uses each agent's own options, in place of those its command names", () => {
    expect(commandWith("claude --model sonnet --dangerously-skip-permissions", "opus", "high")).toBe("claude --dangerously-skip-permissions --model opus --effort high");
    expect(commandWith("codex -c model_reasoning_effort=low -m gpt-5", "gpt-5.1-codex", "high")).toBe("codex --model gpt-5.1-codex -c model_reasoning_effort=high");
    expect(commandWith("kiro-cli chat --agent agents-reporting", "claude-opus-4.5", "high")).toBe("kiro-cli chat --agent agents-reporting --model claude-opus-4.5");
    expect(commandWith("opencode --model=a/b", "c/d")).toBe("opencode --model c/d");
    expect(commandWith("claude --model sonnet")).toBe("claude --model sonnet");
    expect(commandWith("cat", "x", "y")).toBe("cat");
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
