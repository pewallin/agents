// Who may say yes to what an agent asks leave to do (docs/approvals.md): only someone who has shown
// access to the computer the agent runs on, because there it acts as that computer's user. Whoever
// is let in to the project alone (a hub's client, the computer that keeps a runner's project) may
// say no. Every way an answer comes goes by this one file; the ways themselves hold no rule.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAgentsHome } from "../paths.js";
import { asksAlways } from "./proof.js";

/** How someone who acts as the user showed who they are: with access to this computer (at it, in
 *  the app, or over SSH), or to the project alone. */
export type GivenBy = "computer" | "project";

/** What an agent asks leave to do offers to answer with. */
export interface Offered { options?: string[]; kinds?: string[] }

/** Whether an option of it says no. One of a kind not known says yes. */
export function saysNo(card: Offered, option: string): boolean {
  return Boolean(card.kinds?.[card.options?.indexOf(option) ?? -1]?.startsWith("reject"));
}

/** Whether this answer counts from someone who came this way. */
export function mayAnswer(card: Offered, option: string, by: GivenBy): boolean {
  return by === "computer" || saysNo(card, option);
}

/** Where a computer keeps its copies of projects kept on another one (docs/runner.md). */
export const copiesFolder = (): string => path.join(getAgentsHome(), "runner", "projects");

/** Whether a project is kept on another computer: then what is written in it steers the agents here,
 *  and each yes is proven anew (proof.ts). By where it lies, which its files cannot say otherwise. */
export function keptElsewhere(program: string, copies = copiesFolder()): boolean {
  const real = (file: string) => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };
  const inside = path.relative(real(copies), real(program));
  return Boolean(inside) && !inside.startsWith("..") && !path.isAbsolute(inside);
}

/** Whether a yes to an agent of this project takes the computer's password: in one kept on another computer, and
 *  in all of them where the user chose that (`agents approve --ask-always on`). */
export const takesPassword = (program: string): boolean => keptElsewhere(program) || asksAlways();

/** This computer, as the user calls it. */
export const thisComputer = (): string => os.hostname().split(".")[0];

/** `runs`: it runs the thread for a project kept elsewhere, which its app does not have (docs/runner.md). */
export const whereToAllow = (computer: string, runs = false): string => `Only ${computer} itself takes a yes to this: ${runs ? "" : "in Agents Next there, or "}with \`agents approve\` at a terminal of it, also over SSH.`;
