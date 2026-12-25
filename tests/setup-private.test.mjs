// `agents setup` and `agents uninstall` from a private app instance leave the agents' settings
// alone; the ordinary instance of a home still writes them. HOME is a temporary directory and
// `claude` a stand-in, so nothing reaches the user's own settings.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { agentsCLIUnderTest } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aacs-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const home = path.join(root, "home");
const calls = path.join(root, "claude-calls");
const claude = path.join(root, "claude");
const cli = agentsCLIUnderTest();
const settings = [".claude.json", ".claude/settings.json", ".codex/config.toml", ".kiro/settings/mcp.json"].map((file) => path.join(home, file));

for (const file of settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, file.endsWith(".toml") ? "model = \"m\"\n" : "{\"mine\": true}\n");
}
fs.writeFileSync(claude, `#!/bin/sh\necho "$@" >> ${calls}\n`, { mode: 0o755 });

const contents = () => settings.map((file) => fs.readFileSync(file, "utf8"));

function agents(args, instance = {}) {
  const env = { PATH: process.env.PATH, HOME: home, AGENTS_CLAUDE_BIN: claude, AGENTS_NO_AUTO_SETUP: "1", ...instance };
  return spawnSync(cli, args, { encoding: "utf8", env });
}

const instances = {
  AGENTS_PRODUCT_DIRNAME: "agents-some-test",
  AGENTS_HOME: path.join(root, "agents-home"),
  AGENTS_SHARED_HOME: path.join(root, "shared"),
};

for (const [name, value] of Object.entries(instances)) {
  test(`with ${name} of its own an instance changes no agent's settings`, () => {
    const before = contents();
    for (const args of [["setup"], ["setup", "--quiet"], ["setup", "--mcp"], ["setup", "--mcp", "--quiet"], ["uninstall"], ["uninstall", "--mcp"]]) {
      const result = agents(args, { [name]: value });
      assert.equal(result.status, 1, `agents ${args.join(" ")}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /private instance/);
    }
    assert.deepEqual(contents(), before);
    assert.equal(fs.existsSync(calls), false);
  });
}

test("the ordinary instance registers its launcher, also with its own folder named", () => {
  const launcher = path.join(home, ".local/share/agents-next/bin/agents");
  const result = agents(["setup", "--mcp"], { AGENTS_PRODUCT_DIRNAME: "agents-next", AGENTS_HOME: path.join(home, ".local/share/agents-next") });
  assert.equal(result.status, 0, result.stderr);
  assert.match(fs.readFileSync(calls, "utf8"), new RegExp(`mcp add --scope user agents -- ${launcher} mcp`));
  assert.match(fs.readFileSync(settings[2], "utf8"), /mcp_servers\.agents/);
});
