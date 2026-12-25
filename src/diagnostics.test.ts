// `agents diagnostics`: the time range, what goes in the file, secrets out, feedback clearing.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { clearFeedback, exportDiagnostics, usageSection, lineTime, linesInRange, parseRange, parseTime, redact } from "./diagnostics.js";
import { parseDiagnosticsArguments } from "./diagnostics-cli.js";
import { FEEDBACK_KEPT_DAYS, feedbackLogPath, writeFeedback } from "./app-control/feedback.js";
import { parseProcessTable } from "./app-control/processes.js";

const now = new Date(2026, 11, 10, 12, 0, 0).getTime(); // 12:00 local

test("a time is now, an age, a clock time today or a date and time", () => {
  assert.equal(parseTime("now", now), now);
  assert.equal(parseTime("90m", now), now - 90 * 60e3);
  assert.equal(parseTime("2h", now), now - 2 * 3600e3);
  assert.equal(parseTime("1d", now), now - 86400e3);
  assert.equal(parseTime("10:40", now), new Date(2026, 11, 10, 10, 40).getTime());
  // A clock time still to come today is yesterday's.
  assert.equal(parseTime("23:30", now), new Date(2026, 11, 9, 23, 30).getTime());
  assert.equal(parseTime("2026-12-10 10:40", now), new Date(2026, 11, 10, 10, 40).getTime());
  assert.equal(parseTime("2026-12-10T09:40:00Z", now), Date.parse("2026-12-10T09:40:00Z"));
  assert.throws(() => parseTime("yesterday-ish", now), /not a time/);
});

test("the range is the last hour by default and must run forwards", () => {
  assert.deepEqual(parseRange(undefined, undefined, now), { since: now - 3600e3, until: now });
  assert.deepEqual(parseRange(undefined, "11:00", now), { since: now - 2 * 3600e3, until: now - 3600e3 });
  assert.deepEqual(parseRange("10:40", "11:40", now), { since: now - 80 * 60e3, until: now - 20 * 60e3 });
  assert.throws(() => parseRange("11:40", "10:40", now), /before --until/);
});

test("a line's time comes from its JSON fields or its leading date; untimed lines follow the line before", () => {
  assert.equal(lineTime('{"ts":"2026-12-10T10:00:00.000Z"}'), Date.parse("2026-12-10T10:00:00Z"));
  assert.equal(lineTime('{"v":1,"ts":1796902766}'), 1796902766000);
  assert.equal(lineTime('{"kind":"turn","at":"2026-12-10T10:00:00Z"}'), Date.parse("2026-12-10T10:00:00Z"));
  assert.equal(lineTime("2026-12-10T10:00:00.500Z listening on http://127.0.0.1:1"), Date.parse("2026-12-10T10:00:00.500Z"));
  assert.equal(lineTime("    at stack frame"), undefined);
  const range = { since: Date.parse("2026-12-10T10:00:00Z"), until: Date.parse("2026-12-10T11:00:00Z") };
  const text = [
    "2026-12-10T09:59:00Z before",
    "  its stack",
    "2026-12-10T10:30:00Z inside",
    "  its stack",
    "2026-12-10T11:01:00Z after",
  ].join("\n");
  assert.deepEqual(linesInRange(text, range), ["2026-12-10T10:30:00Z inside", "  its stack"]);
});

test("tokens, passwords, cookies and environments are taken out; token counts stay", () => {
  const line = JSON.stringify({ at: "x", token: "abc123", usage: { inputTokens: 500 }, env: { PATH: "/bin", GH_TOKEN: "ghp_x" }, cookies: [{ name: "a", value: "b" }], text: "url http://h/?token=s3cr3t&x=1" });
  const devices = redact(JSON.stringify({ sentFrom: { device: "mac", name: "Peters Mac" }, text: 'x (sent-from="this Mac (Peters Mac)"): hi' })) + redact('<agents-event sent-from="iPhone (Peters iPhone)">');
  assert.ok(!devices.includes("Peters"));
  assert.ok(devices.includes("): hi"));
  const out = JSON.parse(redact(line));
  assert.equal(out.token, "[redacted]");
  assert.equal(out.usage.inputTokens, 500);
  assert.equal(out.env, "[redacted]");
  assert.equal(out.cookies, "[redacted]");
  assert.equal(out.text, "url http://h/?token=[redacted]&x=1");
  const text = redact("2026-12-10T10:00:00Z GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz Authorization: Bearer abcdefghijkl key sk-ant-api03-abcdefghijk");
  assert.doesNotMatch(text, /ghp_abc|abcdefghijkl\b|sk-ant-api03/);
  assert.match(text, /GITHUB_TOKEN=\[redacted\]/);
});

