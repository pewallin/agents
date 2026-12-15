// surface run: a command typed at a shell's prompt, its new output only, on a private tmux server.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import { commandOutput, isShell, paneProbe, runInPane } from "./surface-run.js";

let directory;
let socket;
let paneID;
const tmux = (...args) => spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
// Typing as the app does (surface.send-text with submit).
const invoke = async (_socket, id, params) => {
  assert.equal(id, "surface.send-text");
  tmux("send-keys", "-t", params.pane.replace(/^local:/, ""), "-l", params.text);
  tmux("send-keys", "-t", params.pane.replace(/^local:/, ""), "Enter");
  return { ok: true, result: {} };
};

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "surface-run-"));
  socket = path.join(directory, "tmux.sock");
  process.env.AGENTS_APP_TMUX_SOCKET = socket;
  tmux("-f", "/dev/null", "new-session", "-d", "-x", "100", "-y", "20", "env -i PATH=/usr/bin:/bin PS1='$ ' /bin/sh");
  paneID = tmux("display-message", "-p", "-t", "0", "#{pane_id}").stdout.trim();
  spawnSync("sleep", ["0.5"]);
});

afterAll(() => {
  tmux("kill-server");
  delete process.env.AGENTS_APP_TMUX_SOCKET;
  fs.rmSync(directory, { recursive: true, force: true });
});

test("a shell is a prompt; other programs are not", () => {
  for (const name of ["zsh", "-zsh", "bash", "/bin/sh", "fish"]) assert.equal(isShell(name), true, name);
  for (const name of ["vim", "node", "sleep", "claude", ""]) assert.equal(isShell(name), false, name);
});

test("the output is what lies between the typed line and the new prompt", () => {
  assert.equal(commandOutput(["$ printf 'a\\nb\\n'", "a", "b", "", "$ "]), "a\nb");
  assert.equal(commandOutput(["$ cd /tmp", "$ "]), "");
});

test("surface run answers only the new output of a command, once the prompt is back", async () => {
  assert.equal(paneProbe(paneID).atPrompt, true);
  await runInPane("unused", { pane: paneID, text: "echo before" }, { invoke });
  const ran = await runInPane("unused", { pane: paneID, text: "printf 'one\\ntwo\\n'; sleep 0.4; echo three" }, { invoke });
  assert.equal(ran.ok, true);
  assert.equal(ran.result.finished, true);
  assert.equal(ran.result.output, "one\ntwo\nthree");
  assert.equal(ran.result.pane, `local:${paneID}`);
}, 20000);

test("a command still running when the time is up answers what it wrote so far", async () => {
  const ran = await runInPane("unused", { pane: paneID, text: "echo started; sleep 3", timeout: 1 }, { invoke });
  assert.equal(ran.result.finished, false);
  assert.match(ran.result.output, /^started/);
  assert.equal(ran.result.program, "sleep");
  // Let it end before the next test.
  spawnSync("sleep", ["2.5"]);
}, 20000);

test("an ask that waits for the user is answered as it is, with nothing typed", async () => {
  const pending = async () => ({ ok: true, result: { pending: "ask-1" } });
  const ran = await runInPane("unused", { pane: paneID, text: "echo x" }, { invoke: pending });
  assert.equal(ran.result.pending, "ask-1");
  assert.equal(ran.command, "surface.run");
});
