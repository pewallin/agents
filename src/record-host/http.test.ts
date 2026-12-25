import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { serveBundle } from "./http.js";

// On the iPhone a project's pages come from here: without this every thumbnail was a blank icon, and
// the page was set in the system's face whatever Settings › Fonts said.
it("lets the app's own thumbnails and fonts into a project's page", () => {
  const root = mkdtempSync(join(tmpdir(), "bundle-"));
  writeFileSync(join(root, "index.html"), "<!doctype html>");
  let headers: Record<string, string> = {};
  const response = { writeHead: (_status: number, given: Record<string, string>) => { headers = given; return response; }, end: () => response } as unknown as ServerResponse;
  try {
    serveBundle(root, new URL("http://127.0.0.1/?page=record"), { method: "HEAD", headers: {} } as IncomingMessage, response);
  } finally { rmSync(root, { recursive: true, force: true }); }
  expect(headers["Content-Security-Policy"]).toContain("img-src 'self' data: agents-next-thumbnail:;");
  expect(headers["Content-Security-Policy"]).toContain("font-src 'self' agents-font:;");
});
