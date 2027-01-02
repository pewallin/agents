import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { taskPaths } from "./program.js";
import { appendEntry, recordDir } from "./record.js";
import { findThreads, oneThread, withNewestResolved } from "./thread-find.js";
import { programThreads } from "./threads.js";

function project(name: string, resolved: number, extra: Record<string, unknown> = {}) {
  const program = fs.mkdtempSync(path.join(os.tmpdir(), "thread-find-"));
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name, folder: "/repo", ...extra }));
  const thread = (task: string, title: string, at?: string) => {
    const files = taskPaths(program, task);
    fs.mkdirSync(files.dir, { recursive: true });
    fs.writeFileSync(files.brief, `# Task: ${task}\n`);
    fs.writeFileSync(files.meta, JSON.stringify({ task, title, createdAt: "2026-11-01T10:00:00.000Z", ...(at ? { resolved: at } : {}) }));
    if (at) appendEntry(recordDir(program, task), { kind: "resolved", at } as never);
  };
  for (let n = 0; n < resolved; n++) thread(`old-${n}`, `Mend fence ${n}`, new Date(Date.UTC(2026, 10, 2, 0, n)).toISOString());
  thread("gate", "Paint the gate");
  return program;
}

test("a phone gets the open threads and the newest resolved of several hundred", () => {
  const program = project("Garden", 300);
  const whole = { folder: "/repo", tmux: false, programs: [programThreads(program, [], new Map(), () => undefined)] };
  const narrow = withNewestResolved(whole, 10);
  expect(whole.programs[0].threads).toHaveLength(301);
  expect(narrow.programs[0].threads.map((thread) => thread.task)).toEqual(["gate", ...Array.from({ length: 10 }, (_, n) => `old-${299 - n}`)]);
  expect(JSON.stringify(narrow).length).toBeLessThan(JSON.stringify(whole).length / 15);
});

test("typed words find an old thread in any project but one put away", () => {
  const garden = project("Garden", 300);
  const away = project("Shed", 20, { archived: "2026-12-01T00:00:00.000Z" });
  const tasks = (words: string, limit = 50) => findThreads(words, limit, [garden, away]).programs.flatMap((program) => program.threads.map((thread) => thread.task));
  expect(tasks("FENCE 7")[0]).toBe("old-297");
  expect(tasks("mend old-3 garden", 200)).toContain("old-3");
  expect(tasks("garden", 3)).toEqual(["gate", "old-299", "old-298"]);
  expect(tasks("shed")).toEqual([]);
  expect(tasks("fence")).toHaveLength(50);
  // What the app needs to read a thread at all (AgentThread's fields that are not optional).
  expect(findThreads("gate", 50, [garden]).programs[0].threads[0]).toMatchObject({ task: "gate", program: garden, title: "Paint the gate", state: expect.any(String), sessions: [] });
});

test("one thread comes whole, and none for a task the project has not", () => {
  const garden = project("Garden", 3);
  expect(oneThread(garden, "old-1").programs[0].threads[0]).toMatchObject({ task: "old-1", state: "resolved", brief: taskPaths(garden, "old-1").brief });
  expect(oneThread(garden, "none").programs).toEqual([]);
});
