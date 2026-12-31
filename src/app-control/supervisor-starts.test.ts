import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSelfArgv } from "../paths.js";
import { SUPERVISOR_STARTS, ensureSupervisor } from "./supervisor-control.js";

describe("starting a program's supervisor", () => {
  let program: string;
  beforeEach(() => {
    program = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-starts-"));
    const entry = path.join(program, "entry.cjs");
    fs.writeFileSync(entry, `require("node:fs").appendFileSync(${JSON.stringify(path.join(program, "started"))}, "x\\n");`);
    vi.stubEnv("AGENTS_TEST_SELF_ENTRY", entry);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(program, { recursive: true, force: true });
  });
  const started = () => { try { return fs.readFileSync(path.join(program, "started"), "utf8").split("\n").length - 1; } catch { return 0; } };

  it("starts no more than a few within a minute, whatever asks, and says so in its log", async () => {
    for (let i = 0; i < SUPERVISOR_STARTS + 4; i++) ensureSupervisor(program);
    await vi.waitFor(() => expect(started()).toBe(SUPERVISOR_STARTS), { timeout: 20_000 });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(started()).toBe(SUPERVISOR_STARTS);
    const log = fs.readFileSync(path.join(program, ".run", "supervisor.log"), "utf8");
    expect(log.match(/not started/g)).toHaveLength(4);
  }, 30_000);

  it("starts one again once the minute is over", async () => {
    fs.mkdirSync(path.join(program, ".run"));
    fs.writeFileSync(path.join(program, ".run", "supervisor-starts"), `${Date.now() - 61_000} 1\n`.repeat(50));
    ensureSupervisor(program);
    await vi.waitFor(() => expect(started()).toBe(1), { timeout: 20_000 });
    expect(fs.readFileSync(path.join(program, ".run", "supervisor-starts"), "utf8").trim().split("\n")).toHaveLength(1);
  }, 30_000);
});

it("starts this CLI again, never the script that happens to run", () => {
  vi.stubEnv("AGENTS_TEST_SELF_ENTRY", "");
  const saved = process.argv[1];
  process.argv[1] = "/tmp/somebody-elses-script.mjs";
  try {
    const [node, entry, ...rest] = getSelfArgv();
    expect(node).toBe(process.execPath);
    expect(path.relative(process.cwd(), entry)).toBe(path.join("dist", "cli.js"));
    expect(rest).toEqual([]);
  } finally {
    process.argv[1] = saved;
    vi.unstubAllEnvs();
  }
});
