// @ts-nocheck
// What an agent sees of a web pane's page: agents app web read|snapshot|console|eval|picked.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answeredJSON, invokeControl } from "./app-commands.js";
import { parseCommand } from "./command.js";
import { appRunArguments } from "./mcp.js";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
  vi.restoreAllMocks();
});

function exits() {
  vi.spyOn(process, "exit").mockImplementation(((code) => { throw new Error(`exit ${code}`); }) as never);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
}

describe("agents app web", () => {
  it("reads, pictures, and watches a page by its pane", () => {
    expect(parseCommand(["web", "read", "--pane", "%4", "--html"])).toEqual({ kind: "invoke", controlID: "web.read", params: { pane: "%4", html: "true" } });
    expect(parseCommand(["web", "read", "--pane", "%4", "--max", "500"])).toEqual({ kind: "invoke", controlID: "web.read", params: { pane: "%4", max: "500" } });
    expect(parseCommand(["web", "console", "--pane", "%4", "--limit", "20"])).toEqual({ kind: "invoke", controlID: "web.console", params: { pane: "%4", limit: "20" } });
    const snapshot = parseCommand(["web", "snapshot", "--pane", "%4", "--path", "page.png"]);
    expect(snapshot.params.path).toBe(path.resolve("page.png"));
    expect(parseCommand(["web", "snapshot", "--pane", "%4"]).params.path).toMatch(/^\/.*agents-next-page-\d+\.png$/);
  });

  it("runs a script given as words, --script or a file", () => {
    expect(parseCommand(["web", "eval", "return document.title", "--pane", "%4"])).toEqual({ kind: "invoke", controlID: "web.eval", params: { pane: "%4", script: "return document.title" } });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-eval-"));
    const file = path.join(dir, "count.js");
    fs.writeFileSync(file, "return document.links.length;\n");
    expect(parseCommand(["web", "eval", "--file", file, "--pane", "%4"]).params).toEqual({ pane: "%4", script: "return document.links.length;\n" });
    // It may ask the user first, so it takes how long to wait for their answer.
    expect(parseCommand(["web", "eval", "return 1", "--pane", "%4", "--wait", "0"]).params).toEqual({ pane: "%4", wait: "0", script: "return 1" });
  });

  it("reads the element the user picked", () => {
    expect(parseCommand(["web", "picked", "--pane", "%4"])).toEqual({ kind: "invoke", controlID: "web.picked", params: { pane: "%4" } });
    expect(appRunArguments({ command: "web.picked", subject: "%4", args: {} }).argv).toEqual(["app", "web", "picked", "--pane", "%4"]);
  });

  it("refuses what it does not take", () => {
    exits();
    expect(() => parseCommand(["web", "read", "--pane", "%4", "--lines", "3"])).toThrow("exit 64");
    expect(() => parseCommand(["web", "read", "body", "--pane", "%4"])).toThrow("exit 64");
    expect(() => parseCommand(["web", "eval", "--pane", "%4"])).toThrow("exit 64");
  });

  it("takes a page command's JSON answer as its result", () => {
    expect(answeredJSON({ message: "Accepted.", output: "{\"url\":\"http://localhost:3002/\",\"text\":\"Hi\"}" })).toEqual({ url: "http://localhost:3002/", text: "Hi" });
    expect(answeredJSON({ message: "Accepted.", output: "not json" })).toEqual({ message: "Accepted.", output: "not json" });
  });

  it("needs the web pane named", async () => {
    process.env.AGENTS_APP_TOKEN = "t";
    exits();
    await expect(invokeControl("/tmp/none.sock", "web.read", {})).rejects.toThrow("exit 64");
    await expect(invokeControl("/tmp/none.sock", "web.picked", {})).rejects.toThrow("exit 64");
  });

  it("answers the page itself, not the app's envelope", async () => {
    const dir = fs.mkdtempSync(path.join("/tmp", "wp-"));
    const socket = path.join(dir, "s.sock");
    process.env.AGENTS_APP_TOKEN = "t";
    delete process.env.TMUX_PANE;
    const asked = [];
    const server = net.createServer(connection => {
      connection.setEncoding("utf8");
      connection.on("data", chunk => {
        const request = JSON.parse(String(chunk).trim());
        asked.push(request);
        const output = JSON.stringify({ pane: "local:%4", url: "http://localhost:3002/dev-login", title: "Dev login", text: "Sign in", loading: false });
        connection.end(`${JSON.stringify({ id: request.id, ok: true, result: { message: "Accepted.", output } })}\n`);
      });
    });
    await new Promise(resolve => server.listen(socket, resolve));
    try {
      const response = await invokeControl(socket, "web.read", { pane: "%4" });
      expect(asked[0].method).toBe("control.invoke");
      expect(asked[0].params).toMatchObject({ id: "web.read", pane: "local:%4" });
      expect(response.ok).toBe(true);
      expect(response.result).toMatchObject({ pane: "local:%4", url: "http://localhost:3002/dev-login", title: "Dev login", text: "Sign in" });
      expect(response.result.output).toBeUndefined();
    } finally {
      server.close();
    }
  });

  it("runs from MCP's app_run as on the command line", () => {
    expect(appRunArguments({ command: "web.read", subject: "%4", args: { html: true } }).argv).toEqual(["app", "web", "read", "--html", "--pane", "%4"]);
    expect(appRunArguments({ command: "web.eval", subject: "%4", args: { script: "return 1" } }).argv).toEqual(["app", "web", "eval", "return 1", "--pane", "%4"]);
  });
});
