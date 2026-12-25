import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { claudeProjectInstructions } from "./instructions.js";

const repository = "https://github.com/someone/claude-notes";

it("fills the repository in, in the text for Claude and in the one for an agent", () => {
  const { steps, forClaude, forAgent } = claudeProjectInstructions(repository);
  expect(steps).toHaveLength(3);
  expect(forClaude).toContain(`Repository: ${repository}\n`);
  expect(forAgent).toContain(`git ls-remote ${repository}.`);
  expect(forAgent).toContain(forClaude);
});

it("says where the address goes when there is none yet", () => {
  const { forClaude, forAgent, ...rest } = claudeProjectInstructions();
  expect(rest).not.toHaveProperty("repository");
  expect(forClaude).toContain("Repository: <address of your private repository>\n");
  expect(forAgent).toContain("with the repository's address filled in");
});

it("needs no project, and refuses what is no address", () => {
  const run = (...args: string[]) => {
    try {
      return JSON.parse(execFileSync(process.execPath, ["dist/cli.js", "project", "sources", "instructions", ...args, "--json"], { encoding: "utf8", env: { ...process.env, AGENTS_NO_AUTO_SETUP: "1" } }));
    } catch (error) { return JSON.parse((error as { stdout: string }).stdout); }
  };
  expect(run(repository).result).toMatchObject({ kind: "claude-project", repository });
  expect(run("https://me:secret@example.com/notes").error.code).toBe("badAddress");
}, 30_000);
