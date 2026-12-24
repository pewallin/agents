// A picture handed to a page in a browser: which files are pictures, how large they may be, and the
// answer they come in. Who may see the file is the caller's to say first: a view on the same
// computer (acp-peek.ts pictureFile) or a hub's client, let in to one project (ProjectFiles).
import { readFileSync, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { extname } from "node:path";

const TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".bmp": "image/bmp", ".ico": "image/x-icon", ".tif": "image/tiff", ".tiff": "image/tiff", ".heic": "image/heic",
};
const LARGEST = 32 * 1024 * 1024;

export function isPicture(path: string): boolean {
  return extname(path).toLowerCase() in TYPES;
}

/** Answers with the picture; 404 when `file` is none, is no picture or is too large. */
export function sendPicture(response: ServerResponse, file: string | null | undefined): void {
  const stat = file && isPicture(file) ? statSync(file, { throwIfNoEntry: false }) : undefined;
  if (!file || !stat?.isFile() || stat.size > LARGEST) {
    response.writeHead(404, { "Cache-Control": "no-store" }).end();
    return;
  }
  response.writeHead(200, {
    "Content-Type": TYPES[extname(file).toLowerCase()], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    // A drawing (SVG) opened by itself runs nothing and loads nothing.
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "Cross-Origin-Resource-Policy": "same-origin",
  });
  response.end(readFileSync(file));
}
