// Coordinators: backgrounds, the protocol, starter files and taking over.

import { appControlSkillDirectory } from "./self.js";
import fs from "node:fs";
import path from "node:path";
import { taskRows } from "./briefs.js";
import { shellQuote } from "./launch.js";
import { programsRoot } from "./program.js";
import { readFileOr } from "./supervisor-control.js";
import { getUserInstructionsPath } from "../paths.js";

// The skill that describes the whole CLI, for coordinators and workers to look up: the
// app's skill whose launcher ran this command.
export function skillFile() {
  const directory = appControlSkillDirectory();
  return directory ? path.join(directory, "SKILL.md") : undefined;
}

// The protocol a coordinator follows, in the agents-coordinator skill beside this one (in the
// app bundle or the repository, wherever the user linked the skills from).
export function protocolFile() {
  const directory = appControlSkillDirectory();
  if (!directory) return undefined;
  const file = path.resolve(directory, "..", "agents-coordinator", "coordinator.md");
  return fs.existsSync(file) ? file : undefined;
}

// What an envelope says (`<agents-event …>`): the agents-coordinator skill's envelope.md.
export function envelopeFile() {
  const directory = appControlSkillDirectory();
  if (!directory) return undefined;
  const file = path.resolve(directory, "..", "agents-coordinator", "envelope.md");
  return fs.existsSync(file) ? file : undefined;
}

// How a thread designs before it builds: the agents-coordinator skill's design.md.
export function designFile() {
  const directory = appControlSkillDirectory();
  if (!directory) return undefined;
  const file = path.resolve(directory, "..", "agents-coordinator", "design.md");
  return fs.existsSync(file) ? file : undefined;
}

// How threads and projects ask each other: the agents-coordinator skill's projects.md.
export function projectsFile() {
  const directory = appControlSkillDirectory();
  if (!directory) return undefined;
  const file = path.resolve(directory, "..", "agents-coordinator", "projects.md");
  return fs.existsSync(file) ? file : undefined;
}

export function protocolText(file: string, program: string, cli: string) {
  const text = readFileOr(file, "")
    .replace(/`agents /g, `\`${shellQuote(cli)} `)
    .replace(/<program>/g, program);
  const instructions = userInstructions();
  return instructions ? `${text.trimEnd()}\n\n## The user's instructions\n\n${instructions}\n` : text;
}

// What the user wants every coordinator and worker to know, whatever the program: language,
// conventions, tone. The app's Settings edits the same file.
export function userInstructionsPath() {
  return getUserInstructionsPath();
}

export function userInstructions() {
  return readFileOr(userInstructionsPath(), "").trim();
}

// The program directories under ~/.local/share/agents-next/projects, for a coordinator whose pane is gone.
export function programDirectories() {
  const dir = programsRoot();
  try {
    return fs.readdirSync(dir).map(name => path.join(dir, name)).filter(candidate => fs.statSync(candidate).isDirectory());
  } catch {
    return [];
  }
}

// What a coordinator left for the next one, whatever agent it ran on: the notes in the program.
export function programNotes(program: string) {
  const memory = path.join(program, "MEMORY.md");
  // OVERVIEW.md is no longer read or written; a program's earlier one is left untouched.
  const notes = [memory, path.join(program, "CONTEXT.md"), path.join(program, "STATUS.md")]
    .filter(file => fs.existsSync(file));
  const coordinatedBefore = fs.existsSync(memory) || taskRows(program).length > 0;
  return { coordinatedBefore, files: notes };
}
