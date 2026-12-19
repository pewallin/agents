import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { AcpPlanRecorder, readPlanFile, stepsFromList, threadStepsPath } from "../acp-plan.js";
import { ownThreadPage } from "../acp-host.js";
import { workerGuideLines } from "./briefs.js";
import { mcpArguments, MCP_TOOLS } from "./mcp.js";
import { taskPaths } from "./program.js";
import { listedSteps } from "./steps.js";
import { threadEntry } from "./threads.js";
import { writePlanFile } from "../acp-plan.js";

test("the list set has the first steps done and the next under way", () => {
  expect(stepsFromList(["Läs  koden", "Skriv testerna", " ", "Släpp"], 1)).toEqual([
    { text: "Läs koden", status: "completed" }, { text: "Skriv testerna", status: "in_progress" }, { text: "Släpp", status: "pending" },
  ]);
  expect(stepsFromList(["a", "b"], 2).map((step) => step.status)).toEqual(["completed", "completed"]);
});

test("a thread's own list outlives its host, and an ordinary pane's does not", () => {
  const dir = mkdtempSync(join(tmpdir(), "steps-"));
  try {
    const line = JSON.stringify({ method: "session/update", params: { update: { sessionUpdate: "plan", entries: [{ content: "Read", status: "completed" }, { content: "Fix", status: "in_progress" }] } } });
    const recorder = new AcpPlanRecorder(join(dir, "pane.plan.json"), () => ({ program: dir, task: "cart" }));
    recorder.agentLine(line);
    recorder.close();
    expect(existsSync(join(dir, "pane.plan.json"))).toBe(false);
    expect(readPlanFile(threadStepsPath(dir, "cart"))?.steps.map((step) => step.text)).toEqual(["Read", "Fix"]);
    expect(ownThreadPage(dir, "cart").steps).toHaveLength(2);
    expect(ownThreadPage(dir, "other").steps).toBeUndefined();
    const plain = new AcpPlanRecorder(join(dir, "plain.json"));
    plain.agentLine(line);
    expect(existsSync(join(dir, "tasks", "undefined"))).toBe(false);
    recorder.agentLine(JSON.stringify({ method: "session/update", params: { update: { sessionUpdate: "plan", entries: [] } } }));
    expect(existsSync(threadStepsPath(dir, "cart"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the tool gives the whole list, and a step is never an option", () => {
  expect(MCP_TOOLS.map((tool) => tool.name)).toContain("steps");
  expect(mcpArguments("steps", { steps: ["Läs", "--clear"], done: 1 })).toEqual({ argv: ["steps", "--done", "1", "Läs", "clear"] });
  expect(mcpArguments("steps", { steps: [] })).toEqual({ argv: ["steps", "--clear"] });
  expect(mcpArguments("steps", { steps: "Läs" }).error).toMatch(/list/);
});

test("workers are told to use it only without a list of their own", () => {
  const text = workerGuideLines("/nonexistent", "agents-app-control").join("\n");
  expect(text).toMatch(/Keep your\W+own todo list if you have one/);
});

test("the thread listing has the steps the thread keeps", () => {
  const dir = mkdtempSync(join(tmpdir(), "steps-"));
  try {
    writePlanFile(threadStepsPath(dir, "cart"), stepsFromList(["Read", "Fix"], 1));
    const row = { task: "cart", meta: { title: "Fixa korgen" }, report: undefined, files: taskPaths(dir, "cart") };
    const record = { paneID: "%987654", uuid: "u", task: "cart", role: "worker", program: dir };
    const entry = threadEntry(dir, row, record, undefined, () => undefined, []);
    expect(entry.plan).toMatchObject({ done: 1, total: 2, current: 1 });
    expect(threadEntry(dir, { ...row, task: "other" }, { ...record, task: "other" }, undefined, () => undefined, []).plan).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--done alone moves on in the list the thread set, and needs one", () => {
  const dir = mkdtempSync(join(tmpdir(), "steps-"));
  try {
    const file = threadStepsPath(dir, "cart");
    writePlanFile(file, stepsFromList(["Read", "Fix", "Ship"], 1));
    expect(listedSteps(file, [], { done: "2" })).toEqual(["Read", "Fix", "Ship"]);
    expect(listedSteps(file, ["Other"], { done: "0" })).toEqual(["Other"]);
    expect(listedSteps(file, ["Other"], { clear: true })).toEqual([]);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(() => listedSteps(threadStepsPath(dir, "none"), [], { done: "1" })).toThrow("exit 64");
      expect(() => listedSteps(file, [], {})).toThrow("exit 64");
    } finally {
      exit.mockRestore();
      write.mockRestore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
