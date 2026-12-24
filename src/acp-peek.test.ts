import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changesSince, commitChanges, commitInfo, ignoredFiles, inside, looksLikePath, peekFile, readBeads, resolveNames, snapshotTree, splitLine, treeDiff, workRoots } from "./acp-peek.js";

let root: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" } });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "acp-peek-")));
  git("init", "-q", "-b", "main");
  mkdirSync(join(root, "web/src"), { recursive: true });
  writeFileSync(join(root, "web/src/view.css"), Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"));
  writeFileSync(join(root, "README.md"), "# Hello\n");
  writeFileSync(join(root, "shot.png"), "png");
  mkdirSync(join(root, ".beads"));
  writeFileSync(join(root, ".beads/issues.jsonl"), `${JSON.stringify({ id: "bd-abhn", title: "Native ACP view", status: "in_progress", priority: 1 })}\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "First");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("names", () => {
  it("splits a line off a name", () => {
    expect(splitLine("view.css:12")).toEqual({ name: "view.css", line: 12 });
    expect(splitLine("view.css:12:3")).toEqual({ name: "view.css", line: 12 });
    expect(splitLine("a/view.css#L40")).toEqual({ name: "a/view.css", line: 40 });
    expect(splitLine("view.css")).toEqual({ name: "view.css" });
  });

  it("knows what could be a path", () => {
    expect(looksLikePath("web/src/view.css")).toBe(true);
    expect(looksLikePath("view.css")).toBe(true);
    expect(looksLikePath("npm run build")).toBe(false);
    expect(looksLikePath("https://example.com/a.js")).toBe(false);
    expect(looksLikePath("main")).toBe(false);
  });

  it("resolves files, unique file names, images, beads and commits, and nothing outside the directory", async () => {
    const sha = git("rev-parse", "HEAD").trim();
    const resolved = await resolveNames(
      ["web/src/view.css:3", "view.css", "shot.png", "bd-abhn", sha.slice(0, 7), "../etc/passwd", "/etc/hosts", "missing.ts"],
      { cwd: root, files: async () => git("ls-files").split("\n").filter(Boolean) },
    );
    expect(resolved["web/src/view.css:3"]).toEqual({ kind: "file", path: join(root, "web/src/view.css"), rel: "web/src/view.css", line: 3 });
    expect(resolved["view.css"]).toMatchObject({ kind: "file", rel: "web/src/view.css" });
    expect(resolved["shot.png"]).toMatchObject({ kind: "image" });
    expect(resolved["bd-abhn"]).toEqual({ kind: "bead", id: "bd-abhn", title: "Native ACP view", status: "in_progress" });
    expect(resolved[sha.slice(0, 7)]).toMatchObject({ kind: "commit", sha, subject: "First" });
    expect(resolved["../etc/passwd"]).toBeNull();
    // An absolute path that exists is a link, as in the terminal; reading it is not allowed.
    expect(resolved["/etc/hosts"]).toMatchObject({ kind: "file", path: realpathSync("/etc/hosts") });
    expect(resolved["missing.ts"]).toBeNull();
  });

  it("takes a pull request written as name #N for the one repository of that name", async () => {
    git("remote", "add", "origin", "git@github.com:acme/product-hub.git");
    const other = realpathSync(mkdtempSync(join(tmpdir(), "acp-other-")));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: other });
      execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/order-service"], { cwd: other });
      const resolved = await resolveNames(
        ["product-hub #17", "product-hub#17", "acme/order-service#4", "beryl/order-service#4", "platform-tools #2"],
        { cwd: root, files: async () => [], near: async () => [other] },
      );
      expect(resolved["product-hub #17"]).toEqual({ kind: "url", url: "https://github.com/acme/product-hub/issues/17" });
      expect(resolved["product-hub#17"]).toEqual({ kind: "url", url: "https://github.com/acme/product-hub/issues/17" });
      expect(resolved["acme/order-service#4"]).toEqual({ kind: "url", url: "https://github.com/acme/order-service/issues/4" });
      // Another owner's, or a repository none of the folders has, is no link.
      expect(resolved["beryl/order-service#4"]).toBeNull();
      expect(resolved["platform-tools #2"]).toBeNull();
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("finds names in the coordinators' program folders and under ~", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "acp-home-")));
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      const program = join(home, ".agents/projects/app");
      mkdirSync(join(program, "tasks/ui"), { recursive: true });
      writeFileSync(join(program, "OVERVIEW.md"), "# Overview\n");
      writeFileSync(join(program, "tasks/ui/report.md"), "done\n");
      const resolved = await resolveNames(
        ["OVERVIEW.md", "tasks/ui/report.md", "~/.agents/projects/app/", "~/.agents/projects/app/OVERVIEW.md", "~/nothing.md"],
        { cwd: root, files: async () => [], bases: async () => [program] },
      );
      expect(resolved["OVERVIEW.md"]).toMatchObject({ kind: "file", path: join(program, "OVERVIEW.md"), rel: "~/.agents/projects/app/OVERVIEW.md" });
      expect(resolved["tasks/ui/report.md"]).toMatchObject({ kind: "file", path: join(program, "tasks/ui/report.md") });
      expect(resolved["~/.agents/projects/app/"]).toMatchObject({ kind: "dir", path: program });
      expect(resolved["~/.agents/projects/app/OVERVIEW.md"]).toMatchObject({ kind: "file" });
      expect(resolved["~/nothing.md"]).toBeNull();
    } finally {
      process.env.HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("finds a path written relative to another repository the agent worked in", async () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), "acp-other-")));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: other });
      mkdirSync(join(other, "src/deep"), { recursive: true });
      writeFileSync(join(other, "src/acp-peek.ts"), "export {};\n");
      // The agent read src/deep/x.ts there and ran a command in the pane's own directory.
      const near = await workRoots([join(other, "src/deep"), join(root, "web/src"), "/no/such/folder", "relative"], root);
      expect(near).toEqual([other]);
      const resolved = await resolveNames(["src/acp-peek.ts:3", "README.md", "src/nothing.ts"], { cwd: root, files: async () => [], near: async () => near });
      expect(resolved["src/acp-peek.ts:3"]).toEqual({ kind: "file", path: join(other, "src/acp-peek.ts"), rel: join(other, "src/acp-peek.ts").replace(homedir(), "~"), line: 3 });
      // The pane's own directory comes first.
      expect(resolved["README.md"]).toMatchObject({ path: join(root, "README.md") });
      expect(resolved["src/nothing.ts"]).toBeNull();
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("finds a bare name in a folder git ignores when no other file has it, never in a heavy folder", async () => {
    writeFileSync(join(root, ".gitignore"), ".agents/*\n!.agents/skills\nnode_modules/\n");
    mkdirSync(join(root, ".agents/tasks/ui"), { recursive: true });
    mkdirSync(join(root, "node_modules/x"), { recursive: true });
    writeFileSync(join(root, ".agents/tasks/ui/report.md"), "done\n");
    writeFileSync(join(root, ".agents/tasks/ui/README.md"), "# Not this one\n");
    writeFileSync(join(root, "node_modules/x/index.js"), "");
    const files = async () => git("ls-files", "--cached", "--others", "--exclude-standard").split("\n").filter(Boolean);
    const resolved = await resolveNames(["report.md", "README.md", "index.js"], { cwd: root, files });
    expect(resolved["report.md"]).toMatchObject({ kind: "file", rel: ".agents/tasks/ui/report.md" });
    // The project's own README comes first: an ignored file of that name does not make it ambiguous.
    expect(resolved["README.md"]).toMatchObject({ kind: "file", rel: "README.md" });
    expect(resolved["index.js"]).toBeNull();
    // A pane standing in the ignored folder finds what is under it.
    const inTasks = join(root, ".agents/tasks");
    expect(await ignoredFiles(inTasks)).toEqual(expect.arrayContaining(["ui/report.md", "ui/README.md"]));
    const fromTasks = await resolveNames(["report.md"], { cwd: inTasks, files: async () => [] });
    expect(fromTasks["report.md"]).toMatchObject({ kind: "file", path: join(inTasks, "ui/report.md") });
  });

  it("looks through a folder that is no repository, but never the home folder", async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), "acp-plain-")));
    try {
      mkdirSync(join(plain, "tasks/ui"), { recursive: true });
      writeFileSync(join(plain, "tasks/ui/report.md"), "done\n");
      expect(await ignoredFiles(plain)).toEqual(["tasks/ui/report.md"]);
      expect(await ignoredFiles(homedir())).toEqual([]);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("reads files only inside the directory", () => {
    expect(inside(root, "README.md")).toBe(join(root, "README.md"));
    expect(inside(root, "/etc/hosts")).toBeNull();
    expect(peekFile(root, "/etc/hosts")).toBeNull();
  });

  it("peeks at the lines around a line", () => {
    const peek = peekFile(root, "web/src/view.css", 20, 2);
    expect(peek).toMatchObject({ rel: "web/src/view.css", start: 18, line: 20, total: 30 });
    expect(peek?.lines).toEqual(["line 18", "line 19", "line 20", "line 21", "line 22"]);
  });

  it("reads the project's beads", () => {
    expect(readBeads(join(root, "web/src")).get("bd-abhn")?.priority).toBe(1);
  });
});

describe("a turn's changes", () => {
  it("counts what changed since the snapshot, also shell edits and new files, and leaves the index alone", async () => {
    git("add", "README.md");
    const indexBefore = readFileSync(join(root, ".git/index"));
    const tree = await snapshotTree(root);
    expect(tree).toMatch(/^[0-9a-f]{40}$/);
    writeFileSync(join(root, "web/src/view.css"), Array.from({ length: 30 }, (_, index) => (index === 4 ? "changed" : `line ${index + 1}`)).join("\n"));
    writeFileSync(join(root, "new.txt"), "a\nb\n");
    const changes = await changesSince(root, tree!);
    expect(changes?.files).toEqual([
      { path: join(root, "new.txt"), rel: "new.txt", added: 2, removed: 0, binary: false },
      { path: join(root, "web/src/view.css"), rel: "web/src/view.css", added: 1, removed: 1, binary: false },
    ]);
    const diff = await treeDiff(root, tree!, changes!.tree, "web/src/view.css");
    expect(diff).toContain("-line 5\n+changed");
    expect(readFileSync(join(root, ".git/index")).equals(indexBefore)).toBe(true);
    expect(git("status", "--porcelain")).toContain("?? new.txt");
  });

  it("leaves out what running it left behind, where the repository does not ignore it, and keeps what git tracks", async () => {
    mkdirSync(join(root, "node_modules/kept"), { recursive: true });
    writeFileSync(join(root, "node_modules/kept/patch.js"), "1\n");
    git("add", "-f", "node_modules/kept/patch.js");
    const tree = await snapshotTree(root);
    mkdirSync(join(root, "pkg/__pycache__"), { recursive: true });
    writeFileSync(join(root, "pkg/__pycache__/cart.cpython-313.pyc"), "x");
    writeFileSync(join(root, "pkg/.DS_Store"), "x");
    writeFileSync(join(root, "pkg/cart.py"), "a = 1\n");
    writeFileSync(join(root, "node_modules/kept/patch.js"), "2\n");
    const changes = await changesSince(root, tree!);
    expect(changes?.files.map((file) => file.rel)).toEqual(["node_modules/kept/patch.js", "pkg/cart.py"]);
  });

  it("sees a same-size rewrite in the second the index was written", async () => {
    // Fixed times and no ctime check make git's own stat data match, as a quick rewrite does.
    git("config", "core.trustctime", "false");
    const second = 1_700_000_000;
    const file = join(root, "README.md");
    writeFileSync(file, "# Hi 1\n");
    utimesSync(file, second, second);
    git("add", "README.md");
    utimesSync(join(root, ".git/index"), second, second);
    const tree = await snapshotTree(root);
    writeFileSync(file, "# Hi 2\n");
    utimesSync(file, second, second);
    // Git itself sees it against the real index (diff, unlike status, leaves the index as it is).
    expect(git("diff", "--name-only")).toBe("README.md\n");
    const changes = await changesSince(root, tree!);
    expect(changes?.files.map((change) => change.rel)).toEqual(["README.md"]);
  });

  it("has no snapshot outside a repository", async () => {
    const plain = mkdtempSync(join(tmpdir(), "acp-plain-"));
    try {
      expect(await snapshotTree(plain)).toBeNull();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("commits", () => {
  it("tells what a commit changed, before and after", async () => {
    writeFileSync(join(root, "README.md"), "# Hello\nworld\n");
    git("commit", "-q", "-am", "Second");
    const info = await commitInfo(root, git("rev-parse", "--short", "HEAD").trim());
    expect(info).toMatchObject({ subject: "Second", author: "T", files: [{ rel: "README.md", added: 1, removed: 0 }] });
    const changes = await commitChanges(root, info!.sha);
    expect(changes).toEqual([{ path: join(root, "README.md"), added: 1, removed: 0, edits: [{ oldText: "# Hello\n", newText: "# Hello\nworld\n" }] }]);
  });
});

describe("git command summaries", () => {
  it("says what a commit and a push would do", async () => {
    const { gitCommandSummary } = await import("./acp-peek.js");
    writeFileSync(join(root, "README.md"), "# Hello\nmore\n");
    writeFileSync(join(root, "new.txt"), "x\n");
    git("add", "README.md", "new.txt");
    expect(await gitCommandSummary(root, 'git commit -m "x"')).toBe("Commits 2 files on main. Nothing is pushed.");
    expect(await gitCommandSummary(root, "git push")).toBe("Pushes main, which has no upstream yet.");
    expect(await gitCommandSummary(root, "git log")).toBeNull();
    expect(await gitCommandSummary(root, "ls")).toBeNull();
  });
});

describe("the coordination's files", () => {
  it("reads briefs and reports in the programs folder, and nothing else outside the pane's directory", async () => {
    const { readText } = await import("./acp-peek.js");
    const home = realpathSync(mkdtempSync(join(tmpdir(), "acp-home-")));
    const previous = process.env.HOME;
    const shared = process.env.AGENTS_SHARED_HOME;
    process.env.HOME = home;
    process.env.AGENTS_SHARED_HOME = join(home, ".local/share");
    try {
      mkdirSync(join(home, ".local/share/agents-next/projects/app/tasks/ui"), { recursive: true });
      writeFileSync(join(home, ".local/share/agents-next/projects/app/tasks/ui/brief.md"), "# Task: ui\n\n## Brief\n\nFix it.\n");
      writeFileSync(join(home, "secret.txt"), "no");
      expect(readText(root, join(home, ".local/share/agents-next/projects/app/tasks/ui/brief.md"))).toContain("Fix it.");
      expect(readText(root, join(home, "secret.txt"))).toBeNull();
      expect(readText(root, "README.md")).toBe("# Hello\n");
    } finally {
      process.env.HOME = previous;
      process.env.AGENTS_SHARED_HOME = shared;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("a picture a page shows", () => {
  it("is the file itself wherever its absolute path leads, and by a relative one only in the pane's directory", async () => {
    const { pictureFile } = await import("./acp-peek.js");
    const beside = mkdtempSync(join(tmpdir(), "shots-"));
    try {
      writeFileSync(join(beside, "shot.png"), "png");
      expect(pictureFile(root, join(beside, "shot.png"))).toBe(realpathSync(join(beside, "shot.png")));
      // A link is judged by what it leads to: whoever serves it looks at the real file's kind.
      writeFileSync(join(beside, "key.txt"), "secret");
      symlinkSync(join(beside, "key.txt"), join(beside, "linked.png"));
      expect(pictureFile(root, join(beside, "linked.png"))).toBe(realpathSync(join(beside, "key.txt")));
      expect(pictureFile(root, `../${basename(beside)}/shot.png`)).toBeNull();
      expect(pictureFile(root, join(beside, "gone.png"))).toBeNull();
    } finally {
      rmSync(beside, { recursive: true, force: true });
    }
  });
});

describe("attachments", () => {
  it("saves a pasted file under the agents home with a safe name", async () => {
    const { saveAttachment } = await import("./acp-peek.js");
    const path = saveAttachment("../../screen shot?.png", Buffer.from("png"));
    try {
      expect(path.startsWith(`${realpathSync(process.env.AGENTS_HOME!)}/attachments/`)).toBe(true);
      expect(path.endsWith("/screen_shot_.png")).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("png");
      // The host shows it again (its picture under the sent message); nothing beside the folder.
      const { insideAttachments } = await import("./acp-peek.js");
      expect(insideAttachments(path)).toBe(realpathSync(path));
      expect(insideAttachments(join(root, "shot.png"))).toBeNull();
      expect(insideAttachments("screen_shot_.png")).toBeNull();
    } finally {
      rmSync(join(path, ".."), { recursive: true, force: true });
    }
  });
});
