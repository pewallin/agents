// What a project spent, read afterwards from its records: `agents project usage --program <dir>`
// and the diagnostics export (Peter, 2026-12-21: "token spend must be measurable for the whole
// project, coordinator and workers, whatever the agent; not measured all the time, only so that we
// can easily evaluate afterwards how it went").
//
// Each turn's start entry says why it began (`cause`) and its end what it used (`usage`,
// turn-usage.ts); each screening of the coordinator's notes is a line in screenings.jsonl. A turn
// from before those lines, or one whose agent had not written its numbers yet when it ended, is
// read from the agent's own files now (`filled`). Dollars are the agent's own cost where it says
// one, else an estimate at list price (model-prices.ts, "est."); credits, AIU and a subscription's
// limit are said as they are. Numbers, names and causes only: no one's words.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asksInWords, isThreadDir, readRecord, readRuns, type RecordEntry, type RunLine } from "./app-control/record.js";
import { picksOf } from "./asked.js";
import { estimateUSD } from "./model-prices.js";
import { addTokens, agentKind, CAUSE_NAMES, emptyTokens, tokenTotal, turnUsageFromFiles, type TurnCause, type TurnTokens, type TurnUsage } from "./turn-usage.js";

export interface UsageTurn {
  /** "coordinator", or the thread's task. */
  record: string;
  title?: string;
  run: string;
  agent: string;
  model?: string;
  at: string;
  endAt?: string;
  ms?: number;
  cause: TurnCause | "unknown";
  outcome?: string;
  terminal?: boolean;
  usage?: TurnUsage;
  /** Read from the agent's files now, not when the turn ended. */
  filled?: boolean;
  did: { posted: number; asked: number; sent: number; started: number };
  usd?: number;
  estimated?: boolean;
}

export interface Screening {
  at: string;
  notes: number;
  verdict: string;
  ms?: number;
  usage?: TurnUsage;
  usd?: number;
  estimated?: boolean;
}

/** How the project's agents asked the user, and how they were answered (Peter, 2027-01-01): counts only. */
export interface QuestionsAsked {
  /** Asked as a question, and how many of them with answers to press. */
  asked: number;
  withChoices: number;
  /** Posts that asked in words: nothing to press, and not in Needs you. */
  inWords: number;
  /** Answered by a press, by words that name an answer, or by other words. */
  pressed: number;
  named: number;
  written: number;
  /** Closed without an answer: taken back, replaced, resolved. */
  closed: number;
  /** How long one waited for its answer, in the middle. */
  medianMs?: number;
}

export interface ProjectUsage {
  program: string;
  name?: string;
  since: string;
  until: string;
  turns: UsageTurn[];
  screenings: Screening[];
  questions: QuestionsAsked;
}

export interface UsageSum {
  turns: number;
  tokens: TurnTokens;
  usd: number;
  /** Some of usd is an estimate. */
  estimated: boolean;
  /** Turns with tokens but no price known. */
  unpriced: number;
  credits?: number;
  aiu?: number;
  /** The highest % of its own limit an agent said. */
  limit?: { window: string; usedPct: number };
  notRead: number;
  quiet: number;
  agents: string[];
}

/** `1d`, `7d`, `24h`, `30m` back from now, or a time. */
export function parseSince(value: string | undefined, now = Date.now()): number {
  if (!value) return now - 24 * 3_600_000;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*([mhdw])$/i);
  if (match) return now - Number(match[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[match[2].toLowerCase() as "m"]!;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) throw new Error(`--since takes 1d, 7d, 24h, 30m or a time, not ${value}`);
  return at;
}

function readJSON(file: string): Record<string, unknown> {
  try { return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; } catch { return {}; }
}

function threadTasks(program: string): string[] {
  try {
    return readdirSync(join(program, "tasks")).filter((task) => isThreadDir(join(program, "tasks", task))).sort();
  } catch {
    return [];
  }
}

const ms = (at: string | undefined) => (at ? Date.parse(at) : NaN);

function priced(usage: TurnUsage | undefined): { usd?: number; estimated?: boolean } {
  if (!usage) return {};
  if (usage.cost && /^usd$/i.test(usage.cost.currency)) return { usd: usage.cost.amount };
  const usd = estimateUSD(usage.model, usage.tokens);
  return usd !== undefined ? { usd, estimated: true } : {};
}

