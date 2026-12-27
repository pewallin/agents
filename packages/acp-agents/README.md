# acp-agents (proposal)

Lets an app run the coding agent a person already has, Claude Code or Codex, over
[ACP](https://agentclientprotocol.com): the app says once which tools, skills, instructions, model and lock a
session gets, and each agent is told in its own way. It knows nothing of tmux, of `agents`, or of any app.

**This is a proposed interface with a trial that shows it holds, not a finished package.** Nothing uses it yet.

```ts
const host = new AgentHost({ app: "my-app", stateDir: "/path/of/the/app" });

const check = await host.check("codex");           // ready | missing | too-old | signed-out | unknown,
if (check.state !== "ready") return check.message; // with a sentence for a person and how to sign in

const session = await host.open({
  agent: "codex",                                  // or "claude"
  cwd: "/some/folder",
  resume: savedId,                                 // the agent's own session id, or left out
  setup: {
    instructions: { text: "You help the reader with ..." },
    tools: [{ name: "library", url: "http://127.0.0.1:4100/mcp", headers: { Authorization: `Bearer ${key}` } }],
    skills: skillsIn("/path/of/the/app/skills"),   // <name>/SKILL.md
    model: "gpt-5.5", effort: "low",
    lock: { web: true },                           // only those tools, those skills and web search
  },
});
session.unmet;                                     // what this agent could not do of what was asked
await session.ask("Hello", (event) => { ... });    // text, thought, tool, other; each with the raw message
session.cancel(); await session.steer("Shorter"); await session.set("model", "...");
```

A failure is a `Problem` with one of the same kinds for every agent: `missing`, `signed-out`, `used-up`, `gone` (no
such session), `in-use`, `broke-lock`, `stopped`, `failed`.

## Two layers

| | What it is | For |
|---|---|---|
| `AgentKind.recipe(setup, place)` and `AcpPeer` | A recipe is a plain value: command, environment, `session/new` params, folders that must exist, what is unmet, whether it is refused. `AcpPeer` speaks raw ACP over any pair of streams: no message is changed, unknown `_meta` is kept, nothing is answered by itself. Neither starts a process. | An app that owns its processes in its own way: a tmux pane, ssh, a host with several clients |
| `AgentHost` and `Session` | Starts the adapters, shares a process between the sessions that can share it, resumes, ends them. | An app that only wants an agent |

Permission questions go to the app (`onPermission`). Without an answer they are refused, and in a locked session
always. Saved sessions belong to the agent: the app keeps the id and nothing else.

`fakeAgent()` in `acp-agents/testing` is a scripted ACP agent for an app's own tests.

## What the trial showed

Run on Linux with Claude Code 2.1.358 (claude-agent-acp 0.120.1) and Codex 0.180.0 (codex-acp 2.18.0), against a
pretend model that records what each agent sends its model. The pretend owner had an MCP server, skills, a hook,
`CLAUDE.md`, `AGENTS.md` and permission for every command.

| | Claude | Codex (gpt-5.5, gpt-6.2-sol) |
|---|---|---|
| Own tools over HTTP with a key | Yes, no question asked | Yes, no question asked |
| Own instructions | Added, or in place of its own | Added only: `replace` is reported as unmet |
| Own skills | Yes, named `app:skill` | Yes, named `skill`, fixed when the session is created |
| Model and effort | Yes; a value it does not have is reported | Same |
| Owner's settings, skills, hook, instructions, MCP servers | None came in | None came in |
| Files and commands | The tools do not exist | No shell. `apply_patch` comes with the model and is refused by the read-only sandbox |
| Seen while it runs | It lists its tools before the model acts: one too many stops the answer (`broke-lock`) | It does not say. The lock rests on this test |
| Restart and resume | Yes, still locked | Yes, still locked |
| Out of quota | Not shown: the plan's limit cannot be pretended with a key | `used-up` |
| Processes | One for all sessions | One per lock: Codex takes the lock when it starts |

Cancel, steer, several sessions at once, a crash and `signed-out` during an answer are tested on the fake agent.

**The difference that matters is the lock.** Claude is given a list of what may exist. Codex has no such list: what
it should not have is turned off by name (`src/agents/codex.ts`), so a later Codex can bring something new. As
people's agents update themselves, `test/lock.test.ts` must run on each new Codex version, and `check` should say when the
installed one is newer than the last one tested. That is not built.

Things found that an app would otherwise trip on:

- A read-only sandbox does not lock Codex: it can still read every file through its shell.
- Codex reads the owner's global `AGENTS.md`, skills and MCP servers whatever a session says. Only a Codex folder of
  the app's own keeps them out.
- Both agents skip an unknown model or effort without a word. The answer has to be compared.
- A Codex killed by a signal leaves its server behind, holding the session. Its input is closed first; ending
  took up to 7 s when it had only just started.
- Several of the ACP fields used are newer than the adapters `agents` pins today (0.100.0 and 2.5.0).

## Sign-in for an app that runs as a service

- **Claude**: `claude setup-token` makes a key for `CLAUDE_CODE_OAUTH_TOKEN`; no keychain needed.
- **Codex**: keeps its sign-in in `~/.codex/auth.json` unless told otherwise, which a service of the same user can
  read. The locked Codex folder links to that file, and Codex writes through the link. Two Codex processes that renew
  the sign-in at the same moment from different folders could get in each other's way: possible from the code, not
  seen. If the owner keeps it in the keychain, the app's folder is signed in by itself, with
  `CODEX_HOME=<folder> codex login --device-auth`.

## Why not acpx

[acpx](https://github.com/openclaw/acpx) 0.27.4 (MIT) is the nearest there is. It does not fit under this: it starts and owns
the process itself, keeps its own store of sessions, answers permission by a policy, gives raw messages as best
effort, and has no way to lock Codex. Its table of agents is worth looking at when more are added.

## Not tried

Real sign-ins and models, connectors that come with an account, macOS (service, keychain, its sandbox), Windows, ssh,
renewal of the Codex sign-in through the link, other agents (Copilot, Kiro, OpenCode), managed settings from an
employer, and use from the `agents` ACP host.

Not built: ending a process that has been idle, a time limit on an answer, and a choice in `Setup` for Claude's raw
SDK messages (tool input while it is written). An app can wrap `KINDS.claude` for that, as the tests wrap Codex.

## To decide

1. **Home and name.** Proposed: here, `packages/acp-agents`, apart from the CLI and with no runtime dependencies. The
   CLI would later use its recipes and peer.
2. **Codex sign-in.** Proposed: link to the owner's, so that having Codex signed in is enough. The other choice, a
   sign-in of the app's own, has no risk of a clash but is one more step for the person.
3. **How an app gets it.** Node runs these TypeScript files as they are from a checkout, but refuses to inside
   `node_modules`. Proposed: a git submodule or copy for the pilot, and a built npm package when a second app wants it.

Then, in order: the first app runs on it with real sign-ins on a Mac; what that teaches goes in here; the `agents` ACP
host moves to the recipes and `AcpPeer`.

## Run the tests

From this folder, with the two adapters, TypeScript and `@types/node` installed: `npm run check`, `npm test`.
The lock tests use the `claude` and `codex` on `PATH` (or `ACP_AGENTS_CLAUDE`, `ACP_AGENTS_CODEX`), skip one that is not
there, use homes of their own and spend no quota.
