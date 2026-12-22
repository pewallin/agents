// `agents project host --program <dir> [--tail N] [--vouch]`: the record host alone, for a client
// with no app in between (a browser, or the phone through its ssh tunnel). It prints one line, where
// it listens and its token ({type: "host", url, token, cwd, contract}), then follows the project's
// records itself, and ends when its stdin does, as the record stream does. With --vouch the client
// that started it answers for the user's own acts over the same stdio (vouch.ts).
import fs from "node:fs";
import path from "node:path";
import { wellFormedJSON } from "../app-control/record.js";
import { keepAgentsBesideApp, watchStep, wantRecord, type Watched } from "../app-control/record-watch.js";
import { RECORD_CONTRACT } from "./contract.js";
import { startRecordHost } from "./loopback.js";
import { PAGE_ENTRIES } from "./store.js";
import { ClientVouch, lines } from "./vouch.js";

/** How often the project's agents are looked after (keepAgents), as every host of one does. */
const AGENTS_MS = 10_000;

export async function runProjectHost(program: string, options: { tail?: number; intervalMs?: number; vouch?: boolean } = {}): Promise<void> {
  if (!fs.existsSync(path.join(program, "program.json"))) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: { code: "unknownProgram", message: `No project at ${program}.` } })}\n`);
    process.exit(2);
  }
  let folder: string | undefined;
  try { folder = JSON.parse(fs.readFileSync(path.join(program, "program.json"), "utf8")).folder; } catch { /* the home folder then */ }
  const client = options.vouch ? new ClientVouch((line) => { process.stdout.write(`${JSON.stringify(line)}\n`); }) : undefined;
  const seen = new Map<string, Watched>();
  const asked = new Set<string>();
  const want = wantRecord(seen, asked, () => follow());
  const host = await startRecordHost(program, { cwd: folder || process.env.HOME || "/", want, ...(client ? { vouch: client.verify } : {}) });
  const line = { type: "host", record: "", url: host.url, token: host.token, cwd: host.cwd };
  host.store.take(line);
  process.stdout.write(`${JSON.stringify({ ...line, contract: RECORD_CONTRACT })}\n`);
  if (!process.stdin.isTTY) {
    process.stdin.on("end", () => process.exit(0));
    process.stdin.on("error", () => process.exit(0));
    if (client) process.stdin.on("data", lines((line) => client.take(line)));
    process.stdin.resume();
  }
  process.stdout.on("error", () => process.exit(0));
  const follow = () => {
    for (const change of watchStep(program, seen, { entries: true, tail: options.tail ?? PAGE_ENTRIES, asked })) {
      host.store.take(change);
      host.publish(JSON.parse(wellFormedJSON(change)));
    }
  };
  follow();
  let keptAt = 0;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 300));
    follow();
    // The phone may be the only one that follows the project: without this an agent that went (the
    // computer started again) worked on for ever on its page, and nothing went on after a limit.
    if (Date.now() - keptAt >= AGENTS_MS) {
      keptAt = Date.now();
      await keepAgentsBesideApp(program);
    }
  }
}
