import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inOrder, takeLock } from "./file-lock.js";
import { appendEntry, readRecord } from "./record.js";

let dir: string;
let lock: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-")); lock = path.join(dir, "a.lock"); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const goneProcess = () => spawnSync("true").pid;
const old = (ms: number) => { const at = new Date(Date.now() - ms); fs.utimesSync(lock, at, at); };

describe("sends to one thread", () => {
  it("go one after the other in the order they came, past one that is gone", async () => {
    const folder = path.join(dir, "till");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, `${Date.now() - 50}-${goneProcess()}-abc`), "");
    const said: string[] = [];
    const send = (text: string, takes: number) => inOrder(folder, async () => { said.push(`${text} begins`); await new Promise((resolve) => setTimeout(resolve, takes)); said.push(`${text} is in`); });
    const first = send("one", 200);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = send("two", 0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await Promise.all([first, second, send("three", 0)]);
    expect(said).toEqual(["one begins", "one is in", "two begins", "two is in", "three begins", "three is in"]);
    expect(fs.readdirSync(folder)).toEqual([]);
  });

  it("wait for no one longer than they should", async () => {
    fs.writeFileSync(path.join(dir, `${Date.now() - 50}-${process.ppid}-abc`), "");
    const before = Date.now();
    expect(await inOrder(dir, async () => "in", 200)).toBe("in");
    expect(Date.now() - before).toBeLessThan(2_000);
  });
});

describe("a lock on the CLI's files", () => {
  it("is one's at a time, and leaves nothing behind", () => {
    const release = takeLock(lock, 10_000);
    expect(release).toBeTruthy();
    expect(takeLock(lock, 10_000)).toBeUndefined();
    release!();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("is free at once when the command that held it was killed", () => {
    fs.writeFileSync(lock, `${goneProcess()} x`);
    const release = takeLock(lock, 60_000);
    expect(release).toBeTruthy();
    release!();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("is left alone while its process lives, until it is too old", () => {
    const holder = spawn("sleep", ["30"]);
    try {
      fs.writeFileSync(lock, `${holder.pid} x`);
      expect(takeLock(lock, 10_000)).toBeUndefined();
      expect(fs.readFileSync(lock, "utf8")).toBe(`${holder.pid} x`);
      old(20_000);
      expect(takeLock(lock, 10_000)).toBeTruthy();
    } finally {
      holder.kill();
    }
  });

  it("without a word on who holds it goes by its age, also as the folder an older CLI made", () => {
    fs.writeFileSync(lock, "");
    expect(takeLock(lock, 10_000)).toBeUndefined();
    fs.rmSync(lock);
    fs.mkdirSync(lock);
    expect(takeLock(lock, 10_000)).toBeUndefined();
    old(20_000);
    expect(takeLock(lock, 10_000)).toBeTruthy();
  });

  it("given back late does not take away the one who has it now", () => {
    const first = takeLock(lock, 10_000)!;
    old(20_000);
    const second = takeLock(lock, 10_000)!;
    first();
    expect(takeLock(lock, 10_000)).toBeUndefined();
    second();
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("does not make a record wait for a command that was killed while it wrote", () => {
    fs.writeFileSync(path.join(dir, "record.lock"), `${goneProcess()} x`);
    const before = Date.now();
    appendEntry(dir, { kind: "post", text: "Hello" });
    expect(Date.now() - before).toBeLessThan(1_000);
    expect(readRecord(dir)).toHaveLength(1);
  });
});
