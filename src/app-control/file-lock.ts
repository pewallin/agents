// The one lock of the CLI's files: a file made only when it is not there, which says who holds it.
// Commands are killed in the middle (an agent's tool call that ran out of time, a supervisor that is
// replaced), so a lock whose process is gone is free at once; age decides only where that cannot
// be told.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Freeing a lock takes no time: one still at it after this died there. */
const FREEING_STALE_MS = 2_000;

function holderGone(holder: string): boolean {
  const pid = Number(holder.split(" ")[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Takes the lock `file` if it is free, or left by a process that is gone or older than `staleMs`,
 *  and answers what gives it back (only as long as it is still ours). Undefined: another holds it. */
export function takeLock(file: string, staleMs: number): (() => void) | undefined {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mine = `${process.pid} ${crypto.randomBytes(6).toString("hex")}`;
  const read = () => { try { return fs.readFileSync(file, "utf8"); } catch { return undefined; } };
  const take = () => {
    try {
      fs.writeFileSync(file, mine, { flag: "wx", mode: 0o600 });
    } catch (error) {
      // Windows says EPERM for one that is being removed this moment.
      if (["EEXIST", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw error;
    }
    return () => { if (read() === mine) fs.rmSync(file, { force: true }); };
  };
  const taken = take();
  if (taken) return taken;
  let age: number;
  try { age = Date.now() - fs.statSync(file).mtimeMs; } catch { return take(); }
  const holder = read();
  if (age <= staleMs && !(holder && holderGone(holder))) return undefined;
  // One at a time frees it, and only while it is still the one that was left: of two that found it
  // so, the second would else remove the lock the first has just taken.
  const freeing = `${file}.freeing`;
  try {
    fs.writeFileSync(freeing, mine, { flag: "wx", mode: 0o600 });
  } catch {
    try { if (Date.now() - fs.statSync(freeing).mtimeMs > FREEING_STALE_MS) fs.rmSync(freeing, { force: true }); } catch { /* done meanwhile */ }
    return undefined;
  }
  try {
    if (read() !== holder) return undefined;
    fs.rmSync(file, { recursive: true, force: true });
  } finally {
    fs.rmSync(freeing, { force: true });
  }
  return take();
}

/** Runs `work` holding the lock `file`, waiting for whoever holds it. */
export function withLock<T>(file: string, work: () => T, { waitMs = 5_000, staleMs = 10_000 } = {}): T {
  const deadline = Date.now() + waitMs;
  let release = takeLock(file, staleMs);
  while (!release) {
    if (Date.now() > deadline) throw new Error(`${file} is held`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    release = takeLock(file, staleMs);
  }
  try {
    return work();
  } finally {
    release();
  }
}

/** Runs `work` after what came before it to the same `folder`, in the order they came, each a
 *  process of its own. One that is gone holds nobody up, and none waits longer than `waitMs`. */
export async function inOrder<T>(folder: string, work: () => Promise<T>, waitMs = 30_000): Promise<T> {
  fs.mkdirSync(folder, { recursive: true });
  const came = Date.now();
  const mine = `${came}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(path.join(folder, mine), "", { mode: 0o600 });
  const isAhead = (name: string) => {
    const [at, pid] = name.split("-");
    if (name >= mine) return false;
    if (!holderGone(pid) && came - Number(at) < 2 * waitMs) return true;
    fs.rmSync(path.join(folder, name), { force: true });
    return false;
  };
  try {
    while (Date.now() - came < waitMs && fs.readdirSync(folder).some(isAhead)) await new Promise((resolve) => setTimeout(resolve, 50));
    return await work();
  } finally {
    fs.rmSync(path.join(folder, mine), { force: true });
  }
}