/** The turns of a record in order, each start with its end (by run). */
function recordTurns(record: string, title: string | undefined, entries: RecordEntry[], runs: Map<string, RunLine>): UsageTurn[] {
  const open = new Map<string, UsageTurn>();
  const turns: UsageTurn[] = [];
  for (const entry of entries) {
    if (entry.kind !== "turn") continue;
    const run = runs.get(entry.run);
    if (entry.phase === "start") {
      const turn: UsageTurn = {
        record, ...(title ? { title } : {}), run: entry.run, agent: run?.agent ? agentKind(run.agent) : "unknown", at: entry.at,
        cause: (entry.cause as TurnCause | undefined) ?? (entry.typedThere ? "user" : "unknown"),
        ...(entry.terminal ? { terminal: true } : {}),
        did: { posted: 0, asked: 0, sent: 0, started: 0 },
      };
      open.set(entry.run, turn);
      turns.push(turn);
    } else {
      const turn = open.get(entry.run);
      if (!turn) continue;
      open.delete(entry.run);
      turn.endAt = entry.at;
      turn.ms = Math.max(0, ms(entry.at) - ms(turn.at));
      if (entry.outcome) turn.outcome = entry.outcome;
      if (entry.usage) turn.usage = entry.usage;
    }
  }
  // What each turn did, from the record's entries while it ran.
  for (const entry of entries) {
    if (entry.kind !== "post" && entry.kind !== "card" && entry.kind !== "started") continue;
    if (entry.kind === "card" && entry.ask === "permission") continue;
    const at = ms(entry.at);
    const turn = turns.find((candidate) => at >= ms(candidate.at) && at <= (candidate.endAt ? ms(candidate.endAt) : Infinity));
    if (!turn) continue;
    if (entry.kind === "post") turn.did.posted += 1;
    else if (entry.kind === "card") turn.did.asked += 1;
    else turn.did.started += 1;
  }
  return turns;
}

/** What the records' agents asked in the time, and what came of it. */
function questionsAsked(records: RecordEntry[][], within: (at: string) => boolean): QuestionsAsked {
  const counts: QuestionsAsked = { asked: 0, withChoices: 0, inWords: 0, pressed: 0, named: 0, written: 0, closed: 0 };
  const waits: number[] = [];
  for (const entries of records) {
    const answers = new Map(entries.flatMap((entry) => (entry.kind === "answer" ? [[entry.card, entry] as const] : [])));
    for (const entry of entries) {
      if (!within(entry.at)) continue;
      if (entry.kind === "post" && asksInWords([entry])) counts.inWords += 1;
      if (entry.kind !== "card" || entry.ask !== "question" || entry.terminal) continue;
      counts.asked += 1;
      if (entry.questions) counts.withChoices += 1;
      const answer = answers.get(entry.card);
      if (!answer) continue;
      if (!answer.text && !answer.files?.length) { counts.closed += 1; continue; }
      counts[answer.pressed ? "pressed" : picksOf(entry.questions, answer.text) ? "named" : "written"] += 1;
      waits.push(Math.max(0, ms(answer.at) - ms(entry.at)));
    }
  }
  waits.sort((a, b) => a - b);
  return { ...counts, ...(waits.length ? { medianMs: waits[Math.floor((waits.length - 1) / 2)] } : {}) };
}

