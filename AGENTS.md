# Agents — AI agent runtime for tmux

How we work, for both repositories, is in the app's `docs/how-we-work.md` (pewallin/agents-next, usually
checked out beside this one as `agents-app`): what you may do without asking, what never to do on
the user's computer, what done means, and where new knowledge goes. Read it before you start.

A CLI that finds AI agent panes in tmux, tracks their state through the agents' hooks, launches and restores agent workspaces, and serves each pane's ACP view. Agents Next is its UI; the CLI has no dashboard of its own.

## Quick start

```bash
npm run build          # compile TypeScript
agents ls              # one-shot agent list
agents history         # persisted session history across supported agent backends
agents ws              # create workspace window (uses default profile)
agents ws -p opencode  # create workspace using named profile
agents setup           # install hooks for all supported agents
```

## Architecture

```
src/
  cli.ts            — entry point, commander subcommands
  shell.ts          — shared exec/execAsync wrapper (single source of truth)
  constants.ts      — agent display colours for `agents ls`
  scanner.ts        — pane discovery, process detection, status detection
  state.ts          — read/write ~/.local/share/agents-next/state/ files (hook-reported state)
  setup.ts          — install/uninstall hooks and extensions for each agent
  config.ts         — ~/.local/share/agents-next/config.json (helpers, workspace layouts, profiles)
  workspace.ts      — tmux workspace creation (new-window + helper splits)
  pane-ops.ts       — switchToPane (through Agents Next, or this tmux client) for `agents ls`
  tmux-env.ts       — insideTmux()
  tmux-server.ts    — whether a tmux server runs, is too busy to answer or is not there; the only new-session that starts one
  native-hook.ts    — `agents hook <agent> <kind>`: the Claude, Codex and Kiro hook scripts' work, in the
                      CLI, for Windows (no bash and jq there; `agents setup` wires these instead)
  windows-processes.ts — the process table on Windows (Toolhelp and NtQueryInformationProcess via bun:ffi)
  agent-options.ts  — what each agent's options are, a session or a setting: the command a new agent
                      takes over from another (its settings only) and a command without its session
  codex-session.ts  — a Codex pane's own app-server, shared live with its ACP view; starts its acp-session
  acp-host.ts       — an agent pane's ACP view host: static web client, one adapter per client
  acp-host-cli.ts   — `acp-session --agent <ACP registry id>` and its agent table (adapter, resume
                      command); the bundled `codex-acp` and `claude-acp` adapter commands
  app-control/      — `agents app ...` (Agents Next's control socket) and an agent's own verbs
                      (`agents post|report|ask|send|spawn|...`, supervisor, `agents mcp`); agents
                      run them by ~/.local/share/<app>/bin/agents (self.ts writes it) and read the
                      app's agents-next skill (every module is type checked;
                      type-checked.test.ts fails on a `// @ts-nocheck`)
  record-host/      — the record contract (contract.ts, contracts/record-*.schema.json): a project's
                      pages put together from its records (store.ts), the user's actions as the
                      `agents project …` commands (actions.ts), over ssh stdio (`project watch`) and
                      loopback (`project host`, `watch --serve`: bundle, POST /api/record, SSE events),
                      and one request per command (`project request`, how the app sends actions)
                      How far the user has read a record is its seen.json (app-control/seen.ts), told by its
                      pages and told to them: the New line, on every device. Nothing else reads it.
  hub/              — `agents hub serve|link|clients|unlink` (experimental, docs/hub.md): the record host for
                      several projects over the tailnet, a key per client, pages for a browser elsewhere
  approvals/        — who may say yes to what an agent asks, for every way an answer comes (docs/approvals.md):
                      the rule (rule.ts), the computer's password through sudo (proof.ts), `agents approve`,
                      and the one list of what is always allowed (always*.ts, `agents allowed`)
  acp-handoff.ts    — `acp-session --tui`: an agent without a shared session runs its TUI under
                      a supervisor that hands the session to the ACP view and back
  components/
    AgentTable.tsx   — responsive table with adaptive column widths
    Select.tsx       — interactive one-shot agent picker

