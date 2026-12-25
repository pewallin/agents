// Claude Code's own notes about a folder on this computer (its auto memory), as a source a project
// can follow. Listing says what is there; nobody's text goes to an agent by it.
//
// Where they are (code.claude.com/docs/en/memory, 2026-12-25): <config>/projects/<key>/memory/*.md, one
// folder for a repository and all its worktrees, the folder itself outside a repository. The key is
// the path with everything but letters and digits as "-" (seen for dots and spaces on a Mac). The
// user's settings can move it (autoMemoryDirectory). A project's own settings can too, once the user
// trusts that folder; those are not followed here: a repository would then say what we read.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit, readJSON } from "../program.js";
import type { Source, SourceItem } from "./sources.js";

/** The repository's main checkout, for a worktree or a folder inside it too; else the folder. */
export function mainCheckout(folder: string): string {
  const common = runGit(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const top = path.basename(common) === ".git" ? path.dirname(common) : common ? runGit(folder, ["rev-parse", "--show-toplevel"]) : "";
  const found = path.resolve(top || folder);
  try { return fs.realpathSync(found); } catch { return found; }
}

export function claudeNotesFolder(folder: string, env: NodeJS.ProcessEnv = process.env): string {
  const config = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const moved = readJSON<{ autoMemoryDirectory?: unknown }>(path.join(config, "settings.json"), {}).autoMemoryDirectory;
  if (typeof moved === "string" && /^(~\/|\/|[A-Za-z]:[\\/])/.test(moved)) return moved.startsWith("~/") ? path.join(os.homedir(), moved.slice(2)) : moved;
  const key = (env.CLAUDE_CONFIG_DIR && env.CLAUDE_CODE_PROJECT_DIR_NAME) || mainCheckout(folder).replace(/[^A-Za-z0-9]/g, "-");
  return path.join(config, "projects", key, "memory");
}

/** What a note's head says of it: Claude writes name, description and a type, not always all. */
export function noteHead(text: string): { title?: string; summary?: string; type?: string } {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const value = (key: string) => {
    const found = new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, "m").exec(head)?.[1];
    return found?.replace(/^(["'])(.*)\1$/, "$2") || undefined;
  };
  return { title: value("name"), summary: value("description"), type: value("type") };
}

/** Claude's notes for the folder; undefined when it has none. A folder that cannot be read throws. */
export function claudeNotes(folder: string, env: NodeJS.ProcessEnv = process.env): Source | undefined {
  const dir = claudeNotesFolder(folder, env);
  let names: fs.Dirent[];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
  // isFile is false for a link: one could lead anywhere on the computer.
  const items = names.filter((entry) => entry.isFile() && entry.name.endsWith(".md") && !entry.name.startsWith(".")).map((entry): SourceItem => {
    const file = path.join(dir, entry.name);
    const text = fs.readFileSync(file);
    const head = noteHead(text.toString("utf8"));
    return {
      id: entry.name, kind: entry.name === "MEMORY.md" ? "index" : "note", title: head.title ?? entry.name.slice(0, -3), ...(head.summary ? { summary: head.summary } : {}), ...(head.type ? { type: head.type } : {}),
      updatedAt: fs.statSync(file).mtime.toISOString(), bytes: text.length, sha256: crypto.createHash("sha256").update(text).digest("hex"),
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
  return items.length ? { kind: "claude-notes", ref: dir, title: "Claude's notes on this computer", mode: "follow", items, read: (id) => fs.readFileSync(path.join(dir, id), "utf8") } : undefined;
}
