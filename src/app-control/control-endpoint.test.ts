// The app's control socket on Windows: a named pipe whose name the socket file holds.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { PIPE_PREFIX, controlEndpoint, pipeIsAway } from "./control-endpoint.js";

const pipe = `${PIPE_PREFIX}agents-app-control-0123456789abcdef`;

function socketFile(text: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-endpoint-"));
  const file = path.join(dir, "app-control.sock");
  fs.writeFileSync(file, text);
  return file;
}

test("the pipe prefix is the one Windows names pipes with", () => {
  assert.equal(PIPE_PREFIX, String.raw`\\.\pipe` + "\\");
});

test("on Windows the socket file names the pipe to connect to", () => {
  const file = socketFile(`${pipe}\n`);
  assert.equal(controlEndpoint(file, "win32"), pipe);
});

test("elsewhere the socket file is the socket", () => {
  const file = socketFile(`${pipe}\n`);
  assert.equal(controlEndpoint(file, "darwin"), file);
});

test("a pipe name is connected to as it is, and a missing file is left to the connection", () => {
  assert.equal(controlEndpoint(pipe, "win32"), pipe);
  const missing = path.join(os.tmpdir(), "agents-endpoint-none", "app-control.sock");
  assert.equal(controlEndpoint(missing, "win32"), missing);
});

test("a missing pipe with its socket file still there is an app coming back", () => {
  const file = socketFile(`${pipe}\n`);
  assert.equal(pipeIsAway({ code: "ENOENT" }, file, "win32"), true);
  assert.equal(pipeIsAway({ code: "ENOENT" }, path.join(path.dirname(file), "none.sock"), "win32"), false);
  assert.equal(pipeIsAway({ code: "ENOENT" }, file, "darwin"), false);
});
