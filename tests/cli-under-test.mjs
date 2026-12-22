// The agents CLI these suites drive, and the skills it finds beside itself.
//
// AGENTS_TEST_AGENTS_CLI names another CLI to test, such as the one an app has built in; otherwise
// it is this checkout's own dist/cli.js, which `npm run test:cli` builds first. The skills are the
// app's, not this repository's, so a suite gets a pair written here with one line each: a CLI that
// looks for their folder finds one, and no suite depends on what they say.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scratch = fs.mkdtempSync(path.join("/tmp", "aacx-"));
process.on("exit", () => {
  if (!process.env.KEEP) fs.rmSync(scratch, { recursive: true, force: true });
});

export function agentsCLIUnderTest() {
  if (process.env.AGENTS_TEST_AGENTS_CLI) return process.env.AGENTS_TEST_AGENTS_CLI;
  const built = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
  if (!fs.existsSync(built)) throw new Error(`${built} is not built: run \`npm run test:cli\`, or \`npm run build\` first.`);
  const launcher = path.join(scratch, "agents");
  fs.writeFileSync(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(built)} "$@"\n`, { mode: 0o755 });
  return launcher;
}

/** The folder of the agents-next skill, with the agents-coordinator skill beside it. */
export function skillFolder() {
  for (const [skill, file] of [["agents-next", "SKILL.md"], ["agents-coordinator", "SKILL.md"], ["agents-coordinator", "coordinator.md"]]) {
    fs.mkdirSync(path.join(scratch, "skills", skill), { recursive: true });
    fs.writeFileSync(path.join(scratch, "skills", skill, file), `# ${skill}, for the tests\n`);
  }
  return path.join(scratch, "skills", "agents-next");
}