test("arguments: values, flags and a clear refusal of the unknown", () => {
  assert.deepEqual(parseDiagnosticsArguments(["--since", "10:40", "--until=11:40", "--clear-feedback", "--json"]), { since: "10:40", until: "11:40", "clear-feedback": true, json: true });
  assert.throws(() => parseDiagnosticsArguments(["--since"]), /needs a value/);
  assert.throws(() => parseDiagnosticsArguments(["--last", "2h"]), /Unknown argument/);
});

function sharedHome() {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), "agents-diagnostics-"));
  const home = path.join(shared, "home");
  fs.mkdirSync(path.join(home, "Downloads"), { recursive: true });
  return { shared, home, env: { AGENTS_SHARED_HOME: shared, HOME: home } as NodeJS.ProcessEnv };
}

function write(file: string, text: string, mtime?: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mtime !== undefined) fs.utimesSync(file, mtime / 1000, mtime / 1000);
}

test("the file holds the whole feedback log, the active project's lines from the range and its changed state", async () => {
  const { shared, home, env } = sharedHome();
  const range = { since: Date.parse("2026-12-10T10:00:00Z"), until: Date.parse("2026-12-10T11:00:00Z") };
  const inside = Date.parse("2026-12-10T10:30:00Z");
  write(path.join(shared, "agents-next", "feedback", "feedback.jsonl"), [
    { ts: "2026-11-01T10:00:00Z", command: "agents app open", happened: "old but unsent" },
    { ts: "2026-12-10T10:20:00Z", command: "agents send", happened: "sent twice" },
    { ts: "2026-12-10T11:30:00Z", command: "agents later", happened: "after the range" },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const beryl = path.join(shared, "agents-next", "projects", "beryl");
  write(path.join(beryl, "program.json"), JSON.stringify({ name: "Beryl", token: "s3cr3t-value" }), inside);
  write(path.join(beryl, "conversation.jsonl"), [
    { kind: "turn", at: "2026-12-10T09:00:00Z", phase: "start" },
    { kind: "turn", at: "2026-12-10T10:10:00Z", phase: "end", outcome: "quiet" },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n", inside);
  write(path.join(beryl, ".run", "supervisor.log"), "2026-12-10T10:05:00Z wake queued for coordinator\n2026-12-10T08:00:00Z early\n", inside);
  write(path.join(beryl, ".run", "delivery", "u1.json"), JSON.stringify({ id: "u1", byUser: true }), inside);
  write(path.join(beryl, ".run", "delivery", "old.json"), JSON.stringify({ id: "old" }), range.since - 3600e3);
  write(path.join(beryl, ".queue", "coordinator", "1.info"), "rider", inside);
  write(path.join(beryl, "tasks", "fix-login", "conversation.jsonl"), JSON.stringify({ kind: "report", at: "2026-12-10T10:45:00Z", done: true }) + "\n", inside);
  write(path.join(beryl, "tasks", "fix-login", "brief.md"), "the brief", inside);
  // A project with nothing in the range stays out.
  const sparkbot = path.join(shared, "agents-next", "projects", "sparkbot");
  write(path.join(sparkbot, "program.json"), JSON.stringify({ name: "Sparkbot" }), range.since - 86400e3);
  write(path.join(sparkbot, "conversation.jsonl"), JSON.stringify({ at: "2026-12-09T10:00:00Z" }) + "\n", range.since - 86400e3);
  write(path.join(shared, "agents-next", "runtime", "tmp", "acp-session", "pane-7.log"), "2026-12-10T10:31:00Z host http://127.0.0.1:1 for Copilot in %7\n", inside);
  write(path.join(home, ".copilot", "logs", "process-1-2.log"), "2026-12-10T10:32:00.000Z [ERROR] ACP request failed\n", inside);

  const result = await exportDiagnostics({ range, cliVersion: "1.0.0+test", appVersion: "build-test", appLog: false, probeVersions: false, env, now: range.until });
  assert.equal(path.dirname(result.path), path.join(home, "Downloads"));
  assert.deepEqual(result.projects, ["Beryl"]);
  assert.equal(result.feedbackEntries, 2);
  const text = fs.readFileSync(result.path, "utf8");
  assert.match(text, /agents CLI: 1\.0\.0\+test/);
  assert.match(text, /Agents Next: build-test/);
  assert.match(text, /old but unsent/);
  assert.match(text, /sent twice/);
  assert.doesNotMatch(text, /after the range/);
  assert.match(text, /"outcome":"quiet"/);
  assert.doesNotMatch(text, /09:00:00Z","phase":"start"/);
  assert.match(text, /wake queued for coordinator/);
  assert.doesNotMatch(text, /early/);
  assert.match(text, /"byUser":true/);
  assert.doesNotMatch(text, /"id":"old"/);
  assert.match(text, /coordinator\/ 1 entry/);
  assert.match(text, /"done":true/);
  assert.doesNotMatch(text, /the brief/);
  assert.doesNotMatch(text, /Sparkbot/);
  assert.match(text, /for Copilot in %7/);
  assert.match(text, /ACP request failed/);
  assert.doesNotMatch(text, /s3cr3t-value/);
  assert.ok(text.includes("===== ~/.copilot/logs/process-1-2.log"));
  // Nothing was cleared without --clear-feedback.
  assert.equal(fs.readFileSync(feedbackLogPath(env), "utf8").trim().split("\n").length, 3);

  const named = await exportDiagnostics({ range, project: "sparkbot", out: path.join(shared, "out.txt"), cliVersion: "x", appLog: false, probeVersions: false, env });
  assert.deepEqual(named.projects, ["Sparkbot"]);
  await assert.rejects(exportDiagnostics({ range, project: "platform-tools", cliVersion: "x", appLog: false, probeVersions: false, env }), /No project 'platform-tools'/);
});

test("clearing drops the feedback an export included and keeps what came after it", async () => {
  const { shared, env } = sharedHome();
  write(path.join(shared, "agents-next", "feedback", "feedback.jsonl"), [
    JSON.stringify({ ts: "2026-12-01T10:00:00Z", happened: "a" }),
    JSON.stringify({ ts: "2026-12-10T10:20:00Z", happened: "b" }),
    JSON.stringify({ ts: "2026-12-10T11:30:00Z", happened: "c" }),
  ].join("\n") + "\n");
  write(path.join(shared, "agents-next", "feedback", "failures.jsonl"), [
    JSON.stringify({ ts: "2026-12-02T10:00:00Z", command: "open a.md b.md", message: "old failure" }),
    JSON.stringify({ ts: "2026-12-10T11:40:00Z", command: "open c.md", message: "later failure" }),
  ].join("\n") + "\n");
  const range = { since: Date.parse("2026-12-10T10:00:00Z"), until: Date.parse("2026-12-10T11:00:00Z") };
  const result = await exportDiagnostics({ range, clearFeedback: true, cliVersion: "x", appLog: false, probeVersions: false, env });
  assert.equal(result.clearedFeedback, 2);
  const text = fs.readFileSync(result.path, "utf8");
  assert.match(text, /"happened":"a"/);
  // The failed calls go in whole up to the range's end, older than the range too, and are cleared with it.
  assert.match(text, /old failure/);
  assert.doesNotMatch(text, /later failure/);
  assert.deepEqual(fs.readFileSync(path.join(shared, "agents-next", "feedback", "failures.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line).message), ["later failure"]);
  assert.deepEqual(fs.readFileSync(feedbackLogPath(env), "utf8").trim().split("\n").map(line => JSON.parse(line).happened), ["c"]);
  assert.equal(clearFeedback(Date.parse("2026-12-11T00:00:00Z"), env), 1);
  assert.equal(fs.readFileSync(feedbackLogPath(env), "utf8"), "");
});

test(`a new feedback entry drops entries older than ${FEEDBACK_KEPT_DAYS} days`, () => {
  const { shared, env } = sharedHome();
  write(path.join(shared, "agents-next", "feedback", "enabled"), "");
  const at = Date.parse("2026-12-10T10:00:00Z");
  write(path.join(shared, "agents-next", "feedback", "feedback.jsonl"), [
    JSON.stringify({ ts: new Date(at - (FEEDBACK_KEPT_DAYS + 1) * 86400e3).toISOString(), happened: "too old" }),
    JSON.stringify({ ts: new Date(at - 10 * 86400e3).toISOString(), happened: "recent" }),
  ].join("\n") + "\n");
  const table = parseProcessTable("    1     0     1     0 ??       Ss   launchd /sbin/launchd");
  const written = writeFeedback({ command: "agents x", happened: "new" }, { env, table, pid: 1, now: at, cwd: "/tmp" });
  assert.ok(!written.error);
  assert.deepEqual(fs.readFileSync(feedbackLogPath(env), "utf8").trim().split("\n").map(line => JSON.parse(line).happened), ["recent", "new"]);
});

test("the project's spend over a week by day and cause, and its turns of the last day, numbers only, whatever the export's range", () => {
  const program = fs.mkdtempSync(path.join(os.tmpdir(), "diagnostics-usage-"));
  try {
    const at = (minutes: number) => new Date(now - minutes * 60e3).toISOString();
    const lines = (values: unknown[]) => `${values.map((value) => JSON.stringify(value)).join("\n")}\n`;
    fs.writeFileSync(path.join(program, "runs.jsonl"), lines([{ id: "c1", agent: "kiro-cli", session: "s-lead", start: "fresh", startedAt: at(3 * 1440) }]));
    fs.writeFileSync(path.join(program, "conversation.jsonl"), lines([
      // Two days ago: in the week, not in the last day's turns.
      { id: "t1", at: at(2 * 1440), kind: "turn", run: "c1", phase: "start", cause: "note" },
      { id: "t2", at: at(2 * 1440 - 1), kind: "turn", run: "c1", phase: "end", outcome: "quiet", usage: { agent: "kiro", credits: 9, source: "kiro-credits", read: true } },
      { id: "p0", at: at(2 * 1440 - 0.5), kind: "post", run: "c1", text: "private words" },
      { id: "t3", at: at(20), kind: "turn", run: "c1", phase: "start", cause: "user" },
      { id: "t4", at: at(19.9), kind: "turn", run: "c1", phase: "end", outcome: "ok", usage: { agent: "kiro", credits: 1.25, source: "kiro-credits", read: true } },
      // Ten days ago: out of the week.
      { id: "t5", at: at(10 * 1440), kind: "turn", run: "c1", phase: "start", cause: "user" },
      { id: "t6", at: at(10 * 1440 - 1), kind: "turn", run: "c1", phase: "end", outcome: "ok", usage: { agent: "kiro", credits: 50, source: "kiro-credits", read: true } },
    ]));
    // The export's range is its last hour; the section still covers the week.
    const section = usageSection(program, { since: now - 3600e3, until: now }, os.homedir());
    assert.ok(section);
    assert.match(section.title, /token use \(7 days\)/);
    assert.ok(!section.body.includes("private"));
    assert.ok(!section.body.includes("50 cr"));
    assert.match(section.body, /note, let in: 1 turns \(1 quiet\)/);
    assert.match(section.body, /you wrote: 1 turns/);
    assert.match(section.body, /coordinator: 2 turns \(kiro\), 0 tokens, 10\.25 cr/);
    const last = section.body.split("turns, last 24 h:")[1].trim().split("\n");
    assert.deepEqual(last, [`${at(20)} coordinator kiro user 6.0s ok 1.25 cr`]);
    // Nothing in the week: no section.
    assert.equal(usageSection(program, { since: now + 30 * 86400e3, until: now + 31 * 86400e3 }, os.homedir()), undefined);
  } finally {
    fs.rmSync(program, { recursive: true, force: true });
  }
});
