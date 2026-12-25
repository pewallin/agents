# Running threads on another of your computers (experimental)

A project is kept on one computer. A **runner** is another computer of yours that runs the agents of
some of its threads: your laptop, a machine with a graphics card, the one that has the other
operating system. The threads' pages, their messages and their files stay in the project, where every
page, the coordinator and your phone see them as any other thread.

It is off until you start it, on both computers, and stops with the command. A project without a
runner has none of its files and does nothing it did not do before.

## Try it

On the computer that keeps the project ([hub.md](hub.md)):

    tailscale serve --bg 7717
    agents hub serve --project Shop --address https://<computer>.<tailnet>.ts.net
    agents hub link --runner --name Laptop --project Shop

On the other, in your checkout there, the line the second one printed:

    agents runner join 'https://…/#runner=…' --folder .
    agents runner start

An agents CLI from a checkout needs `npm run build` and `npm run build:web` there. Without its pages an agent
starts in its terminal, and what it asks as it starts is seen by nobody. On a computer whose `sudo` asks for no
password (a Raspberry Pi as it comes, a rented machine) nothing an agent asks can be allowed, so say when it
joins what it may do without asking: `--allow "npm test"` for one exact command (again for each), or a level,
`--agent claude --approvals acceptEdits`. What `--allow` names is on that computer's one list of what it always
allows: `agents allowed` shows it and takes it back. A thread's brief there names them, as only the very same
command, by itself, is let through. An agent that edits files can change what `npm test` runs, and where `sudo`
asks for nothing that is everything on the computer: allow it only where that is all right.

Then ask the project's coordinator to run something on Laptop. It starts the thread with

    agents spawn "<brief>" --title "<title>" --on Laptop

A computer that lost its key is given a new link under the same name, and goes on with the threads it
has. `agents runner list` says what a computer has joined, `agents runner leave <project>` forgets it, and
`agents hub unlink Laptop` takes its key back. One `agents runner start` serves every project a
computer has joined; a second one is refused.

Use `https`, as above: the other computer's certificate then says who answers. A hub started with
`--listen tailnet` is reached over plain `http`, which a runner takes only on Tailscale (an address of
the tailnet, or a `*.ts.net` name). It looks each time it connects that Tailscale is on here and that
the name leads to an address of the tailnet, and asks nobody otherwise.

## How it works

- **The runner dials out.** It opens no port and needs no address. It holds one connection to the hub
  (`POST /p/<project>/api/runner/work`, answered with lines for as long as it holds) and posts what
  happens (`…/runner/up`). `src/runner/connection.ts`.
- **Both sides say which protocol they speak** (`RUNNER_PROTOCOL`). When they differ, nothing crosses
  and both say which computer's agents CLI to update. Lines of a kind one side does not know are
  passed over.
- **Each side keeps its own clock.** The hub says its time with each answer, and times are moved by
  the difference as they cross, so a computer whose clock is wrong does not mix up the order.
- **A thread is pinned as it starts**, by `tasks/<task>/runner.json`, and runs there for its whole
  life. The computer that keeps the project never starts an agent for it.
- **The runner works in a copy**: `~/.local/share/agents-next/runner/projects/<project>` has the same files a
  project has, for the threads that run there. The agents, the supervisor and every command work in it
  as they always do; nothing in them knows of a hub. The copy has no coordinator: what a thread says
  to it is carried up into the project's queue. `src/runner/copy.ts`.
- **Entries are compared by id.** The project's record has the order. Either side asks for what
  follows the last entry it has, so there is no queue to lose, and what is sent twice is there once.
  What the user writes is in the project's record at once and goes down from there. Files sent with a
  message go with it, both ways; the small files beside a record (steps, usage, report) go whole.
- **Paths are each computer's own.** What crosses says `agents-project:`, `agents-folder:` and
  `agents-cli:` where one computer's folders stood (`src/runner/carry.ts`). Only the checkout's own path in what
  a thread there says and asks stays as it is there: that is where the file is and the command runs, and
  the project's computer has another version of it.
- **The memory is one**: `MEMORY.md` and the files in `memory/`. Written on one side, a file replaces the
  other's; written on both at once, each side's new lines are kept, and nobody has approved the two
  together. That the user approved a memory is taken from a runner only with words of theirs that are in
  the project's record. `src/runner/memory.ts`.
- **The page says where**: "on Laptop" beside the title, and "Works in ~/code/shop on Laptop" where the
  thread begins.

## When the network goes

The thread works on. The Threads page says "Laptop is away" on its row, and its own page says "Laptop is not connected since 10:05. What you write waits for
it.", takes messages, and gives them when it is back, together with threads started meanwhile. Stop,
compact, start fresh and delete need the agent there and are refused at once. The runner tries again
after half a second, then ever more seldom, at least every 15 seconds. A connection that carries
nothing for 40 seconds counts as lost.

A message that waits for the computer does not show as work. A turn that was under way does, until the
computer is back and says how it ended. If the computer itself went down in the turn, the turn ends as
interrupted when it is back, and what waited goes to a new one.

What the agent did while the network was gone is written after what you wrote meanwhile, and shown
before it, in the order it happened (`inTime`, `src/record-work.ts`).

## Who may do what

- **Neither side sends the key.** A runner signs each request with it, and believes an answer only with
  the hub's proof over that request (`src/runner/proof.ts`); a link is used the same way. So whoever
  answers at the hub's address on another network learns no key and starts no agent. The proof
  is of the request, not of what is in it or its answer: that is kept whole and secret by `https`, or over
  plain `http` by Tailscale's encryption alone.
- A runner's key opens its project's `…/api/runner/` and nothing else: no page, no other record, no
  other project. With it a runner can read what is said in its own threads and the project's memory,
  and write in those. It can not write as the user, resolve or reopen a thread, or change what is there: a
  delete, or its undo, is taken only when you asked for that one.
- What a runner says to the coordinator arrives as an agent's words, never the user's.
- **The other way it is trust.** A thread's messages go to an agent on the runner's computer, so
  whoever can write in the project (you, your phone's key, the coordinator) can have that agent do
  what agents there do without asking. **Join a computer only to a project whose keeper you trust
  with that**, and mind what `--approvals` lets its agents do unasked.
- **A yes is given on that computer, with its password.** What an agent asks leave to do is a card on the
  thread's page, where it can be refused, and it says where to allow it: `agents approve`, at a terminal of
  the runner's computer or signed in to it over SSH, so you can do it from a phone
  (`ssh -t <computer> agents approve`). Someone who only has the project can not. The runner takes no yes from
  the hub, however it is written, and the agent's own host takes none without the password's proof, also from
  an agent there that opens a terminal. A computer that can not ask for a password (you are root there, or its
  `sudo` asks for none) takes only a no, and the card says so. How, and what it does not stop: [approvals.md](approvals.md).
- What the hub can not do is go around the agent. It names one by a known name (`claude`), never a
  command, its options or its environment; how it is started and what it may do without asking is
  said on the runner's computer (`--agent`, `--approvals`). It can write no file outside the copy of
  the project, and ask for nothing but stop, compact, start fresh and delete.

## Not there yet

- Show Agent and a terminal for a thread on another computer: open it on that computer.
- Moving a thread to another computer, and purging what was deleted in one.
- A thread there starting threads of its own, or asking other threads and projects: it reaches its
  coordinator alone, and other threads do not reach it.
- Another person's computer: every client and runner of a hub is taken to be yours.
