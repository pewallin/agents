// Where a client connects for the app's control socket. On Windows Node reaches only named pipes,
// so the app writes its pipe's name (\\.\pipe\agents-next-control-...) into the socket file and
// listens there; elsewhere the file is the socket itself.

import fs from "node:fs";

export const PIPE_PREFIX = "\\\\.\\pipe\\";

export function controlEndpoint(socketPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32" || socketPath.startsWith(PIPE_PREFIX)) return socketPath;
  try {
    const named = fs.readFileSync(socketPath, "utf8").trim();
    if (named.startsWith(PIPE_PREFIX)) return named;
  } catch {
    // No file: the app does not run, which connecting says.
  }
  return socketPath;
}

// A pipe that is not there while its socket file is: the app is restarting (or ended without
// taking the file away), as a socket that refuses connections is on the Mac.
export function pipeIsAway(error: { code?: string } | undefined, socketPath: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && (error?.code === "ENOENT" || error?.code === "EBUSY") && fs.existsSync(socketPath);
}
