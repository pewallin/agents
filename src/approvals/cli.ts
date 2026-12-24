// `agents approve [<project>]` (docs/approvals.md): answers what this computer's agents ask leave to do,
// at a terminal of it, also one signed in to over SSH. A yes takes the computer's password: an agent
// can open a terminal too. `agents allowed` shows what it always allows, and takes it back.
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { projectAgent } from "../app-control/project-agent.js";
import { listProjects } from "../app-control/project-list.js";
import { programName } from "../app-control/program.js";
import { fail } from "../app-control/output.js";
import { firstLineOfStdin, requireUserAct } from "../app-control/user-act.js";
import { allAllowed, allowedText, alwaysAllow, forget, rootsList, ruleHash } from "./always.js";
import { ruleWords } from "./always-rule.js";
import { cannotProve, forgetAsRoot, prove, requestHash } from "./proof.js";
import { copiesFolder, keptElsewhere, saysNo, thisComputer, whereToAllow } from "./rule.js";
import { answer, line, shown, stillWaits, waitingApprovals, type Waiting } from "./waiting.js";

const USAGE = `Usage: agents approve [<project>]
       agents approve --json      what waits, for an app
       agents approve --answer    one answer from an app, on stdin

Asks you about each thing this computer's agents wait to be allowed. A yes takes this
computer's password, or a finger on a Mac that asks for one with sudo.`;

/** An app's answer, in the shape every command it runs answers in (output.ts): `{ok, result}`, else fail(). */
const told = (result: Record<string, unknown> = {}) => console.log(JSON.stringify({ ok: true, result }));

const stop = (message: string): never => { console.error(message); process.exit(64); };

/** What a terminal offers: yes to this one, always where it says what that covers, and no. */
export function offered(waiting: Waiting): string[] {
  return waiting.options.filter((option) => !isAlways(waiting, option) || waiting.card.rule);
}

const isAlways = ({ card, options }: Waiting, option: string): boolean => card.kinds?.[options.indexOf(option)] === "allow_always";

/** The projects of this computer, and its copies of those kept on another one. */
function projectsHere(): Array<{ name: string; program: string }> {
  let copies: string[] = [];
  try { copies = fs.readdirSync(copiesFolder()).map((each) => path.join(copiesFolder(), each)); } catch { /* none */ }
  return [...listProjects().map(({ name, program }) => ({ name, program })), ...copies.map((program) => ({ name: programName(program), program }))];
}

export async function runApprove(words: string[]): Promise<void> {
  const app = words.length === 1 && ["--json", "--answer"].includes(words[0]) ? words[0] : undefined;
  if (app) words = [];
  if (words.length > 1 || words[0]?.startsWith("-")) { if (["--help", "-h"].includes(words[0])) { console.log(USAGE); return; } stop(USAGE); }
  if (projectAgent()) stop("A project's agent approves nothing, its own requests or another's. Ask the user.");
  if (!app && (!process.stdin.isTTY || !process.stdout.isTTY)) stop("agents approve asks you at a terminal. Over SSH: ssh -t <computer> agents approve");
  const all = projectsHere();
  const projects = words[0] ? all.filter(({ name, program }) => name === words[0] || path.basename(program) === words[0]) : all;
  if (words[0] && !projects.length) stop(`No project here is called ${words[0]}.`);
  const waits = projects.flatMap(({ name, program }) => waitingApprovals(program).map((waiting) => ({ name, program, waiting })));
  if (app === "--answer") return answerGiven(waits);
  if (app) {
    const reason = waits.length ? cannotProve() : undefined;
    told({ waiting: waits.map(({ name, program, waiting }) => listed(program, name, waiting, reason)) });
    return;
  }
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
    const rule = ruleGiven(waiting, option);
    if (rule) console.log(`From now on, in ${line(name)} on this computer: ${shown(ruleWords(rule))}`);
    const came = give(program, waiting, option);
    console.log(came === "gone" ? "It no longer waits." : came === "unproven" ? "Not allowed: the password was not given. Left waiting." : `${line(option)}: told its agent.`);
  }
}

/** What an option would always allow from then on. */
const ruleGiven = (waiting: Waiting, option: string) => (isAlways(waiting, option) ? waiting.card.rule : undefined);

/** Gives one answer. A yes is proven first, at this terminal or with the password an app asked for;
 *  one that was not leaves the request waiting. */
function give(program: string, waiting: Waiting, option: string, password?: string): "told" | "gone" | "unproven" {
  if (!stillWaits(program, waiting)) return "gone";
  if (!saysNo(waiting.card, option)) {
    const rule = ruleGiven(waiting, option);
    // For a project kept elsewhere only root's list counts; the user's own is its host's to write.
    const always = rule && keptElsewhere(program) ? { folder: rootsList(), hash: ruleHash(program, rule), text: allowedText(program, rule) } : undefined;
    if (!prove(requestHash(program, waiting.card, option), { always, password })) return "unproven";
  }
  return answer(program, waiting, option) ? "told" : "gone";
}

/** What an app shows and answers for this computer, one it is on or reaches over SSH (`agents approve --json`):
 *  each request whole, as the terminal shows it. `ask` names exactly what was shown, for the answer. */
