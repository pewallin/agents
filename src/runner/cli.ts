// `agents runner …` (docs/runner.md): this computer runs agents for a project kept on another of the
// user's computers. Experimental, and off: nothing here runs unless the user starts it, and it stops
// with the command. It opens no port: it dials out to the other computer's hub (src/hub).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { approvalLevels } from "../app-control/agent-settings.js";
import { ensureSharedCLI, sharedCLIPath } from "../app-control/briefs.js";
import { projectAgent } from "../app-control/project-agent.js";
import { keepAgentsBesideApp } from "../app-control/record-watch.js";
import { writeFileAtomic } from "../app-control/program.js";
import { processIdentity } from "../app-control/watch.js";
import { dialled, privateWay } from "../hub/address.js";
import { getAgentsHome } from "../paths.js";
import { Connection, fetchFile, KeyRefused, type HubAddress } from "./connection.js";
import { waitingApprovals } from "../approvals/waiting.js";
import { allowedText, rootsList, ruleHash } from "../approvals/always.js";
import type { Rule } from "../approvals/always-rule.js";
import { allowAsRoot, cannotProve } from "../approvals/proof.js";
import { copiesFolder } from "../approvals/rule.js";
import { WorkingCopy, type RunnerChoice } from "./copy.js";
import { pageBundleRoot } from "../record-host/loopback.js";
import { freshWord, proofOf, sameProof, signer } from "./proof.js";

const USAGE = `Usage: agents runner <command>   (experimental)

  agents runner join '<link>' --folder <dir>   takes work for a project kept on another computer; its agents
                        work in that folder here (your checkout). The link comes from
                        \`agents hub link --runner --project <name>\` there
      --agent "<command>"     how this computer starts the agent of that name
      --approvals <level>     what its agents may do here without asking (as the agent asks by itself without it)
      --allow "<command>"     one exact command its agents may always run here without asking, such as "npm test";
                              again for each. \`agents allowed\` shows them
  agents runner start [<project>]   connects and runs what it is given, until it is stopped (Ctrl-C)
  agents runner list                the projects this computer has joined
  agents runner leave <project>     forgets its key; what its threads did stays in ${"`runner/projects`"}

What its agents ask leave to do here you allow here, with this computer's password: \`agents approve\`,
also over SSH. The project's pages can only refuse it.

A project's coordinator starts a thread here with \`agents spawn --on <this computer's name>\`. What it
and the project's pages say to that thread goes to an agent that can do here what your agents can.`;

const KEEP_MS = 10_000;

/** What this computer remembers of a project it joined. */
interface Joined extends HubAddress, RunnerChoice { id: string; project: string; name: string; folder: string; program: string }

const readText = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
const runnerFolder = () => path.join(getAgentsHome(), "runner");
const joinedFile = (id: string) => path.join(runnerFolder(), `${id}.json`);

function stop(message: string): never {
  console.error(message);
  process.exit(64);
}

function joined(): Joined[] {
  let names: string[] = [];
  try { names = fs.readdirSync(runnerFolder()).filter((name) => name.endsWith(".json")); } catch { return []; }
  return names.sort().flatMap((name) => { try { return [JSON.parse(fs.readFileSync(path.join(runnerFolder(), name), "utf8")) as Joined]; } catch { return []; } });
}

function named(word: string | undefined): Joined[] {
  const all = joined();
  if (!word) return all;
  const found = all.filter((each) => each.id === word || each.project === word);
  if (!found.length) stop(`This computer has not joined ${word}.${all.length ? ` It has joined ${all.map((each) => each.project).join(", ")}.` : ""}`);
  return found;
}

