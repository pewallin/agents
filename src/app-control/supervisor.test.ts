import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueMessage, enqueueRider } from "./messages.js";
import { endUnlessNew } from "./supervisor.js";
import { supervises } from "./supervisor-control.js";

describe("the supervisor of a project", () => {
  it("is known by its folder, also when that is reached by a link", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "supervises-"));
    try {
      const [folder, link, other] = ["projects one", "link", "projects one-two"].map((name) => path.join(root, name));
      fs.mkdirSync(folder);
      fs.mkdirSync(other);
      fs.symlinkSync(folder, link);
      const command = (program: string) => `/usr/bin/node /opt/agents/cli.js supervise --program ${program}`;
      expect(supervises(command(folder), folder)).toBe(true);
      expect(supervises(command(link), folder)).toBe(true);
      expect(supervises(command(folder), link)).toBe(true);
      // Another project's, whose folder begins with the same words, and another program altogether.
      expect(supervises(command(other), folder)).toBe(false);
      expect(supervises(`vim ${folder}`, folder)).toBe(false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("a supervisor with nothing left to look after", () => {
  let program: string;
  let pidFile: string;
  const start = vi.fn();
  const nothing = { queued: [] as string[], panes: [] as string[] };

  beforeEach(() => {
    program = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-"));
    pidFile = path.join(program, ".run", "supervisor.pid");
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, `${process.pid}\n`);
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    // No tmux: no pane is there.
    vi.stubEnv("PATH", path.join(program, "bin"));
    start.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(program, { recursive: true, force: true });
  });

  it("ends, and none is started, when nothing came", () => {
    endUnlessNew(program, pidFile, nothing, start);
    expect(fs.existsSync(pidFile)).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it("leaves another to what came during its last look, a line or a note", () => {
    enqueueMessage(program, "lead", "Go on", "Go on");
    // Started only once this one is no longer the program's: the new one would end at once.
    start.mockImplementation(() => expect(fs.existsSync(pidFile)).toBe(false));
    endUnlessNew(program, pidFile, nothing, start);
    expect(start).toHaveBeenCalledExactlyOnceWith(program);
    fs.rmSync(path.join(program, ".queue"), { recursive: true });
    fs.writeFileSync(pidFile, `${process.pid}\n`);
    enqueueRider(program, "lead", "It posted", "It posted", undefined, {}, { due: Date.now() + 1000 });
    endUnlessNew(program, pidFile, nothing, start);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("starts none for a line it saw and could not give, which would start one for ever", () => {
    const id = enqueueMessage(program, "lead", "Go on", "Go on", undefined, { at: 5 });
    endUnlessNew(program, pidFile, { queued: [`lead/5-${id}.txt`], panes: [] }, start);
    expect(start).not.toHaveBeenCalled();
  });

  it("leaves the pid file of the one that took over", () => {
    fs.writeFileSync(pidFile, "1\n");
    enqueueMessage(program, "lead", "Go on", "Go on");
    endUnlessNew(program, pidFile, nothing, start);
    expect(fs.readFileSync(pidFile, "utf8")).toBe("1\n");
    expect(start).not.toHaveBeenCalled();
  });
});
