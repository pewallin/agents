import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkedAddress, copiedThreads, fetchClaudeProject, followClaudeProject, followedClaudeProject } from "./claude-project.js";

let root: string;
let notes: string;
let program: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-project-")));
  notes = path.join(root, "notes");
  program = path.join(root, "program");
  fs.mkdirSync(notes);
  fs.mkdirSync(program);
  git(notes, "init", "-q", "-b", "claude/notes");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", ...args], { stdio: "pipe" });
const hash = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
/** What the job at Claude leaves: the files, and a list of them (`said`: what the list claims instead). */
function copy(files: Record<string, string>, { folder = "shop", said = {}, leftOut = [] as string[] }: { folder?: string; said?: Record<string, string>; leftOut?: string[] } = {}) {
  const at = path.join(notes, folder);
  fs.rmSync(at, { recursive: true, force: true });
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(at, "memory", name)), { recursive: true });
    fs.writeFileSync(path.join(at, "memory", name), text);
  }
  const list = { ...files, ...said };
  fs.writeFileSync(path.join(at, "manifest.json"), JSON.stringify({ format: 1, project: "Shop", method: "written out", copiedAt: "2026-12-25T03:00:00Z", leftOut, files: Object.entries(list).map(([name, text]) => ({ path: name, bytes: Buffer.byteLength(text), sha256: hash(text), ...(name === "deploys.md" ? { changedAt: "2026-12-24T10:00:00Z" } : {}) })) }));
}
function commit() {
  git(notes, "add", "-A");
  git(notes, "commit", "-q", "-m", "copy");
}
const code = (run: () => unknown) => { try { run(); } catch (error) { return (error as { code?: string }).code; } return undefined; };
const follow = (given = {}) => followClaudeProject(program, { url: notes, isPrivate: true, ...given }, []);