async function join(words: string[]): Promise<void> {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  const allow: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    if (!words[index].startsWith("--")) { rest.push(words[index]); continue; }
    const value = words[index + 1];
    if (!["--folder", "--agent", "--approvals", "--allow"].includes(words[index]) || !value?.trim()) stop(`${words[index]}: not understood.\n\n${USAGE}`);
    if (words[index] === "--allow") allow.push(value);
    else flags[words[index].slice(2)] = value;
    index += 1;
  }
  const link = /^(https?:\/\/[^/#]+)\/?.*#runner=([\w.-]+)$/.exec(rest[0] ?? "");
  if (!link || rest.length > 1) stop("Give the link that `agents hub link --runner --project <name>` printed, in quotes.");
  if (!flags.folder) stop("Say where the project's agents work here: --folder <dir>.");
  const folder = path.resolve(flags.folder);
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) stop(`No folder ${folder}.`);
  if (flags.approvals) {
    const levels = approvalLevels(flags.agent ?? "").map((level) => level.value);
    if (!flags.agent) stop("--approvals goes with --agent: each agent has its own levels.");
    if (!levels.includes(flags.approvals)) stop(levels.length ? `--approvals is ${levels.join(", ")} for ${flags.agent}.` : `${flags.agent} has no approval levels.`);
  }
  const [, hub, invitation] = link;
  // Who answers at the hub's address has this computer's agents do what it says.
  if (!privateWay(new URL(hub))) stop(`${hub} is reached unencrypted, over a network others may be on: whoever answers there could put this computer's agents to work. Use the hub's tailnet address (agents hub serve --listen tailnet) or https.`);
  const to = await dialled(new URL(`${hub}/api/pair`)).catch((error: Error) => stop(`${hub} is not reached from here: ${error.message}.`));
  const { id: invited, hash } = signer(invitation);
  const word = freshWord();
  const response = await fetch(to, { method: "POST", redirect: "error", body: JSON.stringify({ invited, word, proof: proofOf(hash, "join", word) }), signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
  if (!response) stop(`Nothing answers at ${hub}. Is the hub running, and can this computer reach it?`);
  const answer = await response.json().catch(() => ({})) as { key?: string; name?: string; runner?: string; project?: string; proof?: string; message?: string };
  if (!response.ok || !answer.key || !answer.runner) stop(answer.message ?? "The hub did not take the link.");
  if (!sameProof(answer.proof, proofOf(hash, "joined", word, answer.key))) stop(`What answers at ${hub} is not the hub that made this link.`);
  // Two hubs may each have a project of this name.
  const at = `${hub}/p/${encodeURIComponent(answer.runner)}`;
  const known = joined();
  let id = answer.runner.replace(/[^\w.-]/g, "-");
  for (let count = 2; known.some((each) => each.id === id && each.at !== at); count += 1) id = `${answer.runner}-${count}`;
  const program = path.join(copiesFolder(), id);
  const entry: Joined = { id, project: answer.project ?? answer.runner, name: answer.name ?? os.hostname(), at, key: answer.key, folder, program, ...(flags.agent ? { agent: flags.agent } : {}), ...(flags.approvals ? { approvals: flags.approvals } : {}) };
  fs.mkdirSync(program, { recursive: true, mode: 0o700 });
  fs.writeFileSync(joinedFile(id), `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(joinedFile(id), 0o600);
  for (const command of allow) {
    const rule: Rule = { kind: "command", value: command };
    console.log(allowAsRoot({ folder: rootsList(), hash: ruleHash(program, rule), text: allowedText(program, rule) })
      ? `Always allowed here for ${entry.project}: ${command}` : `Not allowed, it is asked about each time: ${command}`);
  }
  console.log(`This computer is ${entry.name} for ${entry.project}. Its agents work in ${folder}. Start it with:\n\n  agents runner start\n`);
}

async function start(entries: Joined[]): Promise<void> {
  if (!entries.length) stop("This computer has joined no project: `agents runner join '<link>' --folder <dir>` first.");
  // What runs here is the user's, not the pane's it was started in.
  for (const name of ["AGENTS_APP_AGENT_UUID", "AGENTS_APP_TMUX_PANE_ID", "AGENTS_USER_ACT", "AGENTS_USER_ACT_SOCKET", "TMUX_PANE"]) delete process.env[name];
  ensureSharedCLI();
  // Two over one copy would each take the other's connection, and both write in it.
  const running = (program: string) => path.join(program, ".run", "runner.pid");
  for (const { program, project } of entries) {
    const pid = Number(readText(running(program)));
    if (pid > 0 && pid !== process.pid && processIdentity(pid)?.command.includes("runner start")) stop(`This computer runs ${project}'s threads already (process ${pid}).`);
  }
  for (const { program } of entries) writeFileAtomic(running(program), String(process.pid));
  const onlyNo = cannotProve();
  const connections = entries.map((entry) => {
    const { program, folder, project } = entry;
    fs.mkdirSync(path.join(program, "tasks"), { recursive: true, mode: 0o700 });
    const copy = new WorkingCopy({ program, folder, cli: sharedCLIPath() }, { hub: entry.at, choice: { agent: entry.agent, approvals: entry.approvals }, onlyNo: onlyNo !== undefined, fetchFile: (record, name, target, signal) => fetchFile(entry, record, name, target, signal) });
    const connection = new Connection(entry, copy, (state, why) => console.log(state === "connected"
      ? `${project}: connected as ${entry.name}.`
      : `${project}: no connection (${why}). Its threads go on here; what they say is sent when it is back.`));
    return { entry, connection };
  });
  if (onlyNo) console.log(`What its agents ask leave to do can only be refused here. ${onlyNo} What they may do without asking is said when it joins: --allow "<command>", or --agent claude --approvals <level>.`);
  if (!fs.existsSync(path.join(pageBundleRoot(), "index.html"))) console.log("This agents CLI has no pages (npm run build:web makes them), so its agents run in their terminals here: what one asks there is seen on this computer alone.");
  const said = new Set<string>();
  const sayWaiting = () => {
    for (const { program, project } of entries) {
      for (const { card, title } of waitingApprovals(program)) {
        if (said.has(card.id)) continue;
        said.add(card.id);
        console.log(`${project}: "${title}" asks for your approval. Answer on this computer: agents approve`);
      }
    }
  };
  const keep = setInterval(() => { sayWaiting(); for (const { program } of entries) void keepAgentsBesideApp(program).catch(() => { /* the next look */ }); }, KEEP_MS);
  const end = () => { for (const { connection } of connections) connection.stop(); };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, end);
  await Promise.all(connections.map(({ entry, connection }) => connection.hold().catch((error: unknown) => {
    console.error(error instanceof KeyRefused ? `${entry.project}: ${error.message} Ask for a new link, or \`agents runner leave ${entry.id}\`.` : `${entry.project}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  })));
  clearInterval(keep);
  for (const { program } of entries) if (Number(readText(running(program))) === process.pid) fs.rmSync(running(program), { force: true });
}

export async function runRunner(words: string[]): Promise<void> {
  const [command, ...rest] = words;
  if (command === "act") await (await import("./act.js")).runAct(rest[0]);
  if (command === "join" || command === "start") {
    // A runner takes work from another computer for the user: theirs to say, never an agent's.
    if (projectAgent()) stop("A project's agent does not make this computer a runner. Ask the user to run it.");
    if (command === "join") await join(rest); else await start(named(rest[0]));
    return;
  }
  if (command === "list") {
    console.log(joined().map((each) => `${each.id}  ${each.project}, as ${each.name}, in ${each.folder}, from ${new URL(each.at).host}`).join("\n") || "This computer has joined no project.");
    return;
  }
  if (command === "leave") {
    if (!rest[0]) stop("Name the project: agents runner leave <project>.");
    for (const each of named(rest[0])) {
      fs.rmSync(joinedFile(each.id), { force: true });
      console.log(`This computer no longer takes work for ${each.project}. On the computer that keeps it, take the key back with \`agents hub unlink ${JSON.stringify(each.name)}\`.`);
    }
    return;
  }
  if (command === undefined || command === "help" || command === "--help") { console.log(USAGE); return; }
  stop(USAGE);
}
