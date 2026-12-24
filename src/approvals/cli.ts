// `agents approve [<project>]` (docs/approvals.md): answers what this computer's agents ask leave to do,
// at a terminal of it, also one signed in to over SSH. A yes takes the computer's password: an agent
// can open a terminal too.
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { projectAgent } from "../app-control/project-agent.js";
import { listProjects } from "../app-control/project-list.js";
import { programName } from "../app-control/program.js";
import { cannotProve, prove, requestHash } from "./proof.js";
import { copiesFolder, saysNo } from "./rule.js";
import { answer, line, stillWaits, waitingApprovals, type Waiting } from "./waiting.js";

const USAGE = `Usage: agents approve [<project>]

Asks you about each thing this computer's agents wait to be allowed. A yes takes this
computer's password, or a finger on a Mac that asks for one with sudo.`;

const stop = (message: string): never => { console.error(message); process.exit(64); };

/** What a terminal offers: yes to this one, and no. A yes that lasts would be a rule of the agent's own. */
export function offered(waiting: Waiting): string[] {
  return waiting.options.filter((option, index) => saysNo(waiting.card, option) || waiting.card.kinds?.[index] !== "allow_always");
}

/** The projects of this computer, and its copies of those kept on another one. */
function projectsHere(): Array<{ name: string; program: string }> {
  let copies: string[] = [];
  try { copies = fs.readdirSync(copiesFolder()).map((each) => path.join(copiesFolder(), each)); } catch { /* none */ }
  return [...listProjects().map(({ name, program }) => ({ name, program })), ...copies.map((program) => ({ name: programName(program), program }))];
}

export async function runApprove(words: string[]): Promise<void> {
  if (words.length > 1 || words[0]?.startsWith("-")) { if (["--help", "-h"].includes(words[0])) { console.log(USAGE); return; } stop(USAGE); }
  if (projectAgent()) stop("A project's agent approves nothing, its own requests or another's. Ask the user.");
  if (!process.stdin.isTTY || !process.stdout.isTTY) stop("agents approve asks you at a terminal. Over SSH: ssh -t <computer> agents approve");
  const all = projectsHere();
  const projects = words[0] ? all.filter(({ name, program }) => name === words[0] || path.basename(program) === words[0]) : all;
  if (words[0] && !projects.length) stop(`No project here is called ${words[0]}.`);
  const waits = projects.flatMap(({ name, program }) => waitingApprovals(program).map((waiting) => ({ name, program, waiting })));
  if (!waits.length) { console.log("Nothing waits for your approval here."); return; }
  const onlyNo = cannotProve();
  if (onlyNo) console.log(`You can only say no here. ${onlyNo}`);
  for (const { name, program, waiting } of waits) {
    const options = onlyNo ? offered(waiting).filter((option) => saysNo(waiting.card, option)) : offered(waiting);
    const cut = (waiting.card.tool as { cut?: boolean } | undefined)?.cut ? "\nNot all of it is shown: it was too long to keep.\n" : "";
    console.log(`\n${line(name)}: ${waiting.title}\n${waiting.question}\n${waiting.detail ? `\n${waiting.detail.replace(/^/gm, "    ")}\n` : ""}${cut}\n${options.map((option, index) => `  ${index + 1}  ${line(option)}`).join("\n")}`);
    // One of its own each time: sudo reads the same terminal in between.
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    const said = (await terminal.question(`${options.length > 1 ? `1-${options.length}` : "1"}, or Enter to leave it waiting: `)).trim();
    terminal.close();
    const option = /^\d+$/.test(said) ? options[Number(said) - 1] : undefined;
    if (option === undefined) { console.log("Left waiting."); continue; }
    if (!saysNo(waiting.card, option)) {
      if (!stillWaits(program, waiting)) { console.log("It no longer waits."); continue; }
      if (!prove(requestHash(program, waiting.card, option))) { console.log("Not allowed: the password was not given. Left waiting."); continue; }
    }
    console.log(answer(program, waiting, option) ? `${line(option)}: told its agent.` : "It no longer waits.");
  }
}
