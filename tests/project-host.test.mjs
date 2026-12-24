// `agents project host` alone, as the phone starts it over ssh with no app on the computer that
// follows the project: it looks after the project's agents as the app's own stream does. HOME, the
// project and tmux's folder are temporary: no server runs there, as after a restart.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { agentsCLIUnderTest } from "./cli-under-test.mjs";

const root = fs.mkdtempSync(path.join("/tmp", "aaph-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

test("an agent that went with its tmux server ends on its page, with only the phone's host following", async () => {
  const program = path.join(root, "home/.agents/projects/lamps");
  const dir = path.join(program, "tasks/lamp");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Lamps", folder: root }));
  fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ title: "Fix the lamp" }));
  const at = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(path.join(dir, "runs.jsonl"), `${JSON.stringify({ id: "r-1", agent: "claude", start: "fresh", startedAt: at })}\n`);
  fs.writeFileSync(path.join(dir, "conversation.jsonl"), `${JSON.stringify({ id: "t-1", at, kind: "turn", run: "r-1", phase: "start" })}\n`);
  const host = spawn(agentsCLIUnderTest(), ["project", "host", "--program", program], {
    env: { PATH: process.env.PATH, LANG: "C.UTF-8", HOME: path.join(root, "home"), TMUX_TMPDIR: root, AGENTS_NO_AUTO_SETUP: "1" },
    stdio: ["pipe", "ignore", "inherit"],
  });
  try {
    const entries = () => fs.readFileSync(path.join(dir, "conversation.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    for (let tries = 0; tries < 100 && entries().length < 2; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(entries().at(-1).phase, "end");
    assert.equal(entries().at(-1).outcome, "interrupted");
  } finally {
    host.stdin.end();
    await new Promise((resolve) => host.on("exit", resolve));
  }
});
