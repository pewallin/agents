import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getHistoryFolders, latestFolders } from "./history-folders.js";

describe("latestFolders", () => {
  const all = () => true;

  it("lists each folder once, newest first, with its latest conversation's agent", () => {
    expect(latestFolders([
      { folder: "/code/beryl", agent: "codex", updatedAt: 10 },
      { folder: "/code/product-hub", agent: "kiro", updatedAt: 20 },
      { folder: "/code/beryl/", agent: "claude", updatedAt: 30 },
    ], 5, all)).toEqual([
      { folder: "/code/beryl", agent: "claude", updatedAt: 30 },
      { folder: "/code/product-hub", agent: "kiro", updatedAt: 20 },
    ]);
  });

  it("leaves out folders that are gone or scratch folders, and stops at the limit", () => {
    const found = [
      { folder: "/nowhere/at/all", agent: "claude", updatedAt: 40 },
      { folder: "/private/tmp", agent: "claude", updatedAt: 35 },
      { folder: "/", agent: "claude", updatedAt: 30 },
      { folder: "/usr", agent: "claude", updatedAt: 20 },
      { folder: "/bin", agent: "claude", updatedAt: 10 },
    ];
    expect(latestFolders(found, 1).map((entry) => entry.folder)).toEqual(["/usr"]);
  });
});

describe("getHistoryFolders", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "history-folders-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("AGENTS_KIRO_SESSIONS_DIR", join(home, ".kiro", "sessions"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function write(path: string, lines: unknown[], at: number): void {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    utimesSync(path, at, at);
  }

  it("reads Claude's, Pi's and Kiro's conversations, not sessions only opened", () => {
    // Folders that exist outside the temporary directory, which is never listed.
    write(join(home, ".claude/projects/-usr-bin/a.jsonl"), [
      { type: "user", cwd: "/usr/bin", message: { role: "user", content: "Fix it" } },
      { type: "assistant", message: { role: "assistant" } },
    ], 300);
    write(join(home, ".claude/projects/-usr-lib/b.jsonl"), [{ type: "system", cwd: "/usr/lib" }], 400);
    write(join(home, ".pi/agent/sessions/--usr--/c.jsonl"), [{ type: "session", cwd: "/usr" }, { type: "message" }], 200);
    write(join(home, ".kiro/sessions/hash/s1/messages.jsonl"), [{ type: "user" }], 100);
    write(join(home, ".kiro/sessions/hash/s1/session.json"), [{ workspacePaths: ["/bin"] }], 100);

    const folders = getHistoryFolders(5).filter((entry) => entry.agent !== "codex");
    expect(folders).toEqual([
      { folder: "/usr/bin", agent: "claude", updatedAt: 300 },
      { folder: "/usr", agent: "pi", updatedAt: 200 },
      { folder: "/bin", agent: "kiro", updatedAt: 100 },
    ]);
  });
});
