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
import { Clients } from "../hub/clients.js";
import { allAllowed, alwaysAllow, forget, rootsList } from "./always.js";
import { ruleWords } from "./always-rule.js";
import { allow, askOf, give, gone, offered, ruleGiven, type Refusal } from "./give.js";
import { asksAlways, cannotProve, forgetAsRoot, setAsksAlways } from "./proof.js";
import { copiesFolder, keptElsewhere, saysNo, takesPassword, thisComputer, whereToAllow } from "./rule.js";
import { line, shown } from "./shown.js";
import { waitingApprovals, type Waiting } from "./waiting.js";

const USAGE = `Usage: agents approve [<project>]
       agents approve --json      what waits, for an app
       agents approve --answer    one answer from an app, on stdin
       agents approve --ask-always [on|off] [--json] [--password]   (an app's: the password on stdin)

Asks you about each thing this computer's agents wait to be allowed. A yes takes this
computer's password, or a finger on a Mac that asks for one with sudo.

--ask-always on: a yes to an agent of any project here takes the password in the app too, not
only for projects kept on another computer. Both on and off take the password.`;

/** An app's answer, in the shape every command it runs answers in (output.ts): `{ok, result}`, else fail(). */
const told = (result: Record<string, unknown> = {}) => console.log(JSON.stringify({ ok: true, result }));

const refused = ({ code, message, asks }: Refusal): never => fail(code === "gone" ? 4 : 2, code, message, asks && { asks });

const stop = (message: string): never => { console.error(message); process.exit(64); };

/** `agents approve --ask-always`: whether a yes takes the password in every project here, and the change of it. */
async function askAlways(words: string[]): Promise<void> {
  const json = words.includes("--json");
  const given = words.includes("--password");
  const [to, ...more] = words.filter((word) => !["--json", "--password"].includes(word));
  if (more.length || (to !== undefined && !["on", "off"].includes(to))) stop(USAGE);
  const refuse = (refusal: Refusal): never => json ? refused(refusal) : stop(refusal.message);
  if (to !== undefined && (to === "on") !== asksAlways()) {
    if (projectAgent()) stop("What takes the password is the user's to change.");
    const onlyNo = cannotProve();
    if (onlyNo) refuse({ code: "onlyNo", message: onlyNo });
    if (json && !given) refuse({ code: "passwordNeeded", message: `It takes the password of ${thisComputer()}.` });
    if (!setAsksAlways(to === "on", { password: given ? await firstLineOfStdin() : undefined })) refuse({ code: "passwordRefused", message: `${thisComputer()} did not take that password. Nothing was changed.` });
    // A device has no way to give the password: those that could approve only reply from now on.
    if (to === "on") new Clients().onlyReply();
  }
  const on = asksAlways();
  if (json) { told({ askAlways: on, ...(on ? {} : ((why) => (why ? { cannot: why } : {}))(cannotProve())) }); return; }
  console.log(on ? "Every yes to an agent of a project here takes this computer's password." : "A yes takes this computer's password for projects kept on another computer, and in agents approve.");
}

/** The projects of this computer, and its copies of those kept on another one. */
function projectsHere(): Array<{ name: string; program: string }> {
  let copies: string[] = [];
  try { copies = fs.readdirSync(copiesFolder()).map((each) => path.join(copiesFolder(), each)); } catch { /* none */ }
  return [...listProjects().map(({ name, program }) => ({ name, program })), ...copies.map((program) => ({ name: programName(program), program }))];
}

export async function runApprove(words: string[]): Promise<void> {
  if (words[0] === "--ask-always") return askAlways(words.slice(1));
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

/** `agents approve --answer`: one answer an app gives, `{ask, option, password?}` on a line of stdin. A yes takes the
 *  password here as at a terminal: whoever runs this may be an agent. */
async function answerGiven(waits: Array<{ program: string; waiting: Waiting }>): Promise<void> {
  let said: { ask?: unknown; option?: unknown; password?: unknown } = {};
  try { said = JSON.parse(await firstLineOfStdin()) ?? {}; } catch { /* refused below */ }
  const found = waits.find(({ program, waiting }) => askOf(program, waiting) === said.ask);
  if (!found) return refused(gone());
  const option = offered(found.waiting).find((each) => each === said.option);
  if (option === undefined) return fail(2, "invalidArguments", "It has no such answer.");
  const refusal = saysNo(found.waiting.card, option) ? (give(found.program, found.waiting, option) === "told" ? undefined : gone())
    : allow(found.program, found.waiting, option, typeof said.password === "string" ? said.password : undefined);
  if (refusal) refused(refusal);
  told();
}

const inProject = (scope: string): boolean => fs.existsSync(path.join(scope, "program.json"));

/** Whether what the list has counts now: where a yes takes the password only what root wrote does, which is
 *  in a project alone. The app's own commands are not an agent's to run: the app asks about those itself. */
const counts = ({ rule, scope, roots }: { rule: { kind: string }; scope: string; roots: boolean }) => roots || rule.kind === "app" || !inProject(scope) || !takesPassword(scope);

const ALLOWED = `Usage: agents allowed [--json]
       agents allowed forget <number or id>... [--json] [--password]   (an app's: the password on stdin)
       agents allowed add --app <command> --in <folder>   (the app, when you say so there)

What you always allow agents to do on this computer, one list for all of them, and how to take it back.`;

export async function runAllowed(words: string[]): Promise<void> {
  // With the project's name as it is now.
  const list = allAllowed().map((each) => ({ ...each, ...(counts(each) ? {} : { counts: false }), words: ruleWords(each.rule), ...(inProject(each.scope) ? { name: programName(each.scope) } : {}) }));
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
    const rooted = chosen.some((each) => each?.roots);
    if (json && rooted) {
      const onlyNo = cannotProve();
      if (onlyNo) fail(2, "onlyNo", onlyNo);
      if (password === undefined) fail(2, "passwordNeeded", `It takes the password of ${thisComputer()}.`);
    }
    const kept: string[] = [];
    for (const each of new Set(chosen)) {
      if (!each) continue;
      if (each.roots && !forgetAsRoot(each.id, rootsList(), { password })) { kept.push(line(ruleWords(each.rule))); continue; }
      if (!each.roots) forget(each.id);
      if (!json) console.log(`Asked about again: ${line(ruleWords(each.rule))}`);
    }
    const why = `${thisComputer()} did not take that password. Still allowed: ${kept.join("; ")}.`;
    if (json) { if (kept.length) fail(2, "passwordRefused", why); told(); }
    else if (kept.length) { console.error(why); process.exitCode = 1; }
    return;
  }
  if (words.length === 1 && words[0] === "--json") { told({ allowed: list }); return; }
  if (words.length) { if (["--help", "-h"].includes(words[0])) { console.log(ALLOWED); return; } stop(ALLOWED); }
  if (!list.length) { console.log("Nothing is always allowed here. Agents ask you as their level says."); return; }
  console.log(list.map(({ rule, scope, name, at, roots, counts = true }, index) => `${String(index + 1).padStart(3)}  ${line(ruleWords(rule))}\n     in ${line(name ?? scope)}, since ${String(at).slice(0, 10)}${roots ? ", with your password" : counts ? "" : ". Asked again while every yes takes the password"}`).join("\n"));
  console.log("\nTo be asked again: agents allowed forget <number>");
}
