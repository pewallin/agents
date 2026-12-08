import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A fake HOME with Pi's folder: nothing here touches the user's own.
let home: string;
let realHome: string | undefined;
const piSource = resolve(__dirname, "..", "extensions", "pi", "extension.ts");

beforeEach(() => {
  realHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "agents-pi-setup-"));
  process.env.HOME = home;
  mkdirSync(join(home, ".pi", "agent", "extensions"), { recursive: true });
});

afterEach(() => {
  process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});

async function setupModule() {
  vi.resetModules();
  return await import("./setup.js");
}

const piTarget = () => join(home, ".pi", "agent", "extensions", "agents-reporting.ts");

it("relinks Pi's extension whose link names the old file, dustbot-reporting.ts, now gone", async () => {
  const checkout = join(home, "checkout", "extensions", "pi");
  mkdirSync(checkout, { recursive: true });
  symlinkSync(join(checkout, "dustbot-reporting.ts"), piTarget());

  const result = (await setupModule()).setupPi();

  expect(result.action).toBe("installed");
  expect(realpathSync(piTarget())).toBe(realpathSync(piSource));
  // Nothing was written through the dangling link into the old checkout.
  expect(() => readFileSync(join(checkout, "dustbot-reporting.ts"))).toThrow();
});

it("moves Pi's extension linked to another checkout to this CLI's", async () => {
  const old = join(home, "old-checkout", "extension.ts");
  mkdirSync(join(home, "old-checkout"));
  writeFileSync(old, "// agents report, older\n");
  symlinkSync(old, piTarget());

  (await setupModule()).setupPi();

  expect(realpathSync(piTarget())).toBe(realpathSync(piSource));
});

it("keeps a current Pi link and leaves an extension that is not ours", async () => {
  symlinkSync(piSource, piTarget());
  const setup = await setupModule();
  setup.setupPi();
  expect(readlinkSync(piTarget())).toBe(piSource);

  rmSync(piTarget());
  writeFileSync(piTarget(), "// someone else's extension\n");
  expect(setup.setupPi().action).toBe("skipped");
  expect(readFileSync(piTarget(), "utf-8")).toBe("// someone else's extension\n");
});
