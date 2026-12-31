import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { programMeta, recordAround, setProgramFolder } from "./program.js";
import { appendRun, recordDir } from "./record.js";
import { resumeLaunch } from "./record-resume.js";
import { transcriptLookup } from "./threads.js";

let root: string;
let program: string;
const folder = (name: string) => { const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-folder-")));
  program = folder("projects/shop");
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder: folder("old"), repo: "remote:example.com/old", created: "2026-12-01T00:00:00.000Z", color: "teal" }));
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe("a project's folder", () => {
  it("changes alone, and the repository of the old one goes with it", () => {
    setProgramFolder(program, folder("new"));
    expect(programMeta(program)).toEqual({ name: "Shop", folder: path.join(root, "new"), created: "2026-12-01T00:00:00.000Z", color: "teal" });
    const code = folder("code");
    git(code, "init", "-q");
    git(code, "remote", "add", "origin", "git@example.com:me/shop.git");
    setProgramFolder(program, code);
    expect(programMeta(program)).toMatchObject({ folder: code, repo: "remote:example.com/me/shop" });
    // A folder inside a repository is not the repository.
    setProgramFolder(program, folder("code/web"));
    expect(programMeta(program)?.repo).toBeUndefined();
  });

  it("lies in a project's record or it does not, also by a link", () => {
    expect(recordAround(folder("new"))).toBeUndefined();
    expect(recordAround(program)).toBe(program);
    expect(recordAround(folder("projects/shop/tasks/cart/files"))).toBe(program);
    fs.symlinkSync(path.join(program, "tasks"), path.join(root, "link"));
    expect(recordAround(path.join(root, "link", "cart"))).toBe(program);
    // A program.json of someone's code is no project's.
    fs.writeFileSync(path.join(folder("other"), "program.json"), JSON.stringify({ name: "a program" }));
    expect(recordAround(path.join(root, "other"))).toBeUndefined();
  });

  it("keeps the agents' sessions when it changes: Claude's lies under the folder it began in", () => {
    const dir = recordDir(program);
    appendRun(dir, { id: "r-1", agent: "claude", session: "s1", start: "fresh", startedAt: "2026-12-04T10:00:00.000Z" });
    const began = path.join(folder("claude/projects/old"), "s1.jsonl");
    fs.writeFileSync(began, "{}\n");
    const lookup = () => transcriptLookup((_agent, session) => (session === "s1" ? began : undefined));
    setProgramFolder(program, folder("new"));
    expect(resumeLaunch(program, undefined, "claude", { transcriptOf: lookup() })).toEqual({ command: "claude --resume s1", session: "s1" });
  });
});
