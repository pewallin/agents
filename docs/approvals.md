# Who may say yes

What an agent asks leave to do it does as the user of the computer it runs on. So a yes counts only from someone
who has shown access to **that computer**. Whoever is let in to the project alone can read, write and say no.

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

For **a project kept on another computer** (one in `<agents home>/runner/projects/`) the host takes no yes without that
file, however the answer came into the record: it asks again. A view of such an agent offers its no alone, and
cannot change its level.

## What this does not stop

An agent that may run any command as you can do the thing without asking, change this CLI, or show a false password
prompt. Running agents under an account of their own is the real barrier.