export function readProjectUsage(program: string, options: { since?: number; until?: number; fill?: boolean } = {}): ProjectUsage {
  const until = options.until ?? Date.now();
  const since = options.since ?? until - 24 * 3_600_000;
  const fill = options.fill ?? true;
  const records = [{ record: "coordinator", dir: program, title: undefined as string | undefined }, ...threadTasks(program).map((task) => {
    const title = readJSON(join(program, "tasks", task, "task.json")).title;
    return { record: task, dir: join(program, "tasks", task), title: typeof title === "string" ? title : undefined };
  })];
  const turns: UsageTurn[] = [];
  const sentByCoordinator: number[] = [];
  const read: RecordEntry[][] = [];
  for (const { record, dir, title } of records) {
    const entries = readRecord(dir);
    read.push(entries);
    if (record !== "coordinator") {
      for (const entry of entries) if (entry.kind === "message" && entry.from === "coordinator") sentByCoordinator.push(ms(entry.at));
    }
    const runs = new Map(readRuns(dir).map((run) => [run.id, run]));
    for (const turn of recordTurns(record, title, entries, runs)) {
      const at = ms(turn.at);
      if (!(at >= since && at <= until)) continue;
      // A turn its end did not measure: what the agent's files say of its time now.
      const run = runs.get(turn.run);
      if (fill && turn.endAt && !turn.usage?.read && run?.session && run.agent) {
        try {
          const read = turnUsageFromFiles(run.agent, run.session, at, ms(turn.endAt));
          if (read.read) { turn.usage = { ...read, ...(turn.usage?.cost ? { cost: turn.usage.cost } : {}) }; turn.filled = true; }
          else if (!turn.usage) turn.usage = read;
        } catch { /* left unread */ }
      }
      if (turn.usage?.model) turn.model = turn.usage.model;
      if (turn.usage?.agent && turn.agent === "unknown") turn.agent = turn.usage.agent;
      Object.assign(turn, priced(turn.usage));
      turns.push(turn);
    }
  }
  for (const turn of turns) {
    if (turn.record !== "coordinator") continue;
    const start = ms(turn.at);
    const end = turn.endAt ? ms(turn.endAt) : Infinity;
    turn.did.sent = sentByCoordinator.filter((at) => at >= start && at <= end).length;
  }
  turns.sort((a, b) => ms(a.at) - ms(b.at));
  const screenings: Screening[] = [];
  try {
    for (const line of readFileSync(join(program, "screenings.jsonl"), "utf8").split("\n")) {
      if (!line.trim()) continue;
      let value: Screening & { kind?: string };
      try { value = JSON.parse(line); } catch { continue; }
      const at = ms(value.at);
      if (value.kind !== "screen" || !(at >= since && at <= until)) continue;
      screenings.push({ at: value.at, notes: Number(value.notes) || 0, verdict: String(value.verdict ?? "none"), ...(typeof value.ms === "number" ? { ms: value.ms } : {}), ...(value.usage ? { usage: value.usage } : {}), ...priced(value.usage) });
    }
  } catch { /* none */ }
  const name = readJSON(join(program, "program.json")).name;
  return { program, ...(typeof name === "string" ? { name } : {}), since: new Date(since).toISOString(), until: new Date(until).toISOString(), turns, screenings, questions: questionsAsked(read, (at) => ms(at) >= since && ms(at) <= until) };
}

export function sumUsage(items: Array<{ usage?: TurnUsage; usd?: number; estimated?: boolean; outcome?: string; agent?: string }>): UsageSum {
  const sum: UsageSum = { turns: items.length, tokens: emptyTokens(), usd: 0, estimated: false, unpriced: 0, notRead: 0, quiet: 0, agents: [] };
  const agents = new Set<string>();
  for (const item of items) {
    const usage = item.usage;
    const name = usage?.agent ?? item.agent;
    if (name) agents.add(usage?.model ? `${name} ${usage.model}` : name);
    if (item.outcome === "quiet") sum.quiet += 1;
    if (!usage?.read) { sum.notRead += 1; continue; }
    addTokens(sum.tokens, usage.tokens);
    if (item.usd !== undefined) { sum.usd += item.usd; if (item.estimated) sum.estimated = true; }
    else if (tokenTotal(usage.tokens) > 0) sum.unpriced += 1;
    if (typeof usage.credits === "number") sum.credits = (sum.credits ?? 0) + usage.credits;
    if (usage.spend?.unit === "AIU") sum.aiu = (sum.aiu ?? 0) + usage.spend.amount;
    if (usage.limit && (!sum.limit || usage.limit.usedPct > sum.limit.usedPct)) sum.limit = usage.limit;
  }
  sum.agents = [...agents].sort();
  return sum;
}

export interface UsageReport {
  program: string;
  name?: string;
  since: string;
  until: string;
  records: Array<{ record: string; title?: string } & UsageSum>;
  screener?: UsageSum & { woke: number; held: number };
  total: UsageSum;
  coordinatorByCause: Array<{ cause: string; name: string } & UsageSum>;
  days: Array<{ day: string; coordinator: UsageSum; threads: UsageSum; screener: UsageSum; notRead: string[] }>;
  questions: QuestionsAsked;
  turns?: UsageTurn[];
}

