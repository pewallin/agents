import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeNotes, claudeNotesFolder } from "./claude-notes.js";
import { itemStates, markItems, sourcesOfProject } from "./sources.js";
import { readJSON } from "../program.js";

let root: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sources-")));
  env = { CLAUDE_CONFIG_DIR: path.join(root, "claude") };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
function repository(name = "my.shop app") {
  const folder = path.join(root, name);
  fs.mkdirSync(path.join(folder, "src"), { recursive: true });
  git(folder, "init", "-q");
  git(folder, "commit", "-q", "--allow-empty", "-m", "first");
  return folder;
}
function note(folder: string, name: string, text: string) {
  const dir = claudeNotesFolder(folder, env);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
  return path.join(dir, name);
}
function project(folder: string) {
  const program = path.join(root, "program");
  fs.mkdirSync(program);
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder }));
  return program;
}

describe("Claude's notes on this computer", () => {
  it("are one folder for a repository, its folders and its worktrees", () => {
    const folder = repository();
    const tree = path.join(root, "tree");
    git(folder, "worktree", "add", "-q", tree);
    const dir = claudeNotesFolder(folder, env);
    expect(path.basename(path.dirname(dir))).toBe(folder.replace(/[^A-Za-z0-9]/g, "-"));
    expect(claudeNotesFolder(path.join(folder, "src"), env)).toBe(dir);
    expect(claudeNotesFolder(tree, env)).toBe(dir);
    const plain = path.join(root, "plain");
    fs.mkdirSync(plain);
    expect(claudeNotesFolder(plain, env)).toContain(plain.replace(/[^A-Za-z0-9]/g, "-"));
  });

  it("are where the user's settings moved them", () => {
    fs.mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
    fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR!, "settings.json"), JSON.stringify({ autoMemoryDirectory: path.join(root, "elsewhere") }));
    expect(claudeNotesFolder(root, env)).toBe(path.join(root, "elsewhere"));
  });

  it("are listed by what their head says, links and other files left out", () => {
    const folder = repository();
    expect(claudeNotes(folder, env)).toBeUndefined();
    note(folder, "MEMORY.md", "- [Deploys](deploys.md)");
    const file = note(folder, "deploys.md", "---\nname: deploy-days\ndescription: \"Tuesdays only\"\nmetadata:\n  type: feedback\n---\nOnly Tuesdays.");
    note(folder, "plain.md", "No head.");
    note(folder, "x.txt", "no");
    fs.writeFileSync(path.join(root, "secret.md"), "secret");
    fs.symlinkSync(path.join(root, "secret.md"), path.join(path.dirname(file), "link.md"));
    const source = claudeNotes(folder, env)!;
    expect(source.items.map((item) => [item.id, item.kind, item.title, item.summary, item.type])).toEqual([
      ["deploys.md", "note", "deploy-days", "Tuesdays only", "feedback"], ["MEMORY.md", "index", "MEMORY", undefined, undefined], ["plain.md", "note", "plain", undefined, undefined],
    ]);
    expect(JSON.stringify(source)).not.toContain("Only Tuesdays.");
  });
});

describe("a project's sources", () => {
  it("say what is new, changed, known and gone since it was read", () => {
    const folder = repository();
    const program = project(folder);
    expect(sourcesOfProject(program, env)).toEqual([]);
    for (const name of ["a.md", "b.md", "c.md"]) note(folder, name, name);
    const [source] = sourcesOfProject(program, env);
    markItems(program, source, ["a.md", "b.md", "c.md"], "kept", ["k-1"]);
    note(folder, "b.md", "other words");
    fs.rmSync(note(folder, "c.md", ""));
    note(folder, "d.md", "d");
    const ledger = readJSON(path.join(program, "sources.json"), { sources: {} });
    const now = itemStates(sourcesOfProject(program, env)[0], ledger);
    expect(Object.fromEntries(now.map((item) => [item.id, item.state]))).toEqual({ "a.md": "known", "b.md": "changed", "c.md": "gone", "d.md": "new" });
    expect(JSON.stringify(ledger)).not.toContain("other words");
    fs.rmSync(claudeNotesFolder(folder, env), { recursive: true });
    expect(itemStates(sourcesOfProject(program, env)[0], ledger).every((item) => item.state === "gone")).toBe(true);
  });
});

it("answers with every item, however long the answer is", () => {
  const folder = repository();
  const program = project(folder);
  const dir = path.dirname(note(folder, "note-0.md", "x"));
  for (let n = 1; n < 100; n += 1) fs.writeFileSync(path.join(dir, `note-${n}.md`), `---\ndescription: ${"long ".repeat(300)}\n---\nx`);
  // Read slowly, so that the pipe is full while it writes.
  const out = execFileSync("/bin/sh", ["-c", `"${process.execPath}" dist/cli.js project sources --program "${program}" --items --json | (sleep 1; cat)`], { encoding: "utf8", maxBuffer: 1 << 24, env: { ...process.env, ...env, AGENTS_NO_AUTO_SETUP: "1" } });
  expect(out.length).toBeGreaterThan(100_000);
  expect(JSON.parse(out).result.sources[0].items).toHaveLength(100);
}, 20_000);
