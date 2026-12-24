import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { serveBundle } from "./http.js";

// On the iPhone a project's pages come from here: without this every thumbnail was a blank icon.
it("lets the app's own thumbnails into a project's page", () => {
  const root = mkdtempSync(join(tmpdir(), "bundle-"));
  writeFileSync(join(root, "index.html"), "<!doctype html>");
  let headers: Record<string, string> = {};
  const response = { writeHead: (_status: number, given: Record<string, string>) => { headers = given; return response; }, end: () => response } as unknown as ServerResponse;
  try {
    serveBundle(root, new URL("http://127.0.0.1/?page=record"), { method: "HEAD", headers: {} } as IncomingMessage, response);
  } finally { rmSync(root, { recursive: true, force: true }); }
  expect(headers["Content-Security-Policy"]).toContain("img-src 'self' data: agents-next-thumbnail:;");
});
