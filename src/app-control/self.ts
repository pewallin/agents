// How the CLI starts itself again (a supervisor, the MCP server, the shared launcher every agent of
// the app instance runs), and where the app's skill it describes itself in is.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_SKILL_NAME, getBuildInfo, getSelfArgv, getSharedAgentsHome, getSharedCLIPath } from "../paths.js";

/** The command that runs this CLI again. */
export function appControlArgv(): string[] {
  return getSelfArgv();
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** What an agent types to run the CLI again: the shared launcher of its app instance
 *  (~/.agents/<app>/bin/agents, written by ensureSharedCLI). */
export function appControlCommandText(): string {
  return shellQuote(getSharedCLIPath());
}

let versionCache: string | undefined;

/** The code that runs, so a supervisor started by an older build gives way to this one: the
 *  build's commit, or for a source checkout a hash of the app-control modules. */
export function appControlVersion(): string {
  if (versionCache !== undefined) return versionCache;
  const build = getBuildInfo();
  if (build) {
    versionCache = crypto.createHash("sha1")
      .update(`${build.version}+${build.gitCommit ?? ""}${build.dirty ? "-dirty" : ""}`)
      .digest("hex");
    return versionCache;
  }
  try {
    const directory = path.dirname(fileURLToPath(import.meta.url));
    const hash = crypto.createHash("sha1");
    for (const name of fs.readdirSync(directory).filter(name => /\.(js|ts)$/.test(name)).sort()) {
      hash.update(name).update(fs.readFileSync(path.join(directory, name)));
    }
    versionCache = hash.digest("hex");
  } catch {
    versionCache = "";
  }
  return versionCache;
}

/** The app's skill's folder: AGENTS_APP_SKILL_DIR when set, else the one beside this CLI in
 *  the app bundle (Resources/agents-cli/agents and Resources/skills/agents-next), else where the
 *  app links skills for the agents. Its SKILL.md describes the CLI; the agents-coordinator skill
 *  beside it holds the protocol. */
export function appControlSkillDirectory(): string | undefined {
  const home = os.homedir();
  const candidates = [
    process.env.AGENTS_APP_SKILL_DIR,
    bundledSkillDirectory(),
    path.join(getSharedAgentsHome(), "skills", APP_SKILL_NAME),
    path.join(home, ".claude", "skills", APP_SKILL_NAME),
    path.join(home, ".kiro", "skills", APP_SKILL_NAME),
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find(candidate => fs.existsSync(path.join(candidate, "SKILL.md")));
}

/** The skill shipped beside this CLI: the app bundle has the CLI at Resources/agents-cli/agents
 *  and its skills at Resources/skills. */
function bundledSkillDirectory(): string | undefined {
  const executable = getSelfArgv().at(-1);
  return executable ? path.join(path.dirname(executable), "..", "skills", APP_SKILL_NAME) : undefined;
}

// Settings the shared launcher keeps as they were where it was written, so an agent whose
// harness runs commands with another environment still reaches this app instance.
export const PINNED_ENVIRONMENT = [
  "AGENTS_PRODUCT_DIRNAME", "AGENTS_HOME", "AGENTS_SHARED_HOME", "AGENTS_STATE_DIR", "TMUX_TMPDIR",
  "AGENTS_APP_RUNTIME_DIR", "AGENTS_APP_SOCKET_PATH", "AGENTS_APP_TOKEN_PATH", "AGENTS_APP_CONTROL_TOKEN_PATH",
  "AGENTS_APP_AGENTS_BIN", "AGENTS_APP_CONFIG_PATH",
];

/** The launcher every agent of this app instance runs the CLI by, ~/.agents/<app>/bin/agents
 *  (the MCP server's command too): written again whenever what it runs changes. The CLI finds
 *  the agent that runs it by its process tree, so no agent needs a script of its own. */
export function ensureSharedCLI(): string {
  const skill = appControlSkillDirectory();
  const lines = [
    "#!/bin/sh",
    "# The agents CLI for every agent of this app instance; it finds the agent that runs it by itself.",
    ...PINNED_ENVIRONMENT.filter((name) => process.env[name] !== undefined).map((name) => `export ${name}=${shellQuote(process.env[name] as string)}`),
    // The skills the CLI describes itself in: the app bundle's, so its agents read the ones that match it.
    ...(skill ? [`export AGENTS_APP_SKILL_DIR=${shellQuote(path.resolve(skill))}`] : []),
    `exec ${appControlArgv().map(shellQuote).join(" ")} "$@"`,
  ];
  const file = getSharedCLIPath();
  const contents = `${lines.join("\n")}\n`;
  let current: string | undefined;
  try { current = fs.readFileSync(file, "utf8"); } catch { current = undefined; }
  if (current !== contents) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, contents, { mode: 0o755 });
    fs.renameSync(temporary, file);
  }
  return file;
}