describe("a project at Claude, by its copy", () => {
  it("gives the files as they were copied, with what their heads say", () => {
    copy({ "MEMORY.md": "- [Deploys](deploys.md)\n", "deploys.md": "---\nname: Deploys\ndescription: Tuesdays only\ntype: project\n---\nÅäö, bara tisdagar.\n", "old/plain.md": "x\r\n\r\n" }, { leftOut: ["long.md"] });
    commit();
    const source = followedClaudeProject(program, follow());
    expect(source.items.map((item) => [item.id, item.kind, item.title, item.updatedAt, item.problem])).toEqual([
      ["deploys.md", "note", "Deploys", "2026-12-24T10:00:00Z", undefined], ["MEMORY.md", "index", "MEMORY", "2026-12-25T03:00:00Z", undefined], ["old/plain.md", "note", "plain", "2026-12-25T03:00:00Z", undefined],
    ]);
    expect(source).toMatchObject({ kind: "claude-project", title: "Shop at Claude", leftOut: ["long.md"], copiedAt: "2026-12-25T03:00:00Z" });
    expect(source.read("deploys.md")).toContain("Åäö, bara tisdagar.");
    expect(source.read("old/plain.md")).toBe("x\r\n\r\n");
    expect(JSON.stringify(source)).not.toContain("tisdagar");
  });

  it("gives the copied threads, and which are not what their list says", () => {
    copy({ "a.md": "a" });
    commit();
    expect(copiedThreads(program, follow())).toEqual([]);
    const at = path.join(notes, "shop/threads");
    fs.mkdirSync(at);
    fs.writeFileSync(path.join(at, "cmsg_1.txt"), "one");
    fs.writeFileSync(path.join(at, "cmsg_2.txt"), "reworded");
    const list = [{ id: "cmsg_1", title: "One", resolvedAt: null, sha256: hash("one") }, { id: "cmsg_2", sha256: hash("two") }, { id: "cmsg_3", sha256: null }, { id: "../memory/a", sha256: hash("a") }];
    fs.writeFileSync(path.join(at, "manifest.json"), JSON.stringify({ format: 1, threads: list }));
    commit();
    const next = fetchClaudeProject(program, { url: notes, branch: "claude/notes", folder: "shop", fetchedAt: "", commit: "" });
    expect(copiedThreads(program, next)).toEqual([{ id: "cmsg_1", title: "One", sha256: hash("one"), text: "one" }, { id: "cmsg_2", sha256: hash("two"), text: undefined }]);
  });

  it("says which files are not what the list says", () => {
    copy({ "a.md": "a", "b.md": "reworded" }, { said: { "b.md": "as it was", "c.md": "never came" } });
    fs.writeFileSync(path.join(notes, "shop/memory/d.md"), "not in the list");
    commit();
    expect(followedClaudeProject(program, follow()).items.map((item) => [item.id, item.problem])).toEqual([["a.md", undefined], ["b.md", "differs"], ["c.md", "missing"], ["d.md", "unlisted"]]);
  });

  it.skipIf(process.platform === "win32")("leaves links out", () => {
    fs.writeFileSync(path.join(root, "secret.md"), "secret");
    copy({ "a.md": "a" });
    fs.symlinkSync(path.join(root, "secret.md"), path.join(notes, "shop/memory/link.md"));
    commit();
    expect(followedClaudeProject(program, follow()).items.map((item) => item.id)).toEqual(["a.md"]);
  });

  it("fetches the newest copy, also after the branch was written over, and keeps the last good one", () => {
    copy({ "a.md": "a" });
    commit();
    const first = follow();
    copy({ "a.md": "a, changed" });
    git(notes, "add", "-A");
    git(notes, "commit", "-q", "--amend", "-m", "again");
    expect(followedClaudeProject(program, first).read("a.md")).toBe("a");
    const second = fetchClaudeProject(program, first);
    expect(followedClaudeProject(program, second).read("a.md")).toBe("a, changed");
    fs.writeFileSync(path.join(notes, "shop/manifest.json"), "{");
    commit();
    expect(code(() => fetchClaudeProject(program, second))).toBe("badManifest");
    expect(followedClaudeProject(program, second).read("a.md")).toBe("a, changed");
  });

  it("asks which folder when there are several, and leaves nothing behind when it is refused", () => {
    copy({ "a.md": "a" });
    copy({ "b.md": "b" }, { folder: "home" });
    commit();
    expect(code(() => follow())).toBe("whichFolder");
    expect(code(() => follow({ folder: "nope" }))).toBe("whichFolder");
    expect(code(() => follow({ branch: "main" }))).toBe("noNotes");
    expect(fs.readdirSync(path.join(program, "sources"))).toEqual([]);
    expect(followedClaudeProject(program, follow({ folder: "home" })).items.map((item) => item.id)).toEqual(["b.md"]);
  });

  it("refuses the project's code repository, and one that may be public", () => {
    copy({ "a.md": "a" });
    commit();
    const app = path.join(root, "app");
    fs.mkdirSync(app);
    git(app, "init", "-q");
    git(app, "remote", "add", "origin", notes);
    expect(code(() => followClaudeProject(program, { url: notes, isPrivate: true }, [app]))).toBe("codeRepository");
    expect(code(() => follow({ isPrivate: false }))).toBe("maybePublic");
  });

  it("takes only addresses that are one", () => {
    for (const good of ["https://github.com/someone/notes", "git@github.com:someone/notes.git", "ssh://git@example.com:22/notes"]) expect(checkedAddress(good)).toBe(good);
    for (const bad of ["--upload-pack=x", "ext::sh -c x", "http://example.com/notes", "https://user:secret@example.com/notes", "ssh://-oProxyCommand=x/notes", "notes"]) expect(code(() => checkedAddress(bad)), bad).toBe("badAddress");
  });
});

it("is followed, read, marked and let go of by command", () => {
  copy({ "a.md": "the words", "b.md": "reworded" }, { said: { "b.md": "as it was" } });
  commit();
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop" }));
  const run = (...args: string[]) => {
    try {
      return JSON.parse(execFileSync(process.execPath, ["dist/cli.js", "project", "sources", ...args, "--program", program, "--json"], { encoding: "utf8", env: { ...process.env, AGENTS_NO_AUTO_SETUP: "1" } }));
    } catch (error) { return JSON.parse((error as { stdout: string }).stdout); }
  };
  expect(run("fetch").error.code).toBe("notFollowed");
  expect(run("follow", notes, "--private").result).toMatchObject({ followed: true, folder: "shop", changed: true });
  expect(run("follow", notes, "--private").error.code).toBe("followsAlready");
  expect(run("fetch").result.changed).toBe(false);
  expect(run("read", "claude-project/a.md").result).toMatchObject({ words: "data", text: "the words" });
  expect(run("read", "claude-project/b.md").error.code).toBe("copyDiffers");
  expect(run("mark", "claude-project/a.md", "--outcome", "kept").ok).toBe(true);
  expect(run().result.sources[0].counts).toMatchObject({ items: 2, new: 1, known: 1, unreadable: 1 });
  expect(run("unfollow").ok).toBe(true);
  expect(run().result.sources).toEqual([]);
  expect(fs.existsSync(path.join(program, "sources", "claude-project.git"))).toBe(false);
}, 30_000);
