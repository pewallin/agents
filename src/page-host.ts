// A small host for a project's pages (the coordinator's, its threads'): the ACP view's chips
// resolve file names, peek into files, show images and link titles through a pane's host, and a
// page drawn from a record has none. `agents watch --program --serve` starts this beside the
// record stream, on loopback with a token of its own, for the project's folder: the pages then
// keep the view's file links, peeks and the rest (Peter, 2026-12-03). Only what the chips ask
// is served; nothing here starts an agent or changes a file.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { handlePeek, sendJson, tokensMatch } from "./acp-host.js";

/** The pages ask from their own scheme: the answers say they may read them. */
const PAGE_ORIGIN = "agents-page://local";

export interface PageHost { url: string; token: string; cwd: string; close: () => void }

export function startPageHost(cwd: string, log: (message: string) => void = () => {}): Promise<PageHost> {
  const token = randomBytes(24).toString("hex");
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("Access-Control-Allow-Origin", PAGE_ORIGIN);
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    // An <img> carries the token in its query; a fetch in its header.
    const given = request.headers.authorization?.replace(/^Bearer\s+/i, "") ?? url.searchParams.get("token");
    if (!tokensMatch(token, given)) { response.writeHead(401).end(); return; }
    const fail = (status: number) => (error: unknown) => sendJson(response, status, { message: error instanceof Error ? error.message : String(error) });
    try {
      const handled = handlePeek(request, response, url, {
        cwd, token, paneId: "", origin: `http://127.0.0.1:${address()}`, log, events: new Set(),
        // Pages beside a pane are not the record pages' to open.
        appControl: undefined as never, reviews: { put: () => "", get: () => undefined } as never,
      }, fail);
      if (!handled) sendJson(response, 404, { message: "not served here" });
    } catch (error) {
      fail(500)(error);
    }
  });
  const address = () => { const value = server.address(); return typeof value === "object" && value ? value.port : 0; };
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${address()}`, token, cwd, close: () => server.close() }));
  });
}
