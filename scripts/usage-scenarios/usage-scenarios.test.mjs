// node --test scripts/usage-scenarios/usage-scenarios.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fixture, globMatches, hits, jumps, mcpStartsIn, meanOf, missingRuns, newestMacRelease, runsIn, toldAfterDone, watchedPaths } from "./usage-scenarios.mjs";

test("a watched glob matches within a folder with * and across with **", () => {
  assert.ok(globMatches("src/acp-host*.ts", "src/acp-host-cli.ts"));
  assert.ok(!globMatches("src/acp-host*.ts", "src/acp-host/x.ts"));
  assert.ok(globMatches("skills/agents-next/**", "skills/agents-next/references/a.md"));
  assert.ok(!globMatches("src/app-control/home.ts", "src/app-control/home.test.ts"));
});

test("a range hits the watched paths of its own repo only", () => {
  const watched = watchedPaths("# x\ncli src/app-control/note-screening.ts\napp skills/agents-coordinator/**\n");
  assert.deepEqual(hits(watched, [
    { repo: "cli", file: "src/app-control/note-screening.ts" },
    { repo: "cli", file: "README.md" },
    { repo: "app", file: "skills/agents-coordinator/SKILL.md" },
    { repo: "app", file: "src/app-control/note-screening.ts" },
  ]), ["cli src/app-control/note-screening.ts", "app skills/agents-coordinator/SKILL.md"]);
  // The list itself parses, and every line names a repo.
  assert.ok(watchedPaths().every((entry) => entry.repo === "cli" || entry.repo === "app"));
});

test("a jump is more coordinator turns, or tokens up by more than 30 %, in a finished case", () => {
  const baseline = { cases: { 2: { coordinatorTurns: 5, tokens: 1_000_000 }, 4: { coordinatorTurns: 3, tokens: 500_000 } } };
  assert.deepEqual(jumps(baseline, [
    { case: 2, finished: true, coordinatorTurns: 5, tokens: 1_250_000 },
    { case: 4, finished: true, coordinatorTurns: 3, tokens: 700_000 },
  ]), [{ case: 4, what: "tokens 0.50M → 0.70M" }]);
  assert.deepEqual(jumps(baseline, [{ case: 2, finished: true, coordinatorTurns: 8, tokens: 900_000 }]), []);
  assert.deepEqual(jumps(baseline, [{ case: 2, finished: true, coordinatorTurns: 9, tokens: 900_000 }]), [{ case: 2, what: "coordinator turns 5 → 9" }]);
  assert.deepEqual(jumps(baseline, [{ case: 4, finished: true, coordinatorTurns: 6, tokens: 500_000 }]), [{ case: 4, what: "coordinator turns 3 → 6" }]);
  assert.deepEqual(jumps(baseline, [{ case: 2, finished: false, coordinatorTurns: 9, tokens: 9e6 }]), []);
  assert.deepEqual(jumps(undefined, [{ case: 2, finished: true, coordinatorTurns: 9, tokens: 9e6 }]), []);
});

test("a build is judged by the mean of its finished runs", () => {
  assert.deepEqual(meanOf([
    { case: 2, finished: true, coordinatorTurns: 4, tokens: 1_000_000, usd: 0.8 },
    { case: 2, finished: true, coordinatorTurns: 5, tokens: 2_000_000, usd: 1 },
    { case: 2, finished: false, coordinatorTurns: 90, tokens: 9e9, usd: 90 },
    { error: "settings changed" },
  ]), { 2: { runs: 2, coordinatorTurns: 4.5, tokens: 1_500_000, usd: 0.9 } });
});

test("runs that finished count, and only the missing ones are run", () => {
  const runs = [{ case: 2, finished: true }, { case: 4, finished: false }];
  assert.deepEqual(missingRuns(runs, 1), [4]);
  assert.deepEqual(missingRuns(runs, 2), [2, 4, 4]);
  assert.deepEqual(missingRuns([], 1), [2, 4]);
});

test("the baseline is the newest release of the Mac app", () => {
  assert.equal(newestMacRelease(["windows-20261222-aaaaaaa", "build-20261222-ace17f39", "build-20261222-c5b53bd0"]), "build-20261222-ace17f39");
  assert.equal(newestMacRelease(["windows-20261222-aaaaaaa"]), undefined);
});

test("a case's repo gives its agents the MCP server of the CLI under test, in a worktree too", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-"));
  try {
    const work = path.join(dir, "case2");
    fixture(work);
    const tree = path.join(dir, "tree");
    execFileSync("git", ["-C", work, "worktree", "add", "-q", tree]);
    for (const folder of [work, tree]) {
      const read = (name) => JSON.parse(fs.readFileSync(path.join(folder, name), "utf8"));
      assert.deepEqual(read(".mcp.json").mcpServers.agents, { type: "stdio", command: "${AGENTS_CLI_PREFERRED_PATH}", args: ["mcp"] });
      assert.deepEqual(read(".claude/settings.local.json").enabledMcpjsonServers, ["agents"]);
    }
    assert.equal(execFileSync("git", ["-C", work, "status", "--short"], { encoding: "utf8" }), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP servers count for the case whose folder they started in", () => {
  const log = "/w/case2-a\n/w/case2-a/.worktrees/price\n/w/case2-ab\n/w/case4-a\n";
  assert.equal(mcpStartsIn(log, "/w/case2-a"), 2);
  assert.equal(mcpStartsIn("", "/w/case2-a"), 0);
});

test("what a coordinator tells a thread counts only after the thread's done", () => {
  const sent = (text, from = "coordinator") => ({ kind: "message", from, text });
  const done = { kind: "report", state: "done" };
  assert.deepEqual(toldAfterDone([
    { thread: "receipt", entries: [sent("early"), { kind: "report" }, done, sent("the user's", "user"), sent("Prices are whole öre"), done] },
    { thread: "price", entries: [sent("early")] },
  ]), [{ thread: "receipt", text: "Prices are whole öre" }]);
});

test("an instance that ends stops its own processes, not those of one whose folder begins the same", () => {
  assert.ok(runsIn("/usr/bin/node /out/20261228-fd7b3e4/bin/agents mcp", ["/out/20261228-fd7b3e4"]));
  assert.ok(runsIn("tmux -c /out/20261228-fd7b3e4", ["/out/20261228-fd7b3e4"]));
  assert.ok(!runsIn("/usr/bin/node /out/20261228-fd7b3e4-notes/bin/agents mcp", ["/out/20261228-fd7b3e4"]));
  assert.ok(!runsIn("node --test /out/work/case7-fd7b3e4/test", ["/out/20261228-fd7b3e4", "/out/work/case2-fd7b3e4"]));
});