/** The report: per record, the coordinator's turns by cause, and per day. */
export function usageReport(usage: ProjectUsage, options: { turns?: boolean } = {}): UsageReport {
  const byRecord = new Map<string, UsageTurn[]>();
  for (const turn of usage.turns) byRecord.set(turn.record, [...(byRecord.get(turn.record) ?? []), turn]);
  const records = [...byRecord.entries()]
    .sort(([a], [b]) => (a === "coordinator" ? -1 : b === "coordinator" ? 1 : a.localeCompare(b)))
    .map(([record, turns]) => ({ record, ...(turns[0].title ? { title: turns[0].title } : {}), ...sumUsage(turns) }));
  const screener = usage.screenings.length
    ? { ...sumUsage(usage.screenings), woke: usage.screenings.filter((line) => line.verdict === "wake").length, held: usage.screenings.filter((line) => line.verdict === "hold").length }
    : undefined;
  const total = sumUsage([...usage.turns, ...usage.screenings]);
  const coordinator = usage.turns.filter((turn) => turn.record === "coordinator");
  const causes = [...new Set(coordinator.map((turn) => turn.cause))];
  const order = [...Object.keys(CAUSE_NAMES), "unknown"];
  const coordinatorByCause = causes
    .sort((a, b) => order.indexOf(a) - order.indexOf(b))
    .map((cause) => ({ cause, name: CAUSE_NAMES[cause as TurnCause] ?? "from before causes were kept", ...sumUsage(coordinator.filter((turn) => turn.cause === cause)) }));
  const dayOf = (at: string) => at.slice(0, 10);
  const dayNames = [...new Set([...usage.turns.map((turn) => dayOf(turn.at)), ...usage.screenings.map((line) => dayOf(line.at))])].sort();
  const days = dayNames.map((day) => {
    const turns = usage.turns.filter((turn) => dayOf(turn.at) === day);
    const why = new Map<string, number>();
    for (const turn of turns) if (!turn.usage?.read) why.set(`${turn.agent}: ${turn.usage?.why ?? "no usage on its end"}`, (why.get(`${turn.agent}: ${turn.usage?.why ?? "no usage on its end"}`) ?? 0) + 1);
    return {
      day,
      coordinator: sumUsage(turns.filter((turn) => turn.record === "coordinator")),
      threads: sumUsage(turns.filter((turn) => turn.record !== "coordinator")),
      screener: sumUsage(usage.screenings.filter((line) => dayOf(line.at) === day)),
      notRead: [...why.entries()].map(([text, count]) => `${text} (${count})`),
    };
  });
  return {
    program: usage.program, ...(usage.name ? { name: usage.name } : {}), since: usage.since, until: usage.until,
    records, ...(screener ? { screener } : {}), total, coordinatorByCause, days, questions: usage.questions,
    ...(options.turns ? { turns: usage.turns } : {}),
  };
}

// --- text ------------------------------------------------------------------------------------

