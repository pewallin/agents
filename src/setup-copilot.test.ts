import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A fake HOME with Copilot and OpenCode folders: nothing here touches the user's own.
let home: string;
let realHome: string | undefined;
const copilotSource = resolve(__dirname, "..", "extensions", "copilot", "extension.mjs");
const opencodeSource = resolve(__dirname, "..", "extensions", "opencode");

beforeEach(() => {
  realHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "agents-extension-setup-"));
  process.env.HOME = home;
  mkdirSync(join(home, ".copilot", "extensions", "agents-reporting"), { recursive: true });
  mkdirSync(join(home, ".config", "opencode", "node_modules"), { recursive: true });
});

afterEach(() => {
  process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});

async function setupModule() {
  vi.resetModules();
  return await import("./setup.js");
}

const copilotTarget = () => join(home, ".copilot", "extensions", "agents-reporting", "extension.mjs");
const opencodeTarget = () => join(home, ".config", "opencode", "node_modules", "opencode-agents-reporting");

// An older extension of ours in another checkout, like a clone the first setup ran from.
function oldCheckout(): string {
  const dir = join(home, "old-checkout");
  mkdirSync(join(dir, "copilot"), { recursive: true });
  mkdirSync(join(dir, "opencode"), { recursive: true });
  writeFileSync(join(dir, "copilot", "extension.mjs"), "// agents report, with hooks\n");
  writeFileSync(join(dir, "opencode", "index.mjs"), "// agents report, old\n");
  writeFileSync(join(dir, "opencode", "package.json"), "{}\n");
  return dir;
}

it("moves a Copilot extension linked to another checkout to this CLI's extension", async () => {
  symlinkSync(join(oldCheckout(), "copilot", "extension.mjs"), copilotTarget());

  const result = (await setupModule()).setupCopilot();

  expect(result?.action).toBe("installed");
  expect(realpathSync(copilotTarget())).toBe(realpathSync(copilotSource));
});

it("relinks a Copilot extension whose checkout is gone", async () => {
  symlinkSync(join(home, "removed", "extension.mjs"), copilotTarget());

  (await setupModule()).setupCopilot();

  expect(realpathSync(copilotTarget())).toBe(realpathSync(copilotSource));
});

it("replaces an older copy of the Copilot extension", async () => {
  writeFileSync(copilotTarget(), "// agents report, older copy\n");

  (await setupModule()).setupCopilot();

  expect(readFileSync(copilotTarget(), "utf-8")).toBe(readFileSync(copilotSource, "utf-8"));
});

it("leaves a Copilot extension that is not ours as it is", async () => {
  writeFileSync(copilotTarget(), "// someone else's extension\n");

  const result = (await setupModule()).setupCopilot();

  expect(result?.action).toBe("skipped");
  expect(readFileSync(copilotTarget(), "utf-8")).toBe("// someone else's extension\n");
});

it("keeps a current Copilot link as it is", async () => {
  symlinkSync(copilotSource, copilotTarget());

  (await setupModule()).setupCopilot();

  expect(readlinkSync(copilotTarget())).toBe(copilotSource);
});

it("moves an OpenCode plugin linked to another checkout to this CLI's plugin", async () => {
  symlinkSync(join(oldCheckout(), "opencode"), opencodeTarget());

  (await setupModule()).setupOpencode();

  expect(lstatSync(opencodeTarget()).isSymbolicLink()).toBe(true);
  expect(realpathSync(opencodeTarget())).toBe(realpathSync(opencodeSource));
});

it("brings an older copy of the OpenCode plugin up to date and leaves one that is not ours", async () => {
  mkdirSync(opencodeTarget());
  writeFileSync(join(opencodeTarget(), "index.mjs"), "// agents report, old copy\n");
  writeFileSync(join(opencodeTarget(), "package.json"), "{}\n");

  const setup = await setupModule();
  setup.setupOpencode();
  expect(readFileSync(join(opencodeTarget(), "index.mjs"), "utf-8")).toBe(readFileSync(join(opencodeSource, "index.mjs"), "utf-8"));

  writeFileSync(join(opencodeTarget(), "index.mjs"), "// someone else's plugin\n");
  setup.setupOpencode();
  expect(readFileSync(join(opencodeTarget(), "index.mjs"), "utf-8")).toBe("// someone else's plugin\n");
  expect(existsSync(join(opencodeTarget(), "package.json"))).toBe(true);
});
