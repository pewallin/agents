// node --test scripts/usage-scenarios/usage-scenarios.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { globMatches, hits, jumps, watchedPaths } from "./usage-scenarios.mjs";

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
