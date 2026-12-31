import { mkdirSync, realpathSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

/** Set by scripts/build-binary.ts when the CLI is compiled to a single executable. */
declare const AGENTS_BUILD_INFO: string | undefined;

export interface AgentsBuildInfo {
  version: string;
  gitCommit: string;
  /** src/, extensions/ or package files had uncommitted changes when it was built. */
  dirty: boolean;
  target: string;
  builtAt: string;
}

/** Build metadata of a compiled binary; undefined when running from dist/ or src/. */
export function getBuildInfo(): AgentsBuildInfo | undefined {
  if (typeof AGENTS_BUILD_INFO === "undefined" || !AGENTS_BUILD_INFO) return undefined;
  return JSON.parse(AGENTS_BUILD_INFO) as AgentsBuildInfo;
}

export function isCompiledBinary(): boolean {
  return getBuildInfo() !== undefined;
}

/** The directory that holds extensions/ and the other files shipped beside the code: the repo
 *  root when running from dist/ or src/, the executable's directory for a compiled binary (its
 *  code lives in Bun's virtual file system, so import.meta.url does not point at real files). */
export function getResourceRoot(): string {
  if (process.env.AGENTS_RESOURCE_ROOT) return process.env.AGENTS_RESOURCE_ROOT;
  if (isCompiledBinary()) return dirname(process.execPath);
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

/** Where the app installs compiled binaries (<our folder>/agents-cli/versions/<commit>/agents). */
export function getManagedCliRoot(): string {
  return process.env.AGENTS_MANAGED_CLI_ROOT || join(getCommonHome(), "agents-cli");
}

/** A compiled binary outside the app's install location, e.g. a fresh dist-bin/ build being
 *  tried out. It must not point the user's hooks at itself on its own. */
export function isUninstalledBinary(): boolean {
  if (!isCompiledBinary()) return false;
  // execPath is a real path; the root may be reached through a symlink (/tmp on macOS).
  const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  return !real(process.execPath).startsWith(real(getManagedCliRoot()) + "/");
}

/** How to start this CLI again: [binary] when compiled, [node, dist/cli.js] otherwise. Never
 *  process.argv[1]: a script of someone's own that imports a module of ours would be started again in
 *  its place, and with it whatever it starts. One did that on 2026-12-31, 1070 copies in 40 seconds, and
 *  the Mac froze. AGENTS_TEST_SELF_ENTRY names another file for the tests. */
export function getSelfArgv(): string[] {
  if (isCompiledBinary()) return [process.execPath];
  return [process.execPath, process.env.AGENTS_TEST_SELF_ENTRY || join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js")];
}

// Every folder the CLI and the app share is worked out here, from two names: the folder ours lies
// in (~/.local/share, AGENTS_SHARED_HOME) and the app's folder in it (agents-next,
// AGENTS_PRODUCT_DIRNAME, which a private app instance sets). Never ~/.agents: other tools share
// that one, so only the skills they read there are ours (Peter, 2026-12-24). XDG_DATA_HOME is not
// read: the app, an ssh shell and a hook can each see another value and would then look in
// different places. Windows still keeps ours in %USERPROFILE%\.agents. Renaming the app changes
// DEFAULT_PRODUCT_DIRNAME here and the hook scripts' own fallback in extensions/
// (paths-rules.test.ts holds them to it); files in the app's folder never repeat its name. Agents Next follows the same rules (AgentsPaths in
// AgentsCore, acp_view.rs in its shared core).
const WINDOWS = process.platform === "win32";
const DEFAULT_SHARED_FOLDER = WINDOWS ? ".agents" : join(".local", "share");
export const DEFAULT_PRODUCT_DIRNAME = "agents-next";

/** The app's skill, named after the app (its folder skills/<name> in the app). */
export const APP_SKILL_NAME = DEFAULT_PRODUCT_DIRNAME;

/** The app's tmux event log in <app runtime>/tmux-events (AgentsAppTMuxLifecycleEventPaths):
 *  a line there makes the app read tmux again. */
export const TMUX_EVENT_LOG = "events.log";

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir();
}

/** The folder our folders lie in: ~/.local/share, or a test's own. */
export function getSharedAgentsHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENTS_SHARED_HOME || join(homeOf(env), DEFAULT_SHARED_FOLDER);
}

/** What every app instance shares (projects, session logs, the user's instructions, feedback, the
 *  installed CLI): the ordinary app's folder, ~/.local/share/agents-next. */
export function getCommonHome(env: NodeJS.ProcessEnv = process.env): string {
  return WINDOWS ? getSharedAgentsHome(env) : join(getSharedAgentsHome(env), DEFAULT_PRODUCT_DIRNAME);
}

/** Where the app links its skills for the agents that read them there (Codex, Pi, OpenCode,
 *  Copilot): ~/.agents/skills, the only thing of ours in ~/.agents. */
export function getSharedSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.AGENTS_SHARED_HOME || join(homeOf(env), ".agents"), "skills");
}

