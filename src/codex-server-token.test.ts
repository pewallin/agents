import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { codexRPC } from "./app-control/steer.js";
import { codexCurrentThread } from "./codex-current-thread.js";
import { ensureCodexServerToken } from "./codex-server-token.js";

let directory: string;
let previous: string | undefined;
let close: () => void;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "codex-token-"));
  previous = process.env.AGENTS_TMP_DIR;
  process.env.AGENTS_TMP_DIR = directory;
});
afterEach(() => {
  close?.();
  if (previous === undefined) delete process.env.AGENTS_TMP_DIR;
  else process.env.AGENTS_TMP_DIR = previous;
  rmSync(directory, { recursive: true, force: true });
});

/** An app-server that lets in only who sends the token, as `codex app-server --ws-auth` does. */
async function guardedServer(token: string): Promise<string> {
  const http = createServer();
  const wss = new WebSocketServer({ server: http, verifyClient: ({ req }: { req: { headers: { authorization?: string } } }) => req.headers.authorization === `Bearer ${token}` });
  wss.on("connection", (ws) => ws.on("message", (raw) => {
    const message = JSON.parse(String(raw)) as { id?: number };
    if (message.id !== undefined) ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { data: [] } }));
  }));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  close = () => { wss.close(); http.close(); };
  return `ws://127.0.0.1:${(http.address() as AddressInfo).port}`;
}

describe("the token of the panes' Codex app-servers", () => {
  it("is made once and kept", () => {
    const token = ensureCodexServerToken(directory);
    expect(ensureCodexServerToken(directory)).toBe(token);
  });

  it("is sent by every client of ours, and without it the server lets none in", async () => {
    const url = await guardedServer(ensureCodexServerToken(directory));
    await expect(codexCurrentThread(url)).resolves.toBeUndefined();
    const rpc = await codexRPC(url);
    rpc.close();
    process.env.AGENTS_TMP_DIR = join(directory, "elsewhere");
    await expect(codexCurrentThread(url)).rejects.toThrow();
    await expect(codexRPC(url)).rejects.toThrow();
  });
});
