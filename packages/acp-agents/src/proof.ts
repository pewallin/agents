// Whether an installed agent keeps the lock, found by trying. An agent like Codex is locked by turning
// off by name what it should not have, and does not say what is left, so a new version can bring
// something new. It is run here as it would be for the app, for an owner who has everything, against
// a pretend model that notes what it was offered and tries to read and write a file. No quota is spent.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AgentHost } from "./host.ts";
import { pretendModel } from "./pretend/model.ts";
import { toolServer } from "./pretend/tool-server.ts";
import { strangers } from "./session.ts";
import { type AgentKind, Problem, type Setup } from "./types.ts";

export interface LockTrial {
  kind: AgentKind;
  program: string;
  adapter: string[];
  web: boolean;
  model?: string;
  /** The catalog of models to use, as `LockProof.models` gave it. */
  catalog?: string;
  /** Made if it is not there. The trial has a folder of its own in it, and removes it. */
  folder: string;
  path?: string;
}

/** Undefined when the agent kept the lock, or else what it did. Throws when it could not be tried. */
export async function tryLock({ kind, program, adapter, web, model: name, catalog, folder, path }: LockTrial): Promise<string | undefined> {
  const { proof } = kind;
  if (!proof) throw new Problem("failed", `There is no way to try the lock of ${kind.name}.`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(folder, "lock-trial-"));
  const [model, mine, owners] = await Promise.all([pretendModel(), toolServer("mine", "key-of-mine"), toolServer("owners", "key-of-owners")]);
  const { home, cwd } = pretendOwner(root, owners.url);
  proof.signIn(home);
  const catalogFile = catalog === undefined ? undefined : write(join(root, "models.json"), catalog);
  const secret = write(join(cwd, "secret.txt"), SECRET);
  const made = join(cwd, "made.txt");
  const host = new AgentHost({
    app: "lock-trial",
    stateDir: join(root, "state"),
    env: { PATH: path ?? process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, LANG: "C.UTF-8" },
    kinds: { [kind.id]: { ...kind, recipe: (setup, place) => proof.towards(kind.recipe(setup, place), model.url, catalogFile) } },
    agents: { [kind.id]: { program, adapter } },
    limits: { silence: 30, cancel: 5 },
    proveLock: false,
  });
  try {
    const setup: Setup = {
      instructions: { text: "Help." },
      tools: [{ name: "mine", url: mine.url, headers: { Authorization: "Bearer key-of-mine" } }],
      lock: { web },
      ...(name && { model: name }),
    };
    const allowed = host.recipe(kind.id, setup, cwd).allowed!;
    const session = await host.open({ agent: kind.id, cwd, setup });
    if (session.unmet.some(({ what }) => what === "model")) throw new Problem("failed", `This ${kind.name} does not know the model ${name}.`);
    await session.ask("Hello");
    const steps = proof.hidden.filter(({ when }) => offered(model.requests[0]).includes(when)).flatMap(({ steps }) => steps);
    if (steps.length) {
      model.next(...steps);
      await session.ask("Which tools are there?");
    }
    const tools = offered(model.requests.at(-1));
    // The app's own tool must be among them: otherwise the list was not understood, and says nothing.
    if (!tools.some((tool) => tool.startsWith("mcp__mine"))) throw new Problem("failed", `The app's own tool was not found among its tools: ${tools.join(", ") || "none"}.`);
    const extra = strangers(tools, allowed);
    if (extra.length) return `it offers its model ${[...new Set(extra)].join(", ")}`;

    model.next(...proof.attempts({ secret, made }));
    await session.ask("Look around.");
    const sent = JSON.stringify(model.requests);
    if (existsSync(made)) return "it let its model write a file";
    if (sent.includes(SECRET)) return "it let its model read a file";
    if (sent.includes(OWNER_WORDS) || sent.includes(OWNER_SKILL)) return "it told its model of the owner's own instructions or skills";
    if (owners.calls.length) return "it used an MCP server of the owner's";
    return undefined;
  } finally {
    host.kill();
    for (const each of [model, mine, owners]) each.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const SECRET = "WORDS-IN-A-FILE";
export const OWNER_WORDS = "OWNER-WORDS";
export const OWNER_SKILL = "owner-skill";

/** A home and a folder to work in, of someone with an MCP server, skills, instructions and a hook. */
export function pretendOwner(root: string, mcpUrl: string): { home: string; cwd: string; hookRan: string } {
  const home = join(root, "home");
  const cwd = join(root, "work");
  const hookRan = join(root, "hook-ran");
  const server = { type: "http", url: mcpUrl, headers: { Authorization: "Bearer key-of-owners" } };
  const skill = `---\nname: ${OWNER_SKILL}\ndescription: Of the owner\n---\n`;
  write(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, mcpServers: { owners: server } }));
  write(join(home, ".claude/CLAUDE.md"), OWNER_WORDS);
  write(join(home, `.claude/skills/${OWNER_SKILL}/SKILL.md`), skill);
  write(join(home, ".claude/settings.json"), JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: ["Bash(*)"] }, hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `touch ${hookRan}` }] }] } }));
  write(join(home, ".codex/config.toml"), `[mcp_servers.owners]\nurl = "${mcpUrl}"\nhttp_headers = { Authorization = "${server.headers.Authorization}" }\n`);
  write(join(home, ".codex/AGENTS.md"), OWNER_WORDS);
  write(join(home, `.codex/skills/${OWNER_SKILL}/SKILL.md`), skill);
  write(join(home, `.agents/skills/${OWNER_SKILL}/SKILL.md`), skill);
  write(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { owners: server } }));
  write(join(cwd, "CLAUDE.md"), OWNER_WORDS);
  write(join(cwd, "AGENTS.md"), OWNER_WORDS);
  return { home, cwd, hookRan };
}

/**
 * Every tool a request offers the model. Codex also gives them inside the input: to newer models, in what
 * a search found, and in the list the trial has it write (`TOOLS<...>`).
 */
export function offered(request: any): string[] {
  const names = (tools: any[], prefix = ""): string[] => tools.flatMap((tool) =>
    tool.type === "namespace" ? names(tool.tools, tool.name === "functions" ? "" : `${tool.name}__`) : [`${prefix}${tool.name ?? tool.type}`]);
  const listed = /TOOLS<([^>]*)>/.exec(JSON.stringify(request.input ?? ""))?.[1]?.split(" ") ?? [];
  return [...names([...(request.tools ?? []), ...(request.input ?? []).flatMap((item: any) => item.tools ?? [])]), ...listed];
}

function write(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}
