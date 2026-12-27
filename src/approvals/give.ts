// Giving an answer that takes the computer's password (docs/approvals.md): from `agents approve` at a
// terminal, from an app (cli.ts), and from a project's page where a yes takes it (record-send.ts).
import fs from "node:fs";
import { allAllowed, allowedText, forget, rootsList, ruleHash } from "./always.js";
import { ruleWords } from "./always-rule.js";
import { cannotProve, forgetAsRoot, prove, requestHash } from "./proof.js";
import { saysNo, takesPassword, thisComputer } from "./rule.js";
import { shown } from "./shown.js";
import { answer, stillWaits, type Waiting } from "./waiting.js";

const isAlways = ({ card, options }: Waiting, option: string): boolean => card.kinds?.[options.indexOf(option)] === "allow_always";

/** What a terminal offers: yes to this one, always where it says what that covers, and no. */
export function offered(waiting: Waiting): string[] {
  return waiting.options.filter((option) => !isAlways(waiting, option) || waiting.card.rule);
}

/** What an option would always allow from then on. */
export const ruleGiven = (waiting: Waiting, option: string) => (isAlways(waiting, option) ? waiting.card.rule : undefined);

/** The name of exactly what was shown, for the answer to say what it answers. */
export const askOf = (program: string, waiting: Waiting): string => requestHash(program, waiting.card, "");

/** Gives one answer. A yes is proven first, at this terminal or with the password an app asked for;
 *  one that was not leaves the request waiting. */
export function give(program: string, waiting: Waiting, option: string, password?: string, cid?: string): "told" | "gone" | "unproven" {
  if (!stillWaits(program, waiting)) return "gone";
  if (!saysNo(waiting.card, option)) {
    const rule = ruleGiven(waiting, option);
    // Where a yes takes the password only root's list counts; the user's own is its host's to write.
    const always = rule && takesPassword(program) ? { folder: rootsList(), hash: ruleHash(program, rule), text: allowedText(program, rule) } : undefined;
    if (!prove(requestHash(program, waiting.card, option), { always, password })) return "unproven";
  }
  return answer(program, waiting, option, cid) ? "told" : "gone";
}

/** What an app shows beside its password field: what the yes allows, whole. `ask` names it, and comes back with the password. */
export interface Asks { /** What the password is for, where it is not a yes. */ about?: "forget"; ask: string; computer: string; title: string; question: string; detail: string; always?: string }
export interface Refusal { code: "gone" | "onlyNo" | "passwordNeeded" | "passwordRefused"; message: string; asks?: Asks }

/** Whether a yes can be proven with what came with it; what is wrong otherwise. */
export function passwordMissing(password: string | undefined, asks: Omit<Asks, "computer">): Refusal | undefined {
  const onlyNo = cannotProve();
  if (onlyNo) return { code: "onlyNo", message: onlyNo };
  return password === undefined ? { code: "passwordNeeded", message: `It takes the password of ${thisComputer()}.`, asks: { ...asks, computer: thisComputer() } } : undefined;
}
export const passwordRefused = (): Refusal => ({ code: "passwordRefused", message: `${thisComputer()} did not take that password. Nothing was allowed.` });
export const gone = (): Refusal => ({ code: "gone", message: "It no longer waits, or it is not what you were shown." });

/** An app's yes, with the password it asked for; why not when it was not given. */
export function allow(program: string, waiting: Waiting, option: string, password: string | undefined, cid?: string): Refusal | undefined {
  const rule = ruleGiven(waiting, option);
  const missing = passwordMissing(password, { ask: askOf(program, waiting), title: waiting.title, question: waiting.question, detail: waiting.detail, ...(rule ? { always: shown(ruleWords(rule)) } : {}) });
  if (missing) return missing;
  const came = give(program, waiting, option, password, cid);
  return came === "gone" ? gone() : came === "unproven" ? passwordRefused() : undefined;
}

/** Takes back something always allowed in `scope`, from its Approvals menu: the password where root wrote it. */
export function takeBack(scope: string, id: string, { password, ask }: { password?: string; ask?: string } = {}): Refusal | undefined {
  const place = fs.realpathSync(scope);
  const kept = allAllowed().filter((each) => each.id === id && each.rule.kind !== "app" && each.scope === place);
  const found = kept.find((each) => each.roots) ?? kept[0];
  // Gone already is what was asked for.
  if (!found) return undefined;
  if (!found.roots) { forget(id); return undefined; }
  if (password !== undefined && ask !== id) return gone();
  const words = shown(ruleWords(found.rule));
  const missing = passwordMissing(password, { about: "forget", ask: id, title: "Ask again before this?", question: words, detail: "" });
  if (missing) return missing;
  if (forgetAsRoot(id, rootsList(), { password })) { if (kept.length > 1) forget(id); return undefined; }
  return { code: "passwordRefused", message: `${thisComputer()} did not take that password. Still allowed: ${words}` };
}
