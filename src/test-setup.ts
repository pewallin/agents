import { mkdtempSync, rmSync, writeFileSync } from "fs";
import * as realOs from "os";
import { join, resolve } from "path";
import { afterAll, afterEach, beforeEach, vi } from "vitest";

// The user's real home, which vitest.config.ts reads before any test moves it (Bun's userInfo()
// follows the environment): what the tests must never touch.
const userHome = process.env.AGENTS_TEST_USER_HOME || realOs.userInfo().homedir;

// A home of the tests' own. Tests that need another set HOME (process.env.HOME or vi.stubEnv),
// and the code finds the home through os.homedir(). On macOS that reads HOME; on Windows it reads
// USERPROFILE, so a test that set HOME alone wrote into the user's real ~/.codex, ~/.claude and
// ~/.copilot (2026-12-08). Here os.homedir() follows HOME on every platform, and USERPROFILE and
// HOMEDRIVE/HOMEPATH point at the tests' home too, for the processes the tests start.
const home = mkdtempSync(join(realOs.tmpdir(), "agents-test-user-home-"));
process.env.HOME = home;
if (process.platform === "win32") {
  process.env.USERPROFILE = home;
  process.env.HOMEDRIVE = home.slice(0, 2);
  process.env.HOMEPATH = home.slice(2);
}
// git in the tests' repositories still finds the user's name and settings, read only.
writeFileSync(join(home, ".gitconfig"), `[include]\n\tpath = ${join(userHome, ".gitconfig").replace(/\\/g, "/")}\n\tpath = ${join(userHome, ".config", "git", "config").replace(/\\/g, "/")}\n`);

function testHomedir(): string {
  return process.env.HOME || home;
}

vi.mock("os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("os")>();
  return { ...actual, homedir: testHomedir, default: { ...actual, homedir: testHomedir } };
});
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: testHomedir, default: { ...actual, homedir: testHomedir } };
});

/** Stops the run when the home the code would use is the user's own. */
function refuseRealHome(when: string): void {
  const homes = [process.env.HOME, process.platform === "win32" ? process.env.USERPROFILE : undefined]
    .filter((h): h is string => !!h);
  if (homes.some((h) => resolve(h).toLowerCase() === resolve(userHome).toLowerCase())) {
    throw new Error(`The tests' home is the user's own (${userHome}) ${when}: they would change the user's agent settings. Set HOME (and on Windows USERPROFILE) to a scratch folder.`);
  }
}
refuseRealHome("at the start");
beforeEach(() => refuseRealHome("before a test"));
afterEach(() => refuseRealHome("after a test"));

const agentsHome = mkdtempSync(join(realOs.tmpdir(), "agents-test-home-"));
process.env.AGENTS_HOME = agentsHome;
// The shared home too (the agents launcher every agent runs lives there): a test that
// writes it must never touch the user's ~/.agents (one overwrote it 2026-12-02).
process.env.AGENTS_SHARED_HOME = agentsHome;
process.env.AGENTS_NO_AUTO_SETUP = "1";
// These tests run the source itself: no agents CLI is there to start, as on a machine without one.
// Without this the panes they start ran the user's installed CLI, another version than the one
// under test, and one of its view hosts outlived the run (2026-12-24, bd-q4vx). The commands and
// hosts of the CLI under test are what tests/*.test.mjs run.
process.env.AGENTS_APP_AGENTS_BIN = join(agentsHome, "no-agents-cli-in-unit-tests");
delete process.env.AGENTS_CLI_PREFERRED_PATH;
// What the source would start as this CLI again (a program's supervisor, a host) ends at once.
process.env.AGENTS_TEST_SELF_ENTRY = join(agentsHome, "ends-at-once.js");
writeFileSync(process.env.AGENTS_TEST_SELF_ENTRY, "");
// A command waits for an app that restarts; in tests a missing app answers at once.
process.env.AGENTS_APP_SOCKET_WAIT_MS ??= "0";

afterAll(() => {
  rmSync(agentsHome, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});
