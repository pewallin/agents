// The word a pane's Codex app-server asks of who connects. It listens on loopback, which every
// account on the computer reaches, and who drives it runs commands as the user. One token for all
// of the user's panes, in a file only they can read: its value never stands in a command line,
// which other accounts can list.
import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getRuntimeTempDir } from "./paths.js";

/** Names the variable the TUI reads the token from (`codex --remote-auth-token-env`). */
export const CODEX_SERVER_TOKEN_ENV = "AGENTS_CODEX_APP_SERVER_TOKEN";

export function codexServerTokenPath(runtimeTempDir: string): string {
  return join(runtimeTempDir, "codex-app-server", "token");
}

function readToken(path: string): string | undefined {
  try { return readFileSync(path, "utf8").trim() || undefined; } catch { return undefined; }
}

/** The token, made the first time a pane's Codex starts. Two that start at once get the same. */
export function ensureCodexServerToken(runtimeTempDir: string): string {
  const path = codexServerTokenPath(runtimeTempDir);
  const existing = readToken(path);
  if (existing) {
    chmodSync(path, 0o600);
    return existing;
  }
  mkdirSync(dirname(path), { recursive: true });
  const own = `${path}.${process.pid}.tmp`;
  writeFileSync(own, randomBytes(32).toString("hex"), { mode: 0o600 });
  try {
    // A link fails where the file is: the first one stands, and is whole from the start.
    linkSync(own, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    rmSync(own, { force: true });
  }
  const token = readToken(path);
  if (!token) throw new Error(`no token for Codex's app-server in ${path}`);
  return token;
}

/** What a client of a pane's app-server sends as it connects. A server started without a token
 *  (a Codex from before it could ask for one) takes the header and looks away. */
export function codexServerHeaders(runtimeTempDir: string = getRuntimeTempDir()): Record<string, string> {
  const token = readToken(codexServerTokenPath(runtimeTempDir));
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** A WebSocket client of the runtime's own with headers, which Node and Bun take beside the URL. */
export function openCodexServerSocket(url: string, runtimeTempDir?: string): WebSocket {
  const Client = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  return new Client(url, { headers: codexServerHeaders(runtimeTempDir) });
}
