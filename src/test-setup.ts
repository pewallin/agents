import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll } from "vitest";

const agentsHome = mkdtempSync(join(tmpdir(), "agents-test-home-"));
process.env.AGENTS_HOME = agentsHome;
// The shared home too (the agents-app-control launcher every agent runs lives there): a test that
// writes it must never touch the user's ~/.agents (one overwrote it 2026-12-02).
process.env.AGENTS_SHARED_HOME = agentsHome;
process.env.AGENTS_NO_AUTO_SETUP = "1";
// A command waits for an app that restarts; in tests a missing app answers at once.
process.env.AGENTS_APP_SOCKET_WAIT_MS ??= "0";

afterAll(() => {
  rmSync(agentsHome, { recursive: true, force: true });
});
