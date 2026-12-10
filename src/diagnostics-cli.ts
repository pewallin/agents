// `agents diagnostics [--since <time>] [--until <time>] [--project <name>] [--out <file>]
//  [--clear-feedback] [--no-app-log] [--app-version <tag>] [--json]`: see diagnostics.ts.

import { DiagnosticsUsageError, exportDiagnostics, parseRange } from "./diagnostics.js";

export const DIAGNOSTICS_USAGE = `Usage: agents diagnostics [options]

Writes one text file to send when something went wrong: the agent feedback log, versions, and the
logs and state of the projects and panes from a time range. Tokens, passwords, cookies and
environments are left out.

Options:
  --since <time>      start of the range (default: an hour before --until)
  --until <time>      end of the range (default: now)
                      a time is now, an age (30m, 2h, 1d), a clock time (10:40)
                      or a date and time (2026-12-10 10:40)
  --project <name>    only this project (default: every project with activity in the range)
  --out <file>        where to write (default: ~/Downloads/agents-diagnostics-<range>.txt)
  --clear-feedback    afterwards, clear the feedback entries and failed calls the file includes
  --no-app-log        leave out the app's unified log (log show takes a few seconds)
  --json              answer in JSON

Examples:
  agents diagnostics --since 10:40 --until 11:40
  agents diagnostics --since 2h --clear-feedback`;

const VALUE_OPTIONS = new Set(["--since", "--until", "--project", "--out", "--app-version"]);
const FLAG_OPTIONS = new Set(["--clear-feedback", "--no-app-log", "--json", "--help", "-h"]);

export function parseDiagnosticsArguments(argv: string[]): Record<string, string | boolean> {
  const options: Record<string, string | boolean> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const [name, inline] = token.startsWith("--") && token.includes("=") ? [token.slice(0, token.indexOf("=")), token.slice(token.indexOf("=") + 1)] : [token, undefined];
    if (VALUE_OPTIONS.has(name)) {
      const value = inline ?? argv[index + 1];
      if (value === undefined || (inline === undefined && value.startsWith("--"))) throw new DiagnosticsUsageError(`${name} needs a value.`);
      options[name.slice(2)] = value;
      if (inline === undefined) index += 1;
    } else if (FLAG_OPTIONS.has(name)) {
      options[name.replace(/^-+/, "")] = true;
    } else {
      throw new DiagnosticsUsageError(`Unknown argument '${token}'.`);
    }
  }
  return options;
}

function megabytes(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export async function runDiagnostics(argv: string[], cliVersion: string): Promise<number> {
  const json = argv.includes("--json");
  try {
    const options = parseDiagnosticsArguments(argv);
    if (options.help || options.h) {
      process.stdout.write(`${DIAGNOSTICS_USAGE}\n`);
      return 0;
    }
    const range = parseRange(options.since as string | undefined, options.until as string | undefined);
    const result = await exportDiagnostics({
      range,
      out: options.out as string | undefined,
      project: options.project as string | undefined,
      clearFeedback: options["clear-feedback"] === true,
      appLog: options["no-app-log"] !== true,
      appVersion: options["app-version"] as string | undefined,
      cliVersion,
    });
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
    } else {
      const local = (iso: string) => new Date(iso).toLocaleString();
      process.stdout.write([
        `Wrote ${result.path} (${megabytes(result.bytes)})`,
        `  range: ${local(result.since)} to ${local(result.until)}`,
        `  projects: ${result.projects.join(", ") || "none with activity in the range"}`,
        `  agent feedback: ${result.feedbackEntries} entr${result.feedbackEntries === 1 ? "y" : "ies"}${options["clear-feedback"] ? `, ${result.clearedFeedback} cleared from the log` : ""}`,
      ].join("\n") + "\n");
    }
    return 0;
  } catch (error) {
    const usage = error instanceof DiagnosticsUsageError;
    const message = error instanceof Error ? error.message : String(error);
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: { code: usage ? "usage" : "failed", message } })}\n`);
    else process.stderr.write(`${message}${usage ? "\nSee agents diagnostics --help." : ""}\n`);
    return usage ? 64 : 1;
  }
}
