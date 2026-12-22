import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pendingTurnNotify } from "./conversation.js";
import { settleTerminalNotify } from "./notify.js";
import type { PaneRecord } from "./types.js";

describe("a coordinator's turn marked to notify", () => {
  let program: string;
  const record = { paneID: "%999999", sessionName: "", uuid: "lead-uuid", role: "coordinator" } as PaneRecord;
  const tmux = (script: string) => fs.writeFileSync(path.join(program, "bin", "tmux"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

  beforeEach(() => {
    program = fs.mkdtempSync(path.join(os.tmpdir(), "notify-"));
    fs.mkdirSync(path.join(program, "bin"));
    fs.mkdirSync(path.join(program, ".run"));
    fs.writeFileSync(path.join(program, ".run", "notify.json"), JSON.stringify({ at: new Date(Date.now() - 10_000).toISOString(), text: "The till is done", why: "done" }));
    vi.stubEnv("PATH", `${path.join(program, "bin")}:${process.env.PATH}`);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(program, { recursive: true, force: true });
  });

  it("goes on its pane once, and is kept when that pane closed a moment ago", () => {
    tmux("exit 1");
    expect(settleTerminalNotify(program, record, true)).toBe(false);
    expect(pendingTurnNotify(program)).toBeTruthy();
    tmux("exit 0");
    expect(settleTerminalNotify(program, record, true)).toBe(true);
    expect(pendingTurnNotify(program)).toBeFalsy();
  });
});
