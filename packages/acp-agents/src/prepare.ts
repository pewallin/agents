import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Need, Place, Setup } from "./types.ts";

/** The skills of a folder: the names of its folders that hold a SKILL.md. */
export function skillsIn(folder: string): { folder: string; names: string[] } {
  return { folder, names: readdirSync(folder).filter((name) => existsSync(join(folder, name, "SKILL.md"))).sort() };
}

/** Where a session's skills are laid out: a folder per choice of skills, so that sessions can differ. */
export function skillsNeed({ folder, names }: NonNullable<Setup["skills"]>, { stateDir, app }: Place): Extract<Need, { kind: "skills" }> {
  const key = createHash("sha256").update(JSON.stringify([folder, names])).digest("hex").slice(0, 12);
  return { kind: "skills", path: join(stateDir, "skills", key), from: folder, names, app };
}

/** Makes what a recipe needs. Doing it again brings the skills up to date and changes nothing else. */
export function prepare(needs: Need[]): void {
  for (const need of needs) {
    if (need.kind === "folder") {
      mkdirSync(need.path, { recursive: true, mode: 0o700 });
    } else if (need.kind === "link") {
      // A sign-in of the app's own is never replaced.
      if (!existsSync(need.to) || lstatSync(need.path, { throwIfNoEntry: false })) continue;
      mkdirSync(dirname(need.path), { recursive: true, mode: 0o700 });
      symlinkSync(need.to, need.path);
    } else {
      layOutSkills(need);
    }
  }
}

/** One folder both agents understand: a Claude plugin that is also a directory with .agents/skills. */
function layOutSkills({ path, from, names, app }: Extract<Need, { kind: "skills" }>): void {
  mkdirSync(join(path, ".claude-plugin"), { recursive: true });
  writeFileSync(join(path, ".claude-plugin", "plugin.json"), `${JSON.stringify({ name: app, version: "1.0.0" })}\n`);
  for (const layout of [join(path, "skills"), join(path, ".agents", "skills")]) {
    rmSync(layout, { recursive: true, force: true });
    mkdirSync(layout, { recursive: true });
    for (const name of names) cpSync(join(from, name), join(layout, name), { recursive: true, dereference: true });
  }
}
