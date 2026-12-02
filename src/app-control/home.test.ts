// The agents' home on a private tmux server (never the user's): TMUX unset, its own socket.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEndedWindows, ensureHome, homeSessionName, restSubagent, runningSubagent, startSubagent } from "./home.js";
import { readRuns, recordDir } from "./record.js";

let root: string;
let program: string;
let socket: string;
const saved = { socket: process.env.AGENTS_APP_TMUX_SOCKET, tmux: process.env.TMUX };
const tmux = (...args: string[]) => execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" }).trim();

beforeEach(() => {
  root = fs.mkdtempSync(path.join("/tmp", "home-"));
  socket = path.join(root, "s");
  program = path.join(root, "programs", "shop");
  fs.mkdirSync(program, { recursive: true });
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder: root }));
  delete process.env.TMUX;
  process.env.AGENTS_APP_TMUX_SOCKET = socket;
  execFileSync("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "work", "sh"]);
});
afterEach(() => {
  spawnSync("tmux", ["-S", socket, "kill-server"]);
  if (saved.socket === undefined) delete process.env.AGENTS_APP_TMUX_SOCKET; else process.env.AGENTS_APP_TMUX_SOCKET = saved.socket;
  if (saved.tmux !== undefined) process.env.TMUX = saved.tmux;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the agents' home", () => {
  it("is one hidden session per project, made once", () => {
    expect(ensureHome(program)).toBe("Shop · agents");
    expect(ensureHome(program)).toBe("Shop · agents");
    expect(tmux("list-sessions", "-F", "#{session_name}").split("\n").sort()).toEqual(["Shop · agents", "work"]);
    expect(tmux("show-options", "-v", "-t", "Shop · agents", "@agents_hidden")).toBe("1");
    expect(homeSessionName(program)).toBe("Shop · agents");
  });

  it("starts a thread's subagent in a window of its own, finds it, and rests it", () => {
    const started = startSubagent(program, "wi-03", { command: "cat", agent: "test", why: "the user wrote" });
    expect(runningSubagent(program, "wi-03")).toMatchObject({ window: started.window, run: started.run });
    expect(runningSubagent(program, undefined)).toBeUndefined();
    expect(tmux("show-options", "-p", "-v", "-t", started.pane, "@agents_role")).toBe("worker");
    expect(readRuns(recordDir(program, "wi-03"))).toEqual([expect.objectContaining({ id: started.run, agent: "test", start: "fresh", window: started.window })]);
    expect(restSubagent(program, "wi-03")).toBe(true);
    expect(runningSubagent(program, "wi-03")).toBeUndefined();
    expect(readRuns(recordDir(program, "wi-03"))[0].endedAt).toEqual(expect.any(String));
  });

  it("keeps an ended window until nobody has it linked, then closes it", () => {
    const started = startSubagent(program, undefined, { command: "true", agent: "test" });
    for (let tries = 0; tries < 50 && tmux("display-message", "-p", "-t", started.pane, "#{pane_dead}") !== "1"; tries++) execFileSync("sleep", ["0.1"]);
    expect(tmux("display-message", "-p", "-t", started.pane, "#{pane_dead}")).toBe("1");
    expect(runningSubagent(program, undefined)).toBeUndefined();
    tmux("link-window", "-d", "-s", started.window, "-t", "work:");
    expect(closeEndedWindows(program)).toEqual([]);
    tmux("unlink-window", "-t", `work:${tmux("display-message", "-p", "-t", started.pane, "#{window_index}")}`);
    expect(closeEndedWindows(program)).toEqual([started.window]);
    expect(readRuns(recordDir(program)).at(0)?.endedAt).toEqual(expect.any(String));
  });
});
