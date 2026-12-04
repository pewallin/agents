import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { kiroRetryFromLog, paneProcesses, paneRetry, retryText } from "./rate-limit.js";

const line = (at: string, message: string) => JSON.stringify({ timestamp: at, level: "info", message });
const log = [
  line("2026-12-04T00:54:20.000Z", 'q.create_response.request {"attempt":1}'),
  line("2026-12-04T00:54:27.480Z", 'q.create_response.http_error {"statusCode":429,"requestId":"x","bodyLength":162,"attempt":1}'),
  line("2026-12-04T00:54:32.573Z", 'q-client-retry.retry-after-hint.applied {"clampedDelay":294908,"rawHintMs":294908,"source":"smithy-hint"}'),
].join("\n");

describe("an agent its provider rate-limits", () => {
  it("waits out the retry delay its Kiro log names, until its next model call", () => {
    const during = Date.parse("2026-12-04T00:56:00.000Z");
    expect(kiroRetryFromLog(log, during)).toEqual({ until: Date.parse("2026-12-04T00:54:32.573Z") + 294908, status: 429 });
    expect(kiroRetryFromLog(log, Date.parse("2026-12-04T01:00:00.000Z"))).toBeUndefined();
    const retried = `${log}\n${line("2026-12-04T00:59:27.600Z", 'q.create_response.request {"attempt":2}')}`;
    expect(kiroRetryFromLog(retried, Date.parse("2026-12-04T00:59:28.000Z"))).toBeUndefined();
    expect(kiroRetryFromLog("not json\n", during)).toBeUndefined();
    expect(retryText({ until: Date.parse("2026-12-04T00:59:27.481Z"), status: 429 })).toMatch(/^Kiro is rate limited \(HTTP 429\) and tries again at \d\d:\d\d$/);
  });

  it("finds the log of a Kiro that runs under the pane, by the pid in its folder's name", () => {
    const logs = fs.mkdtempSync(path.join(os.tmpdir(), "kiro-logs-"));
    fs.mkdirSync(path.join(logs, "20261204T004700414-300"));
    fs.writeFileSync(path.join(logs, "20261204T004700414-300", "kiro.log"), `${log}\n`);
    fs.mkdirSync(path.join(logs, "20261204T004700414-999"));
    fs.writeFileSync(path.join(logs, "20261204T004700414-999", "kiro.log"), `${log}\n`);
    const table = { byPid: new Map(), children: new Map([[100, [200]], [200, [300]]]) };
    expect([...paneProcesses(100, table)].sort()).toEqual([100, 200, 300]);
    const now = Date.parse("2026-12-04T00:56:00.000Z");
    expect(paneRetry(100, { now, table, logs })).toMatchObject({ status: 429, agent: "kiro" });
    expect(paneRetry(400, { now, table: { byPid: new Map(), children: new Map() }, logs })).toBeUndefined();
    fs.rmSync(logs, { recursive: true, force: true });
  });
});
