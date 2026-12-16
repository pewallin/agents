import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { codexDaemonLetGo, codexDaemonSocket } from "./codex-current-thread.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

/** A stand-in for Codex's shared daemon on a unix socket: answers as it would and notes requests. */
async function fakeDaemon(loaded: string[]): Promise<{ socket: string; requests: Array<{ method: string; params: unknown }> }> {
  // macOS keeps a socket's path short: under /tmp, not the per-user temp folder.
  const directory = mkdtempSync(join("/tmp", "codex-daemon-test-"));
  const socket = join(directory, "s");
  const requests: Array<{ method: string; params: unknown }> = [];
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (ws) => ws.on("message", (raw) => {
    const message = JSON.parse(String(raw)) as { id?: number; method: string; params: unknown };
    if (message.id === undefined) return;
    requests.push({ method: message.method, params: message.params });
    const result = message.method === "thread/loaded/list" ? { data: loaded } : message.method === "thread/unsubscribe" ? { status: "unsubscribed" } : {};
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  }));
  await new Promise<void>((resolve) => http.listen(socket, resolve));
  cleanups.push(() => { wss.close(); http.close(); rmSync(directory, { recursive: true, force: true }); });
  return { socket, requests };
}

describe("codexDaemonLetGo", () => {
  it("resumes a thread the daemon has with no unload delay, and leaves it", async () => {
    const daemon = await fakeDaemon(["thread-1"]);
    expect(await codexDaemonLetGo("thread-1", daemon.socket)).toBe(true);
    expect(daemon.requests.map((request) => request.method)).toEqual(["initialize", "thread/loaded/list", "thread/resume", "thread/unsubscribe"]);
    expect(daemon.requests[2].params).toEqual({ threadId: "thread-1", excludeTurns: true, config: { thread_unload_delay_secs: 0 } });
    expect(daemon.requests[3].params).toEqual({ threadId: "thread-1" });
  });

  it("leaves a thread the daemon does not have alone", async () => {
    const daemon = await fakeDaemon(["thread-2"]);
    expect(await codexDaemonLetGo("thread-1", daemon.socket)).toBe(false);
    expect(daemon.requests.map((request) => request.method)).toEqual(["initialize", "thread/loaded/list"]);
  });
});

describe("codexDaemonSocket", () => {
  it("follows Codex's link from its home to the socket", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, "app-server-control"));
    const link = join(home, "app-server-control", "app-server-control.sock");
    expect(codexDaemonSocket({ CODEX_HOME: home })).toBe(link);
    symlinkSync("/tmp/codex-daemon-501/abc", link);
    expect(codexDaemonSocket({ CODEX_HOME: home })).toBe("/tmp/codex-daemon-501/abc");
  });
});
