# Who may say yes

What an agent asks leave to do it does as the user of the computer it runs on. So a yes counts only from someone
who has shown access to **that computer**, or from a device they let approve there. Whoever is let in to the project
alone can read, write and say no.

"A yes" is three things: allowing once, allowing always, and giving an agent a looser approval level.

## One path

1. **The agent's own level** (Manual, Auto, Allow all, by its own names) decides whether it asks.
2. The project's own plumbing is allowed without asking: the agents CLI, reading the project's files (`src/plumbing-asks.ts`).
3. Its host (`src/acp-host.ts`) writes the request in the record, where the apps, a hub's browser and `agents approve` show it.
4. An answer comes back with what whoever gave it has access to, `computer` or `project` (`src/approvals/rule.ts`).

`src/approvals/` is the one place that decides. The ways an answer comes hold no rule of their own:

| Way | Counts as |
| --- | --- |
| The app on the computer, or over SSH to it (Mac, Windows, iPhone) | `computer`: the app vouches for each act (`requireUserAct`) |
| `agents approve` at a terminal of the computer, also over SSH | `computer`, and takes its password: an agent can open a terminal too |
| A hub's client (docs/hub.md) | `project`: the hub vouches for its acts with `by: "project"` |
| The same, a device that may approve, for one yes it signed with its passkey | `computer`: [A device that approves](#a-device-that-approves) |

Someone with the project alone who picks a yes gets `approveThere`, and a looser level is refused
(`noLooser` in `agent-settings.ts`). Another agent chosen from there starts at its strictest level, or the one
the user gave it before.

## The password

`agents approve [<project>]` shows each request that waits, whole. What an agent wrote is shown with its control
characters as codes, and it says so when a request was too long to keep whole. A yes then asks for the computer's
password with `sudo`, every time; what `sudo` remembers does not count. On a Mac with Touch ID turned on for
`sudo` (`/etc/pam.d/sudo_local`) a finger does, except over SSH.

It does not take a yes, and says why, where that would prove nothing: `sudo` asks for no password, you are root,
or the computer is a Windows PC.

What proves it is an empty file that root alone can write, named by the hash of the exact request and its answer:
`/private/var/db/agents-next/<uid>/approvals/` on a Mac, `/var/lib/agents-next/<uid>/approvals/` on Linux. It is good for
five minutes, and old ones go with the next. Only `sh`, `mkdir`, `find` and `rm` run as root, never this CLI. Remove the
folder to be rid of it.

An app gives the same yes for a computer it is on or reaches over SSH: `agents approve --json` lists what waits, as `{ok, result}`, each with
an `ask` that names exactly what was shown, and `agents approve --answer` takes `{ask, option, password}` on a line of
stdin. The password goes on to `sudo` the same way, never in a command line or the environment, and is kept nowhere.

For **a project kept on another computer** (one in `<agents home>/runner/projects/`) the host takes no yes without that
file, however the answer came into the record: it asks again. A view of such an agent offers its no alone, and
cannot change its level.

### In every project

`agents approve --ask-always on` makes a yes take the password in the projects kept here too, wherever it is given:
the thread's page, the app's lists, a notification. It turns on and off with the password, as a file only root writes
(`ask-always` beside the proofs). Then:

- The app sends the answer as always, and `agents project request` says `passwordNeeded` with what it is about (`error.asks`:
  the request whole, and its `ask`). The app shows that beside its password field and sends the same request again with
  `password` and `ask`. `passwordRefused`: nothing was allowed. A request that changed meanwhile is `gone`.
- A looser approval level goes the same way. A stricter one takes no password.
- Only the list that root writes counts. What was always allowed without the password is asked again until it is turned off.
- The app's own commands (closing a pane, say) and an agent outside any project ask as before.

## A device that approves

A device added in Settings › Access replies: it reads, writes and says no. The user can let one approve too, in its
menu there or as it is added (`agents hub may <id> approve`, `agents hub invite --approve`, which take the app's word
that it is the user: an agent's command is refused). The device then makes one passkey, on the page it already has, and each yes from it is signed with that: Face ID,
Touch ID or the device's code, every time (`src/approvals/passkey.ts` checks, `src/hub/approving.ts` asks).

- What is signed is the hash of the exact request and its answer, with a number used once and good for three minutes.
  The page sends what it shows of the request, and a yes to anything else is refused.
- A passkey belongs to one host, so the hub must be reached at a name over https, as the one Agents Next keeps going is.
  Where it is not, the choice is not offered.
- One passkey for each time it is turned on. Turning it off, or taking the device's key back, ends it. Its Home Screen app is
  the same device and uses the same one.
- It allows once and always. It does not choose a looser level, and gives no yes to a thread that runs on another
  computer.
- While every yes takes the computer's password no device approves, since it can not give that: turning the password on
  has each of them only reply, also after it is turned off again.
- An agent that may write any file of yours could add a passkey of its own to `<agents home>/hub/clients.json`. It could
  as well do the thing unasked (below).

## Always allow

There is one list per computer, for every agent, in place of the rules each agent keeps of its own
(`src/approvals/always.ts`). `src/approvals/always-line.ts` sits on the line between the agent and whoever answers it: it
puts one option of ours where the agent offers its "don't ask again", answers what is on the list, and only
ever tells the agent to allow once.

- A rule covers one exact command, one tool, one website or one file to read (`ruleOf` in `always-rule.ts`), in one project, or in one
  folder for an agent outside a project. What is asked beside the command (another folder, the network, no sandbox) is part of
  it: `npm test` covers neither `npm test -- cart` nor `npm test` with network access.
- It is offered, and counts, only where the agent itself offers an always. An edit gets none: editing files
  unasked is a level. So are the ways out of a plan, which stay the agent's own.
- It takes the same proof as allowing once. Where a yes takes the password, only root writes the list
  (`always-allowed/` beside the proofs), and `agents approve` puts the rule there. Elsewhere it is the user's own folder,
  `<agents home>/always-allowed/`.
- The app's own commands (closing a pane an agent did not open, say) are on the same list, as `app` rules: the app asks and puts
  one there with `agents allowed add`, which it vouches for.
- The Approvals menu under the field of a project's pages lists what is always allowed in that project, and takes one back
  (`allowed` in the record's settings, the `settings` action's `forget`): the password where root wrote it. An agent outside any
  project has its folder's in its own view (`/api/allowed` in `acp-host.ts`). Neither lists the app's own commands, which the app shows,
  and a hub's pages offer none of it.
- `agents allowed` shows the whole list, `agents allowed forget <number>` takes one back (an app adds `--password` and gives it on stdin).
- A computer that joins a project kept elsewhere can put exact commands on the list right then: `agents runner join …
  --allow "npm test"` ([runner.md](runner.md)). The link, which only the user has, says that it is them, also where
  `sudo` asks for no password and nothing can be allowed later.
- Rules already in an agent's own settings go on working: they decide whether it asks at all. An agent run
  in its own terminal screen does not know this list.

An always allowed `npm test` runs whatever the script says, and an agent that edits files can change the script.

## What this does not stop

An agent that may run any command as you can do the thing without asking, change this CLI, or show a false password
prompt. Running agents under an account of their own is the real barrier.