/** The app instance's folder: ~/.local/share/agents-next, or a private instance's own beside it. */
export function getProductHome(env: NodeJS.ProcessEnv = process.env): string {
  return join(getSharedAgentsHome(env), env.AGENTS_PRODUCT_DIRNAME || DEFAULT_PRODUCT_DIRNAME);
}

/** The folder of an app instance that is not the user's own (a test's AGENTS_HOME,
 *  AGENTS_SHARED_HOME or AGENTS_PRODUCT_DIRNAME); undefined for the ordinary one. */
export function privateInstanceHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const own = resolve(homeOf(env), DEFAULT_SHARED_FOLDER, DEFAULT_PRODUCT_DIRNAME);
  return [getProductHome(env), resolveAgentsHome(env)].find((folder) => resolve(folder) !== own);
}

/** Where the CLI keeps its state: AGENTS_HOME, else the app instance's folder. */
function resolveAgentsHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENTS_HOME || getProductHome(env);
}

export function getAgentsHome(): string {
  return resolveAgentsHome();
}

export function getStateDir(): string {
  return process.env.AGENTS_STATE_DIR || join(resolveAgentsHome(), "state");
}

export function getContributorStateDir(): string {
  return process.env.AGENTS_CONTRIB_STATE_DIR || join(resolveAgentsHome(), "state-contrib");
}

export function getConfigPath(): string {
  return process.env.AGENTS_CONFIG_PATH || join(resolveAgentsHome(), "config.json");
}

export function getSetupHashPath(): string {
  return process.env.AGENTS_SETUP_HASH_PATH || join(resolveAgentsHome(), ".setup-hash");
}


export function getLogsDir(): string {
  return process.env.AGENTS_LOG_DIR || join(resolveAgentsHome(), "logs");
}

export function getRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENTS_RUNTIME_DIR || join(resolveAgentsHome(env), "runtime");
}

/** ACP hosts' metadata, steer inboxes and Codex app-server endpoints of the panes. */
export function getRuntimeTempDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENTS_TMP_DIR || join(getRuntimeDir(env), "tmp");
}

/** The app's own runtime folder: its control socket and token. */
export function getAppRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENTS_APP_RUNTIME_DIR || join(getProductHome(env), "app", "runtime");
}

/** The launcher every agent of the app instance runs the CLI by (ensureSharedCLI writes it). A
 *  CLI with its own AGENTS_HOME but no instance of its own (a test rig that forgot
 *  AGENTS_PRODUCT_DIRNAME) keeps it in that home: it wrote the user's app's launcher, pointed at
 *  the test home, so the user's agents ran the test's CLI (2026-12-16). */
export function getSharedCLIPath(env: NodeJS.ProcessEnv = process.env): string {
  const own = env.AGENTS_HOME?.trim();
  if (own && !env.AGENTS_PRODUCT_DIRNAME?.trim() && resolve(own) !== resolve(getProductHome(env))) return join(own, "bin", "agents");
  return join(getProductHome(env), "bin", "agents");
}

/** Where projects keep their records, briefs and memory (~/.local/share/agents-next/projects), or a private
 *  instance's own (AGENTS_PROJECTS_DIR): two instances' supervisors on one project each took the
 *  other's agents for gone, on the user's real projects (2026-12-05). */
export function getProgramsDir(env: NodeJS.ProcessEnv = process.env): string {
  const own = env.AGENTS_PROJECTS_DIR?.trim();
  if (own) return own;
  // Any private instance (its own product folder) keeps its projects there by default too: a test
  // rig that forgot AGENTS_PROJECTS_DIR still never runs supervisors on the user's (2026-12-05).
  const product = env.AGENTS_PRODUCT_DIRNAME?.trim();
  if (product && product !== DEFAULT_PRODUCT_DIRNAME) return join(getProductHome(env), "projects");
  return join(getCommonHome(env), "projects");
}

/** What the user wants every coordinator and worker to know; the app's Settings edits it. */
export function getUserInstructionsPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENTS_INSTRUCTIONS_PATH || join(getCommonHome(env), "instructions.md");
}

/** The app's remote hosts. */
export function getRemoteHostConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getProductHome(env), "app", "config", "remote-hosts.json");
}

export function getRuntimeStateEventsPath(): string {
  return process.env.AGENTS_RUNTIME_STATE_EVENTS_PATH || join(getRuntimeDir(), "state-events.jsonl");
}

export function getDoneStorePath(): string {
  return process.env.AGENTS_DONE_STORE_PATH || join(resolveAgentsHome(), "recent-done.json");
}

export function ensureAgentsDirs(): void {
  mkdirSync(getAgentsHome(), { recursive: true });
  mkdirSync(getStateDir(), { recursive: true });
  mkdirSync(getContributorStateDir(), { recursive: true });
  mkdirSync(getLogsDir(), { recursive: true });
  mkdirSync(getRuntimeTempDir(), { recursive: true });
}
