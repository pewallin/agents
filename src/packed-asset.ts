import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { gzipSync } from "node:zlib";

/** The bundle's files as they go over a network, made once each: they never change while served. */
const packed = new Map<string, Buffer>();
const PACKS = new Set([".js", ".mjs", ".css", ".json", ".svg"]);

/** A script or style compressed, for a client it goes over a network to: one of a hub (`always`), or
 *  the iPhone, whose own tunnel ends here on this computer. Nothing for any other: compressing for
 *  a page on this computer only costs. */
export function packedAsset(file: string, request: IncomingMessage, always = false): Buffer | undefined {
  const { "accept-encoding": takes, "user-agent": who } = request.headers;
  if (!PACKS.has(path.extname(file)) || !/\bgzip\b/.test(String(takes ?? "")) || !(always || /\b(iPhone|iPad)\b/.test(who ?? ""))) return undefined;
  const made = packed.get(file) ?? gzipSync(fs.readFileSync(file));
  packed.set(file, made);
  return made;
}
/** What the answer with a packed asset says of it. */
export const PACKED_HEADERS = { "Content-Encoding": "gzip", Vary: "Accept-Encoding" };
