# Contracts with Agents Next

Agents Next decodes these outputs of the CLI with its own Swift types. Each has a JSON
Schema and an example here:

| Output | Schema | Read by the app in |
|---|---|---|
| `$AGENTS_HOME/runtime/state-events.jsonl`, one event per line | `runtime-state-event.schema.json` | `AgentsRuntimeWatchEventLineDecoder` |
| `agents ls --json --no-interactive` | `ls.schema.json` | `AgentsListInventoryParser` |
| `agents done list\|record\|update --json` | `done.schema.json` | `AgentRecentDoneProjection` |
| `agents history --json` | `history.schema.json` | `AgentSessionHistoryParser` |
| `agents history --folders --json` | `history-folders.schema.json` | `AgentHistoryFolders` |

The record contract (`record-host.schema.json`, `record-request.schema.json`) is how any client
reads a project's records and acts on them: the lines and replies a record host sends, and the
requests it takes. The same messages go over ssh stdio (`agents project watch --program <dir>`:
lines on stdout, requests on stdin) and over loopback (`agents project host --program <dir>`, and
`watch --serve` beside the app's stream: POST /api/record, GET /api/record/events, the page bundle
at /), and over the network from a hub (`agents hub serve`, docs/hub.md: the same for several
projects, each under /p/<project>/). Its version is `hello.contract`; types, ops, actions and fields are only ever added
(src/record-host/contract.ts). The app's own record pages are still fed by the app
(`ProjectRecordStreams`), and its `RecordHostContractTests` hold its pages and Threads rows to
the `page` and `threads` of the examples here.

The app sends what the user does on a page as one such request per command: `agents project request
--program <dir>` takes the request as a line on stdin (the user's act in it) and answers as the
`--json` command the action maps to answers (src/record-host/request.ts).

Nothing in the contract names a file or a process, so a host over other storage (a hosted hub
that scales to zero) can speak it too: entries are read from a cursor that is an entry id, a page
version's counts only compare under its `epoch` (a host that starts again has a new one), and a
send carries the client's `cid`, kept on its entry.

`turn-usage.schema.json` is what a turn's entry in a record says of why it began and what it
used, and what each screening of a coordinator's notes used (`<program>/screenings.jsonl`):
`agents project usage` and the diagnostics export read them (src/turn-usage.ts). Numbers, names
and causes only. The app does not read them yet; a usage view on the coordinator's page would.

The other way round, `commands.json` (schema `commands.schema.json`) is the command catalog: every
command the app runs for the user and for agents (docs/agent-control-build-spec.md in the app).
The app writes its Swift from it with `scripts/commands.py` (`CommandCatalogTests`); the CLI keeps
the copy for help when the app is not running. It is its own example.

The same folder is in the app repository (pewallin/agents-next, `contracts/`) and must stay
identical: a release of the app refuses to bundle a CLI whose `contracts/` differs.

- `src/contracts.test.ts` checks that what the CLI writes fits the schemas (no field missing,
  none unknown, types and values as named) and that each example fits its schema and shows
  every field.
- The app's tests decode the examples with the app's own types and check that it knows every
  value a schema allows: `CLIContractTests` (AgentsCore: ls, done),
  `CLIRuntimeEventContractTests` (AgentsAppCore) and `CLIHistoryContractTests` (AgentsNextTests).

Changing a field: change the CLI, the schema and the example here, copy `contracts/` to the
app, make the app's contract tests pass there, then bump `agents-cli.lock`.
