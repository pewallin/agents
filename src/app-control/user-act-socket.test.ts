// The user act over a forwarded socket (threads rework): on a remote host the app forwards a socket
// over the command's ssh that answers only whether an act is one it gave.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyOverSocket } from "./send.js";

let dir: string;
let server: net.Server | undefined;
afterEach(() => { server?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

describe("the user act over a forwarded socket", () => {
  it("is verified only for the act the app gave, once, and refused without an answer", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "act-"));
    const socketPath = path.join(dir, "s");
    const given = new Set(["good"]);
    server = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        const { act } = JSON.parse(chunk.toString("utf8"));
        socket.end(`${JSON.stringify({ verified: given.delete(act) })}\n`);
      });
    });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
    expect(await verifyOverSocket(socketPath, "good")).toEqual({ verified: true });
    expect(await verifyOverSocket(socketPath, "good")).toEqual({ verified: false });
    expect(await verifyOverSocket(socketPath, "forged")).toEqual({ verified: false });
    expect(await verifyOverSocket(path.join(dir, "none"), "good")).toBeUndefined();
  });
});
