// What this computer always allows (docs/approvals.md): one list for every agent, in place of the
// rules each agent keeps of its own. A rule covers one exact command, one tool, one website or one
// file to read, in one project (or one folder, for an agent outside a project).
//
// The list is a folder with a file per rule, named by the rule's hash. Where a yes takes the
// computer's password only root writes that folder (proof.ts), so an agent cannot add to it; the
// other is the user's own.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAgentsHome } from "../paths.js";
import type { AllowedRow } from "../record-settings.js";
import { ruleRow, type Rule } from "./always-rule.js";
import { rootFolder, rootsAlone } from "./proof.js";

/** A rule as the list has it. */
export interface Allowed { rule: Rule; /** The project's folder, or the folder an agent outside a project works in. */ scope: string; at: string }

/** A folder of another computer's ("mini:/Users/…", an agent the app reaches there) is taken as it is. */
const real = (folder: string) => { if (!path.isAbsolute(folder)) return folder; try { return fs.realpathSync(folder); } catch { return path.resolve(folder); } };

export function ruleHash(scope: string, rule: Rule): string {
  return crypto.createHash("sha256").update(JSON.stringify(["always", 1, real(scope), rule.kind, rule.value, rule.with ?? null])).digest("hex");
}

/** Where the lists are: the user's own, and the one root alone writes. */
export interface Lists { own?: string; roots?: string; alone?: (file: string) => boolean }
const ownList = () => path.join(getAgentsHome(), "always-allowed");
export const rootsList = () => rootFolder("always-allowed");

const read = (file: string): Allowed | undefined => { try { return JSON.parse(fs.readFileSync(file, "utf8")) as Allowed; } catch { return undefined; } };

/** Whether this rule is on the list. `password`: a yes there takes the computer's password, so only root's counts. */
export function isAllowed(scope: string, rule: Rule, password: boolean, { own = ownList(), roots = rootsList(), alone = (file) => rootsAlone(file, 0) }: Lists = {}): boolean {
  const hash = ruleHash(scope, rule);
  return alone(path.join(roots, hash)) || (!password && fs.existsSync(path.join(own, hash)));
}

/** The rule as its file has it, wherever it is kept. */
export const allowedText = (scope: string, rule: Rule): string => JSON.stringify({ rule, scope: real(scope), at: new Date().toISOString() } satisfies Allowed);

/** Puts a rule on the user's own list. Whoever calls this has checked who says so. */
export function alwaysAllow(scope: string, rule: Rule, { own = ownList() }: Lists = {}): void {
  fs.mkdirSync(own, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(own, ruleHash(scope, rule)), allowedText(scope, rule), { mode: 0o600 });
}

/** All that is always allowed here, the newest first. `roots`: it takes the password to take it back. */
export function allAllowed({ own = ownList(), roots = rootsList(), alone = (file) => rootsAlone(file, 0) }: Lists = {}): Array<Allowed & { id: string; roots: boolean }> {
  return [own, roots].flatMap((folder) => {
    let files: string[] = [];
    try { files = fs.readdirSync(folder); } catch { /* none */ }
    return files.flatMap((id) => {
      const file = path.join(folder, id);
      const entry = folder === own || alone(file) ? read(file) : undefined;
      // One whose text is not what its name stands for says something else than it allows.
      return entry?.rule && typeof entry.scope === "string" && ruleHash(entry.scope, entry.rule) === id ? [{ ...entry, id, roots: folder === roots }] : [];
    });
  }).sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/** Takes a rule off the user's own list. */
export const forget = (id: string, { own = ownList() }: Lists = {}): void => { if (/^[0-9a-f]{64}$/.test(id)) fs.rmSync(path.join(own, id), { force: true }); };

/** What an agent may always do in one place, as the Approvals menu there lists it. The app's own
 *  commands are not among them: the app asks about those, and takes them back. `password`: a yes there
 *  takes the computer's password, so what was allowed without it is asked about again. */
export function allowedRows(scope: string, password: boolean, lists: Lists = {}): AllowedRow[] {
  const place = real(scope);
  const here = allAllowed(lists).filter((each) => each.scope === place && each.rule.kind !== "app");
  // Allowed both without the password and with it is one row, which root's list has.
  return here.filter((each) => each.roots || !here.some((other) => other.roots && other.id === each.id)).map(({ id, rule, roots }) => ruleRow(id, rule, password && !roots));
}

/** Changes whenever something is allowed or taken back: when either list was last written. */
export function listsChangedAt({ own = ownList(), roots = rootsList() }: Lists = {}): string {
  return [own, roots].map((folder) => { try { return fs.statSync(folder).mtimeMs; } catch { return 0; } }).join(" ");
}
