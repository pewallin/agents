// `agents approve` as an app uses it, with the built CLI. A yes needs a real password, which no test
// machine gives: here it is refused, and what a no does is seen in the record.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { agentsCLIUnderTest } from "./cli-under-test.mjs";

const agents = agentsCLIUnderTest();
const root = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "aacx-approve-")));
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
const program = path.join(root, "home", "runner", "projects", "shop");
const record = path.join(program, "tasks", "cart", "conversation.jsonl");
fs.mkdirSync(path.dirname(record), { recursive: true });
fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder: root, agent: "claude" }));
fs.writeFileSync(path.join(program, "tasks", "cart", "task.json"), JSON.stringify({ title: "Cart" }));
fs.writeFileSync(record, JSON.stringify({ id: "c-abc123-0000a1", at: "2026-12-24T13:00:01.000Z", kind: "card", card: "perm-1", ask: "permission", text: "May it?", options: ["Yes", "No"], kinds: ["allow_once", "reject_once"], tool: { title: "npm publish", kind: "execute", rawInput: { command: "npm publish" } } }) + "\n");

const env = { ...process.env, HOME: root, AGENTS_HOME: path.join(root, "home"), AGENTS_PROJECTS_DIR: path.join(root, "projects"), AGENTS_NO_AUTO_SETUP: "1" };
for (const name of Object.keys(env)) if (/^(TMUX|AGENTS_USER_ACT|AGENTS_PROGRAM)/.test(name)) delete env[name];
const run = (words, input = "") => {
  const done = spawnSync(agents, words, { env, input, encoding: "utf8", cwd: root });
  return { status: done.status, said: JSON.parse(done.stdout.trim().split("\n").at(-1) || "null") };
};
const answer = (said) => run(["approve", "--answer"], `${JSON.stringify(said)}\n`);
const answers = () => fs.readFileSync(record, "utf8").trim().split("\n").map((each) => JSON.parse(each)).filter((entry) => entry.kind === "answer").map((entry) => entry.choice);

test("an app lists what waits, and a yes without the password is no answer", () => {
  const [waiting, ...others] = run(["approve", "--json"]).said.result.waiting;
  assert.equal(others.length, 0);
  assert.equal(waiting.detail, "npm publish");
  assert.equal(waiting.keptElsewhere, true);
  const yes = answer({ ask: waiting.ask, option: "Yes" });
  assert.equal(yes.status, 2);
  // Which one: whether this machine's sudo asks for a password at all.
  assert.ok(["passwordNeeded", "onlyNo"].includes(yes.said.error.code), yes.said.error.code);
  assert.equal(answer({ ask: "0".repeat(64), option: "No" }).said.error.code, "gone");
  assert.equal(answer({ ask: waiting.ask, option: "Maybe" }).said.error.code, "invalidArguments");
  assert.deepEqual(answers(), []);
  assert.deepEqual(answer({ ask: waiting.ask, option: "No" }).said, { ok: true, result: {} });
  assert.deepEqual(answers(), ["No"]);
  assert.deepEqual(run(["approve", "--json"]).said, { ok: true, result: { waiting: [] } });
});

// The app takes an answer for a failure unless it says ok (AgentCoordinatorPromotion.failureMessage).
test("every command an app runs answers with ok, or says why not", () => {
  const list = path.join(root, "home", "always-allowed");
  assert.deepEqual(run(["allowed", "--json"]).said, { ok: true, result: { allowed: [] } });
  const rule = { kind: "app", value: "pane.focus" };
  const id = createHash("sha256").update(JSON.stringify(["always", 1, root, rule.kind, rule.value, null])).digest("hex");
  fs.mkdirSync(list, { recursive: true });
  fs.writeFileSync(path.join(list, id), JSON.stringify({ rule, scope: root, at: "2026-12-24T13:00:00.000Z" }));
  assert.deepEqual(run(["allowed", "--json"]).said.result.allowed.map((each) => [each.id, each.words]), [[id, "In Agents Next: pane.focus"]]);
  assert.deepEqual(run(["allowed", "forget", id, "--json"]).said, { ok: true, result: {} });
  assert.equal(run(["allowed", "forget", id, "--json"]).said.error.code, "gone");
  assert.equal(run(["allowed", "add", "--app", "pane.focus", "--in", root]).said.error.code, "userActRefused");
  assert.deepEqual(run(["hub", "clients", "--json"]).said, { ok: true, result: { clients: [], invited: [], projects: [], mayApprove: false } });
  const always = run(["approve", "--ask-always", "--json"]).said;
  assert.equal(always.ok, true);
  assert.equal(always.result.askAlways, false);
  assert.ok(["passwordNeeded", "onlyNo"].includes(run(["approve", "--ask-always", "on", "--json"]).said.error.code));
  assert.equal(run(["hub", "unlink", "nobody", "--json"]).said.error.code, "gone");
});