export function listed(program: string, name: string, waiting: Waiting, onlyNo: string | undefined) {
  const { card, task, title, question, detail } = waiting;
  return {
    ask: askOf(program, waiting), card: card.card, program, name, ...(task ? { task } : {}), title, question, detail, at: card.at,
    ...((card.tool as { cut?: boolean } | undefined)?.cut ? { cut: true } : {}),
    ...(keptElsewhere(program) ? { keptElsewhere: true } : {}),
    options: offered(waiting).filter((option) => !onlyNo || saysNo(card, option)).map((option) => {
      const rule = ruleGiven(waiting, option);
      return { name: option, ...(saysNo(card, option) ? { no: true } : {}), ...(rule ? { always: shown(ruleWords(rule)) } : {}) };
    }),
    ...(onlyNo ? { onlyNo } : {}),
  };
}
const askOf = (program: string, waiting: Waiting): string => requestHash(program, waiting.card, "");

/** `agents approve --answer`: one answer an app gives, `{ask, option, password?}` on a line of stdin. A yes takes the
 *  password here as at a terminal: whoever runs this may be an agent. */
async function answerGiven(waits: Array<{ program: string; waiting: Waiting }>): Promise<void> {
  let said: { ask?: unknown; option?: unknown; password?: unknown } = {};
  try { said = JSON.parse(await firstLineOfStdin()) ?? {}; } catch { /* refused below */ }
  const found = waits.find(({ program, waiting }) => askOf(program, waiting) === said.ask);
  if (!found) fail(4, "gone", "It no longer waits, or it is not what you were shown.");
  const option = offered(found.waiting).find((each) => each === said.option);
  if (option === undefined) return fail(2, "invalidArguments", "It has no such answer.");
  if (!saysNo(found.waiting.card, option)) {
    const onlyNo = cannotProve();
    if (onlyNo) fail(2, "onlyNo", onlyNo);
    if (typeof said.password !== "string") fail(2, "passwordNeeded", `A yes takes the password of ${thisComputer()}.`);
  }
  const came = give(found.program, found.waiting, option, typeof said.password === "string" ? said.password : undefined);
  if (came === "gone") fail(4, "gone", "It no longer waits.");
  if (came === "unproven") fail(2, "passwordRefused", `${thisComputer()} did not take that password. Nothing was allowed.`);
  told();
}

const ALLOWED = `Usage: agents allowed [--json]
       agents allowed forget <number or id>... [--json] [--password]   (an app's: the password on stdin)
       agents allowed add --app <command> --in <folder>   (the app, when you say so there)

What you always allow agents to do on this computer, one list for all of them, and how to take it back.`;

export async function runAllowed(words: string[]): Promise<void> {
  // With the project's name as it is now.
  const list = allAllowed().map((each) => ({ ...each, words: ruleWords(each.rule), ...(fs.existsSync(path.join(each.scope, "program.json")) ? { name: programName(each.scope) } : {}) }));
  if (words[0] === "add") {
    const [, app, command, within, scope] = words;
    if (words.length !== 5 || app !== "--app" || !/^[\w.-]+$/.test(command) || within !== "--in" || !scope) stop(ALLOWED);
    // The app vouches that the user pressed it (user-act.ts); whoever has a project alone gives no yes.
    if (await requireUserAct() !== "computer") fail(2, "approveThere", whereToAllow(thisComputer()));
    alwaysAllow(scope, { kind: "app", value: command });
    told();
    return;
  }
  if (words[0] === "forget" && words.length > 1) {
    if (projectAgent()) stop("What is always allowed is the user's to change.");
    const json = words.includes("--json");
    // An app asked for the password, and gives it on stdin.
    const password = words.includes("--password") ? await firstLineOfStdin() : undefined;
    words = words.filter((word) => !["--json", "--password"].includes(word));
    // Found before any goes: the numbers are those of the list as it was shown.
    const chosen = words.slice(1).map((word) => list.find(({ id }, index) => String(index + 1) === word || (word.length >= 8 && id.startsWith(word))) ?? (json ? fail(4, "gone", `Nothing on the list is ${word}.`) : stop(`Nothing on the list is ${word}.`)));
    const kept: string[] = [];
    for (const each of new Set(chosen)) {
      if (!each) continue;
      if (each.roots && !forgetAsRoot(each.id, rootsList(), { password })) { kept.push(line(ruleWords(each.rule))); continue; }
      if (!each.roots) forget(each.id);
      if (!json) console.log(`Asked about again: ${line(ruleWords(each.rule))}`);
    }
    const why = `Still allowed: ${kept.join("; ")}. It takes this computer's password.`;
    if (json) { if (kept.length) fail(2, "passwordRefused", why); told(); }
    else if (kept.length) { console.error(why); process.exitCode = 1; }
    return;
  }
  if (words.length === 1 && words[0] === "--json") { told({ allowed: list }); return; }
  if (words.length) { if (["--help", "-h"].includes(words[0])) { console.log(ALLOWED); return; } stop(ALLOWED); }
  if (!list.length) { console.log("Nothing is always allowed here. Agents ask you as their level says."); return; }
  console.log(list.map(({ rule, scope, name, at, roots }, index) => `${String(index + 1).padStart(3)}  ${line(ruleWords(rule))}\n     in ${line(name ?? scope)}, since ${String(at).slice(0, 10)}${roots ? ", with your password" : ""}`).join("\n"));
  console.log("\nTo be asked again: agents allowed forget <number>");
}