export const amount = (value: number): string => (value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${(value / 1e3).toFixed(value >= 1e4 ? 0 : 1)}k` : String(Math.round(value)));

/** Cost as the sum can say it: dollars (≈ … est. when any is an estimate), credits, AIU, limit. */
export function costText(sum: Pick<UsageSum, "usd" | "estimated" | "unpriced" | "credits" | "aiu" | "limit" | "notRead" | "turns">): string {
  const parts: string[] = [];
  if (sum.usd > 0) parts.push(sum.estimated ? `≈ $${sum.usd.toFixed(2)} est.` : `$${sum.usd.toFixed(2)}`);
  if (sum.credits !== undefined) parts.push(`${Number(sum.credits.toFixed(2))} cr`);
  if (sum.aiu !== undefined) parts.push(`${Number(sum.aiu.toFixed(2))} AIU`);
  if (sum.limit) parts.push(`${Math.round(sum.limit.usedPct)} % of ${sum.limit.window} limit`);
  if (sum.unpriced) parts.push(`${sum.unpriced} unpriced`);
  if (sum.notRead) parts.push(sum.notRead === sum.turns ? "not read" : `${sum.notRead} not read`);
  return parts.join(" · ");
}

function table(rows: string[][]): string[] {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length)));
  return rows.map((row) => row.map((cell, column) => (column === 0 || column === row.length - 1 ? (cell ?? "").padEnd(column === row.length - 1 ? 0 : widths[column]) : (cell ?? "").padStart(widths[column]))).join("  ").trimEnd());
}

const numbers = (sum: UsageSum) => [String(sum.turns), amount(sum.tokens.input), amount(sum.tokens.cachedRead), amount(sum.tokens.cacheWrite), amount(sum.tokens.output), costText(sum)];

const did = (turn: UsageTurn): string => {
  const parts: string[] = [];
  if (turn.did.sent) parts.push(`sent ${turn.did.sent}`);
  if (turn.did.started) parts.push(`started ${turn.did.started}`);
  if (turn.did.posted) parts.push(turn.did.posted > 1 ? `posted ${turn.did.posted}` : "posted");
  if (turn.did.asked) parts.push("asked");
  if (turn.outcome && turn.outcome !== "ok") parts.push(turn.outcome);
  return parts.join(", ") || (turn.endAt ? "–" : "running");
};

export function formatUsageReport(report: UsageReport): string {
  const local = (at: string) => new Date(at).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
  const out = [`${report.name ?? report.program} · ${local(report.since)} – ${local(report.until)}`, ""];
  if (report.records.length === 0 && !report.screener) return [...out, "No turns in this time."].join("\n");
  out.push(...table([
    ["record", "turns", "input", "cached", "write", "output", "cost"],
    ...report.records.map((row) => [row.record === "coordinator" ? `coordinator (${row.agents.join(", ") || "?"})` : `  ${row.title ? `${row.title} [${row.record}]` : row.record} (${row.agents.join(", ") || "?"})`, ...numbers(row)]),
    ...(report.screener ? [[`note screener (${report.screener.agents.join(", ")}; woke ${report.screener.woke}, held ${report.screener.held})`, ...numbers(report.screener)]] : []),
    ["total", ...numbers(report.total)],
  ]));
  if (report.coordinatorByCause.length) {
    out.push("", "Coordinator turns by cause");
    out.push(...table([
      ["cause", "turns", "input", "cached", "write", "output", "cost", ""],
      ...report.coordinatorByCause.map((row) => [row.name, ...numbers(row), row.quiet ? `${row.quiet} ended quiet` : ""]),
    ]).map((line) => `  ${line}`));
  }
  const { questions } = report;
  if (questions.asked || questions.inWords) {
    const minutes = questions.medianMs === undefined ? "" : `; half were answered within ${Math.max(1, Math.round(questions.medianMs / 60_000))} min`;
    out.push("", "Questions to you",
      `  ${questions.asked} asked as a question, ${questions.withChoices} of them with answers to press; ${questions.inWords} posts asked in words`,
      `  ${questions.pressed} answered by a press, ${questions.named} by naming an answer, ${questions.written} in other words, ${questions.closed} closed unanswered${minutes}`);
  }
  if (report.turns) {
    out.push("", "Turns");
    out.push(...table([
      ["time", "record", "agent", "cause", "s", "in", "cached", "out", "cost", "did"],
      ...report.turns.map((turn) => {
        const tokens = turn.usage?.tokens;
        const sum = sumUsage([turn]);
        return [
          local(turn.at), turn.record, `${turn.agent}${turn.model ? ` ${turn.model}` : ""}`, CAUSE_NAMES[turn.cause as TurnCause] ?? turn.cause,
          turn.ms !== undefined ? (turn.ms / 1000).toFixed(0) : "", tokens ? amount(tokens.input) : "", tokens ? amount(tokens.cachedRead) : "", tokens ? amount(tokens.output) : "",
          turn.usage?.read ? `${costText(sum)}${turn.usage.costWith ? " with the compaction before it" : ""}` : `not read: ${turn.usage?.why ?? "no usage on its end"}`, did(turn),
        ];
      }),
    ]).map((line) => `  ${line}`));
  }
  out.push("", "Input is read at full price, cached at a tenth or less. Dollars are the agent's own where it says them, else list price (est.); credits, AIU and limits as the agent says them.");
  return out.join("\n");
}

/** `--by day`: one row per day. */
export function formatUsageDays(report: UsageReport): string {
  return [
    `${report.name ?? report.program}, by day`,
    "",
    ...table([
      ["day", "turns", "coordinator", "threads", "screener", "not read"],
      ...report.days.map((day) => [
        day.day, String(day.coordinator.turns + day.threads.turns),
        costText(day.coordinator) || amount(tokenTotal(day.coordinator.tokens)), costText(day.threads) || amount(tokenTotal(day.threads.tokens)),
        day.screener.turns ? costText(day.screener) || `${day.screener.turns}` : "–",
        day.notRead.join("; ") || "–",
      ]),
    ]),
  ].join("\n");
}

/** `agents project usage --program <dir> [--since 1d] [--turns] [--by day] [--json]`. */
export async function runProjectUsage(words: string[]): Promise<void> {
  const value = (name: string) => { const at = words.indexOf(name); return at >= 0 ? words[at + 1] : undefined; };
  const program = value("--program");
  if (!program) { console.error("agents project usage needs --program <dir>"); process.exit(64); }
  const { resolve } = await import("node:path");
  let since: number;
  try { since = parseSince(value("--since")); } catch (error) { console.error((error as Error).message); process.exit(64); }
  const by = value("--by");
  if (by && by !== "day" && by !== "record") { console.error("--by takes day or record"); process.exit(64); }
  const report = usageReport(readProjectUsage(resolve(program), { since }), { turns: words.includes("--turns") });
  if (words.includes("--json") || !process.stdout.isTTY) console.log(JSON.stringify(report, null, 2));
  else console.log(by === "day" ? formatUsageDays(report) : formatUsageReport(report));
}
