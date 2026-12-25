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

// The app on a Home Screen: its name and icon are read without a key, and nothing else of the folder is.
it("serves the web app's own files by name, and the page for every other address", () => {
  const root = mkdtempSync(join(tmpdir(), "bundle-"));
  for (const name of ["index.html", "site.webmanifest", "apple-touch-icon.png", "notes.png"]) writeFileSync(join(root, name), name);
  const got = (address: string) => {
    let type = "";
    let body = "";
    const response = { writeHead: (_status: number, given: Record<string, string>) => { type = given["Content-Type"]; return response; }, end: (sent?: Buffer) => { body = String(sent ?? ""); return response; } } as unknown as ServerResponse;
    serveBundle(root, new URL(address, "http://127.0.0.1"), { method: "GET", headers: {} } as IncomingMessage, response);
    return [type, body];
  };
  try {
    expect(got("/site.webmanifest")).toEqual(["application/manifest+json; charset=utf-8", "site.webmanifest"]);
    expect(got("/apple-touch-icon.png")).toEqual(["image/png", "apple-touch-icon.png"]);
    for (const address of ["/notes.png", "/p/shop/?page=record", "/p/shop/site.webmanifest"]) expect(got(address)[1]).toBe("index.html");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
