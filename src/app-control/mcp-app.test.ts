// The app's commands as MCP tools (app_ls, app_help, app_run): the command lines they run.

import assert from "node:assert/strict";
import { test } from "vitest";
import { MCP_APP_TOOLS, appRunArguments, mcpArguments, mcpTools } from "./mcp.js";

test("the MCP server lists the three app tools", () => {
  const names = mcpTools({}).map(tool => tool.name);
  for (const tool of MCP_APP_TOOLS) assert.ok(names.includes(tool.name), tool.name);
  assert.deepEqual(MCP_APP_TOOLS.map(tool => tool.name), ["app_ls", "app_help", "app_run"]);
});

test("app_ls and app_help run agents app ls and help", () => {
  assert.deepEqual(mcpArguments("app_ls", {}), { argv: ["app", "ls"], app: true });
  assert.deepEqual(mcpArguments("app_help", {}), { argv: ["app", "help", "commands"], text: true });
  assert.deepEqual(mcpArguments("app_help", { command: "pane.split" }).argv, ["app", "help", "pane", "split"]);
  assert.deepEqual(mcpArguments("app_help", { command: "agents app web open" }).argv, ["app", "help", "web", "open"]);
  assert.deepEqual(mcpArguments("app_help", { command: "settings" }).argv, ["app", "help", "settings"]);
});

test("app_run turns a command id and its arguments into agents app <noun> <verb>", () => {
  assert.deepEqual(appRunArguments({ command: "pane.split", args: { direction: "right" } }),
    { argv: ["app", "pane", "split", "--direction", "right"], app: true });
  assert.deepEqual(appRunArguments({ command: "pane split", subject: "%12" }).argv, ["app", "pane", "split", "--pane", "%12"]);
  assert.deepEqual(appRunArguments({ command: "pane.zoom", subject: "local:%3" }).argv, ["app", "pane", "zoom", "--pane", "local:%3"]);
  assert.deepEqual(appRunArguments({ command: "file.open", args: { path: "README.md", acpAgent: false } }).argv,
    ["app", "file", "open", "--path", "README.md", "--acpAgent", "false"]);
  assert.deepEqual(appRunArguments({ command: "pane.close", wait_seconds: 0 }).argv, ["app", "pane", "close", "--wait", "0"]);
});

test("app_run puts the words of commands that take them where the command line wants them", () => {
  assert.deepEqual(appRunArguments({ command: "surface.send-text", args: { text: "ls -la", submit: true }, subject: "%4" }).argv,
    ["app", "surface", "send-text", "ls -la", "--submit", "--pane", "%4"]);
  assert.deepEqual(appRunArguments({ command: "surface.send-text", args: { text: "x", submit: false }, subject: "%4" }).argv,
    ["app", "surface", "send-text", "x", "--pane", "%4"]);
  assert.deepEqual(appRunArguments({ command: "surface.send-key", args: { key: "enter" }, subject: "%4" }).argv,
    ["app", "surface", "send-key", "enter", "--pane", "%4"]);
  assert.deepEqual(appRunArguments({ command: "workspace.rename", args: { name: "Shop work" } }).argv,
    ["app", "workspace", "rename", "Shop work"]);
  assert.deepEqual(appRunArguments({ command: "open", args: { target: "https://example.com", direction: "down" } }).argv,
    ["app", "open", "https://example.com", "--direction", "down"]);
  assert.deepEqual(appRunArguments({ command: "open", args: { path: "notes.md" } }).argv, ["app", "open", "notes.md"]);
  assert.deepEqual(appRunArguments({ command: "pending", args: { id: "ask-1a2b", wait: 5 } }).argv, ["app", "pending", "ask-1a2b", "--wait", "5"]);
  assert.deepEqual(appRunArguments({ command: "setting.appearance.mode", args: { value: "dark" } }).argv,
    ["app", "setting", "appearance.mode", "--value", "dark"]);
  assert.deepEqual(appRunArguments({ command: "review", args: { path: ["a.ts", "b.ts"] } }).argv,
    ["app", "review", "--path", "a.ts", "--path", "b.ts"]);
});

test("app_run refuses what would not be one clean command line", () => {
  assert.match(appRunArguments({ command: "" }).error, /command id/);
  assert.match(appRunArguments({ command: "rm -rf /" }).error, /command id/);
  assert.match(appRunArguments({ command: "pane.split", subject: "@4" }).error, /pane ref/);
  assert.match(appRunArguments({ command: "pane.split", subject: "%4", args: { pane: "%5" } }).error, /once/);
  assert.match(appRunArguments({ command: "surface.send-text", subject: "%4" }).error, /needs args.text/);
  assert.match(appRunArguments({ command: "surface.send-text", args: { text: "--help" }, subject: "%4" }).error, /cannot start with --/);
  assert.match(appRunArguments({ command: "pane.split", args: { "--x": "1" } }).error, /not an argument name/);
  assert.match(appRunArguments({ command: "pane.close", wait_seconds: 9999 }).error, /0-600/);
  assert.match(appRunArguments({ command: "help.commands" }).error, /app_help/);
});
