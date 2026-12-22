# The hub: a project's pages from another device

Experimental. Off unless you start it.

One computer keeps the projects and runs their agents, as today. `agents hub serve` on that computer
lets another device of yours (a phone's browser, a laptop) read the projects' pages and write in
their threads, over your tailnet. There is no server to install and no daemon: the hub is a command
that runs until you stop it, over the same project files Agents Next uses, which can run beside it.

## Try it

On the computer with the projects:

```bash
agents hub serve --project Shop          # this computer alone, http://127.0.0.1:7717
agents hub link --name Phone             # in another terminal: the link to open, shown once
```

To reach it from a phone, both devices on the same [Tailscale](https://tailscale.com) network, one of:

```bash
# HTTPS, and the hub itself listens on this computer alone (recommended)
tailscale serve --bg 7717
agents hub serve --project Shop --address https://<computer>.<tailnet>.ts.net

# or listen on the tailnet address itself (plain HTTP inside the tailnet's own encryption)
agents hub serve --project Shop --listen tailnet
```

`agents hub clients` lists who has a key, `agents hub unlink Phone` takes one back at once, Ctrl-C
stops the hub (`tailscale serve --https=443 off` takes down the first form's address). Never put a hub
behind `tailscale funnel` or a public proxy.

In the browser: the projects, each project's coordinator, Threads and thread pages, with
writing, answering questions, Resolve and the agent's settings. A file or a picture opens as a peek. A
picture can be pasted into a message; there is no button to pick a file yet.

## Who may do what

- Everything under `/api/` needs a client's key. The page bundle does not: it holds nothing of a
  project.
- A key is one client's, 192 random bits, made by hand. The hub keeps its hash
  (`<agents home>/hub/clients.json`, readable by you alone).
- **A client can do to the served projects what you can, their agents' work included, which is work on
  that computer.** What it does counts as yours: the hub vouches for each request once
  (AGENTS_USER_ACT_SOCKET), so an agent on the computer still cannot act as you without a key.
- Projects not named to `serve` are not listed and not reached.
- `--listen` takes loopback and tailnet addresses, nothing else.
- No cookies: a browser sends a computer's cookies to all its ports, so a page an agent serves there
  would get the key. The key is in the link's hash (browsers do not send it), then in the browser's local
  storage and each request's header. A picture's address carries it as a query, as on loopback.

## How a client keeps up

`GET /p/<project>/api/record/events?record=<record>&after=<entry>` (the record contract, version 4,
contracts/README.md) sends what the client lacks of one record, then `ready`, then each change. A client's
place is the id of its last entry; the hub keeps nothing of a client that has gone. So a lost network,
a phone asleep or a hub started again costs only what came meanwhile. When the place is gone, or
more than 1,000 entries ago, `hello.resumed` is false and the page starts over with the latest.

What a client does is a request (`POST /p/<project>/api/record`). A message has an id of its own
(`cid`), so one sent again because its answer was lost is not taken twice.

The page says "does not answer" after 2.5 s without the hub, keeps what it shows, and tries again at
growing intervals up to about ten seconds, or at once when the browser is back in sight or on a network. A message that
could not be sent stays with Retry.

## Where it is built to grow

The design is "Shared project server"; this is the first part of its step E1. Three seams keep the rest open:

- `HubProject` (src/hub/project.ts): what a project is to the hub. `FolderProject` is a folder on
  this computer whose agents run here. Work handed to runners on other computers is another one.
- `entriesSince` (src/record-host/store.ts): how a record is read from a place. Nothing in it
  is a file to a client, so records may live in other storage.
- `RecordStreams` (src/record-host/streams.ts): lines to clients, over server-sent events here. Nothing of a
  client is kept between connections, so a host may sleep, or be another one next time.

## Not there yet

- One computer runs all the agents: no runners on other computers, no sandboxes.
- One person: every key is the user's own.
- The Mac, Windows and iPhone apps do not connect to a hub; a browser does.
- An agent's own chat or terminal is not shown, and a link to a server an agent runs on
  `localhost` does not open on the other device.
- No notifications to a browser that is closed.
- The hub remembers sent ids of answers to questions only while it runs; the record holds the others.