extensions/
  codex/             — Codex hook scripts (wired via ~/.codex/hooks.json)
  copilot/           — Copilot CLI extension (extension.mjs, uses SDK events)
  pi/                — Pi extension (TypeScript)
  opencode/          — OpenCode plugin (index.mjs, installed as npm package)
  kiro/              — Kiro CLI hook script (wired via ~/.kiro/agents/agents-reporting.json and Kiro's default agent setting when unset)

web/acp-view/        — the agent-neutral ACP web view (React, @acp-components); `npm run build:web` → dist-web/
docs/                — feature plans and the ACP view client notes
```

## Key concepts

**Agent detection**: The scanner walks pane process trees looking for known agent binaries (`claude`, `copilot`, `opencode`, `codex`, `cursor`, `pi`, `kiro-cli`, `hermes`). It also checks TTY sessions for agents that spawn under shells.

**Status detection** has two modes:
- **Hook-based** (claude, codex, copilot, pi, opencode, kiro, hermes): Authoritative state from `~/.local/share/agents-next/state/` files, written by agent hooks/extensions via `agents report`.
- **Process/runtime fallback** (cursor, others): Detects panes by process name and reports conservative activity-derived status without reading terminal content.

## Important patterns

- **Processes**: Run executables with an argv (`execFile*`, `spawn*`, or `shell.ts`'s `execFileCapture`); never interpolate a value into a shell string. A command line that a shell has to parse runs only through `shell.ts`'s `exec`/`execAsync`, and only for fixed text. `findOnPath()` looks an executable up without a shell.
- **tmux window naming**: Must set both `automatic-rename off` AND `allow-rename off` to prevent helper programs (yazi) from overwriting window names via escape sequences. Then explicitly `rename-window`.
- **A busy tmux server says "no server running"**: a server whose queue of connections is full refuses in the words of one that is not there, and `new-session`, `attach-session` or `start-server` then replaces it, out of reach with every agent in it. Never start one but through `newSession`, and ask through `askTMux`/`askServer` (src/tmux-server.ts) wherever "none" leads to a start: they throw `TMuxUnanswered` when tmux cannot say. A tmux client stopped by SIGTERM exits 0 with no output, or waits on: pass `TMUX_LIMIT` and look at `result.error`.
- **tmux hooks**: The correct hook for pane focus changes is `after-select-pane` (NOT `pane-focus-in` which doesn't exist).

## Adding a new agent

1. Add the binary name to `AGENT_PROC_NAMES` in `scanner-discovery.ts`
2. Create an extension in `extensions/<name>/` that calls `agents report --agent <name> --state <state> --session "$TMUX_PANE"`
3. Add a hook detector: `const myDetector = makeHookDetector("<name>")` and wire it into `getDetector()`
4. Add `setup<Name>()` / `uninstall<Name>()` in `setup.ts`, wire into `setup()` / `uninstall()` / `computeSetupHash()`

States: `working`, `idle`, `approval`, `question`

## Copilot extension

The copilot extension (`extensions/copilot/extension.mjs`) uses the `@github/copilot-sdk`:
- `onPermissionRequest: approveAll` — required by SDK, can't be omitted or it crashes
- SDK events for state reporting: `tool.execution_start` (working), `tool.execution_start` with `ask_user` (approval), `permission.requested` (approval), `session.idle` (idle)
- SDK docs: `~/.copilot/pkg/universal/1.0.3/copilot-sdk/` (types in `types.d.ts`, examples in `docs/examples.md`)
- `onPermissionRequest` replaces copilot's native approval UI — no way to "pass through"

## Build & test

```bash
npm run build        # tsc → dist/
npm run test         # tsc for the CLI and the pages (web/acp-view), then vitest run (the hook tests run the built dist/)
npm run test:cli     # tsc, then tests/: the built CLI against a tmux server of its own (~2 min)
npm run dev          # tsc --watch
npm run build:binary # single executable via Bun → dist-bin/<platform>/ (--target all for every platform)
npm run build:web    # the ACP web view → dist-web/acp-view (build:binary runs it and ships acp-view/)
```

The compiled binary (`scripts/build-binary.ts`) runs without node or node_modules. Its code
lives in Bun's virtual file system, so anything that needs real files beside the code goes
through `getResourceRoot()` in `paths.ts` (extensions/, acp-view/), and anything
that starts this CLI again goes through `getSelfArgv()` (never `process.argv[1]`, which is a
virtual path in the binary, and anybody's script when one imports a module of ours: it was started
over and over as "the supervisor" until the Mac froze, 2026-12-31). Ship the whole `dist-bin/<platform>/` directory, not just the
executable: `agents setup` points hooks at its `extensions/`, and `hook-runtime.env` records
the binary as `AGENTS_HOOK_BIN`. A binary outside `~/.local/share/agents-next/agents-cli/` (the app's install
location) never runs auto-setup, so trying out a fresh build leaves the user's hooks alone.
Auto-setup also stays away when another install owns the hooks (the CLI recorded in
`hook-runtime.env`, shown by `agents doctor`); only an explicit `agents setup` moves them.
It only refreshes hooks a setup installed: with no `.setup-hash` (never set up, or `agents
uninstall` took them out) it does nothing, so a user who turned the hooks off keeps them off.

Test files: `src/*.test.ts` (excluded from tsc output via tsconfig.json).
Run `npm test` for the current count; `scanner.test.ts` covers detection and parsing,
`state.test.ts` hook state and its priorities.

`tests/*.test.mjs` run the commands end to end: projects and threads, questions and answers,
steering, starting agents, the MCP server. Each suite has a tmux server, a HOME and stand-in
agents of its own, so it never reaches the user's; `KEEP=1` leaves them for a look afterwards.
`AGENTS_TEST_AGENTS_CLI=<path>` runs them on another CLI, such as an app's bundled binary, and
`AGENTS_TEST_TMUX=<path>` on another tmux. One suite: `node --test tests/steer.test.mjs`.
Use tmux 3.8 and a UTF-8 `LANG`. GitHub runs both commands on Linux and macOS on every push.

- Run the unit tests with `npm test` or `npx vitest run`, never `bun test`: it skips `src/test-setup.ts`,
  which keeps the tests away from the user's real `~/.local/share/agents-next`, `~/.claude` and `~/.codex`.
- `npm run build:web` before anything that shows a page or starts real agents: with no `dist-web` they run in their terminals instead of Chat, which behaves and costs differently.
- **Never run `agents setup` or `agents uninstall` to try something**, and set `AGENTS_NO_AUTO_SETUP=1` for every
  CLI under test: they rewrite the settings of the user's own agents.
- On the build Mac the user's agents and tmux server are live. Address a test server with `tmux -S <socket>`
  or unset `TMUX` and `TMUX_PANE`; stop processes by the PID you started. Agents that a test starts need
  `AGENTS_HOME`, `AGENTS_PROJECTS_DIR`, `AGENTS_APP_SOCKET_PATH` and `AGENTS_APP_TOKEN_PATH` of its own, or they
  reach the user's projects and running app. The whole list: the app's `docs/development-launches.md`.
- In a worktree, `ls -ld node_modules` before `npm ci` or `npm install`: when it is a symlink to another
  checkout, npm empties that one. Remove the link first.
- Several threads test at once on the build Mac: use a lane (`scripts/lane.py` in the app's repository).

## Git workflow

Work directly on `main` by default and commit each completed, validated slice.
Do not leave finished work uncommitted merely to avoid changing history;
incorrect changes should normally be undone with a new `git revert` commit.

- Push to `main` without asking once `npm test` and `npm run test:cli` pass; fetch and rebase first.
- Commit as Peter Wallin with no `Co-Authored-By`, session or other agent trailers. Code, commits and docs
  are in English.
- The app ships a pinned commit of this repository. Users get a change when the app moves its pin
  (`scripts/pin-agents-cli.py` there, after your push here) and a release goes out; the pages on an iPhone
  come from the CLI on the computer it is connected to. The title of the app's commit that moves the pin is
  the release note, so say there what the user notices.
- A change to `contracts/` goes into both repositories: `contracts/README.md`.
- No backward compatibility for our own state and messages: delete the old path in the same change.
  `contracts/record-*` is the exception, where fields are only added.

Use a branch or worktree only when parallel work, review isolation, or an
explicit user request makes it materially useful. Merge validated work back to
`main` promptly.

### Token spend check

A change to a path in `scripts/usage-scenarios/watched-paths` (the ACP host, the
coordinator and its wakes, note screening, envelopes, the app's agents-next and
agents-coordinator skills) can change what a project spends. Before pushing such a
change, run the quick check and put its table in your report:

```bash
npm run build
env -u TMUX -u TMUX_PANE node scripts/usage-scenarios/usage-scenarios.mjs quick --app <agents-app checkout>
```

It runs two use cases with Claude Sonnet in a private instance (about six minutes) against the
newest published Mac release, never against an earlier check, so small rises cannot add up
unseen. Runs of clean commits are kept in `~/.cache/agents-usage-scenarios/measured.json`: the
release is measured once (about $1.50, side by side with yours) and yours are not run again for the
same sources. `--runs 2` measures each twice; `--fresh` ignores what is kept. Exit 2 is a jump that
stands with two runs of each: find the cause before pushing. Exit 3 is no verdict (a case did
not finish): look at the run's `screens/` and records under the same folder. `run` runs every
case (`--cases 1,2` picks some), `--compare key=a,b` or `--cli dirA,dirB` compares settings or builds, and
`changed <from> <to>` lists watched paths a range touched. The app's `package-macos.sh
--release` runs `quick` itself when the range since the previous release touched one.
Never pass `--agent copilot` unless Peter asks: Copilot bills his work account.

## Issue tracking

This project uses **beads** (`br`) for issue tracking. Issues live in `.beads/` and sync via git.

```bash
br list              # list all issues
br ready             # find unblocked work
br show <id>         # show issue details
br create "Title"    # create issue
br close <id>        # complete issue
br delete <id>       # delete (tombstones by default, --hard to purge)
br sync              # sync with git
```
