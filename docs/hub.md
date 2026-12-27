# The hub: a project's pages from another device

Experimental. Off unless you start it.

One computer keeps the projects and runs their agents, as today. `agents hub serve` on that computer
lets another device of yours (a phone's browser, a laptop) read the projects' pages and write in
their threads, over your tailnet. There is no server to install: the hub runs over the same project
files Agents Next uses, and beside it.

## From Agents Next

Settings › Access › Add Device shows a code to scan. The first time it asks before this computer gets an
HTTPS address on your tailnet (`tailscale serve`), which leads to the hub and nothing else. From then on Agents
Next keeps a hub going (`src/hub/kept.ts`) while a device has a key or a code waits to be scanned. It listens
on loopback, serves every project that is not archived, and lives on when the app quits. With the last device
removed it ends within a minute, and takes down the address it set up. A hub you started in a terminal is left
alone, and the app adds no device while one runs.

A device opens every project, or those you choose, and says its own name ("Safari on iPhone"). Choosing fewer counts at
once, for pages that are open too.

## In a terminal

On the computer with the projects:

```bash
agents hub serve --project Shop          # this computer alone, http://127.0.0.1:7717
agents hub link --name Phone             # in another terminal: a link to open there, once, within ten minutes
```

To reach it from a phone, both devices on the same [Tailscale](https://tailscale.com) network, one of:

```bash
# HTTPS, and the hub itself listens on this computer alone (recommended)
tailscale serve --bg 7717                # an address with nothing else under it: see below
agents hub serve --project Shop --address https://<computer>.<tailnet>.ts.net

# or listen on the tailnet address itself (plain HTTP inside the tailnet's own encryption)
agents hub serve --project Shop --listen tailnet
```

Prefer the first. With plain HTTP a browser cannot tell who answers: with Tailscale off on the phone, and on
a network where someone answers at the hub's address, a page of theirs could read the key it keeps for it.

`agents hub clients` lists who has a key and when each was last here, `agents hub unlink Phone` takes one back at once, Ctrl-C
stops the hub (`tailscale serve --https=443 off` takes down the first form's address). Never put a hub
behind `tailscale funnel` or a public proxy.

On a phone, Share > Add to Home Screen makes an app of it, with no browser around it. Such an app has nothing
of what Safari keeps, so it needs a key of its own: the connected page gets an invitation for it
(`POST /api/home`) and names it in the app's manifest, so the app asks Connect once when it is first opened. That link is good for a day.
The app is the same device in the list, and goes with it. If its link has run out, make one more and paste it in
the field the app shows.

In the browser: the projects, each project's coordinator, Threads and thread pages, with
writing, answering questions, Resolve and the agent's settings. A file or a picture opens as a peek. The +
in the field attaches files and, on a phone, photos (20 MB each); they can be pasted and dropped too.

## Who may do what

**A key is as strong as the agents it reaches.** Its client can read and write in the served projects,
and an agent can do on that computer whatever its approvals allow: with Allow all, anything you can. The
limits below keep a client to what a page needs. They do not make a key safe to give away.

**It gives no yes, unless you let the device.** What an agent asks leave to do can be refused
from a hub's page, and is allowed on the project's computer: in Agents Next, or with `agents approve` there or
over SSH. A device you let approve in Settings › Access allows it too, each time with Face ID or the like. Nor can the page let an agent do
more without asking. The rule and why: [approvals.md](approvals.md).

Getting in:

- Everything under `/api/` needs a client's key. The page bundle does not: it holds nothing of a
  project.
- A link carries no key but an invitation, good once and for ten minutes. The page asks before it uses
  it (a chat that looks at a link for its preview does not press Connect), and gets a key of its own: 192
  random bits. So a link in a chat, a history or a terminal's scrollback is worth nothing afterwards.
- The hub keeps hashes alone (`<agents home>/hub/`, readable by you alone). A key taken back
  (`agents hub unlink`) counts from the next request and the next line of an open page.
- `--listen` takes loopback and tailnet addresses, nothing else.
- An agent of a project makes no link: whoever opens one acts as you. This holds an agent that follows its
  tools. One that may write any of your files could write itself a key; its approvals are what hold it.

Other web pages:

- The key goes in a request's header, which a page of another site cannot send here, and there are no cookies: a
  browser sends a computer's cookies to all its ports, so a page an agent serves there would get the key.
- It is in the browser's local storage, which belongs to the hub's address. Serve nothing else under the same
  address (another path of the same `tailscale serve`): a page there could read it.
- The browser keeps the pages it last showed (IndexedDB, `kept-pages.ts`: the newest 30), so they show before the hub
  has answered. They are erased when the hub refuses the key, so a device whose key you took back holds them
  until it next reaches the hub. What you wrote and have not sent stays.
- It is in no address either; only an invitation for the Home Screen app is, asked of the hub itself. A picture's address, which can send no header, carries a token that shows
  pictures of that project to that client, until the hub stops.

What a client reaches:

- The projects its key is for: those chosen for it, or those named to the `serve` that let it in. Others
  are not listed and not reached.
- Of a project: its records, its commits and beads, and the files in its working folder and its record's folder
  (links followed first), and files sent from a page. Not another project's, not the rest of the computer's,
  and a name of one is answered as unknown. A project whose working folder is your home folder has all of that in it.
- The hub fetches no web page for a client (a link's title is not shown), so a client cannot use it to reach servers
  on the computer or its network.
- What a client asks becomes a command's words here, so options, agents by a command of its own making, files
  by a path outside the project and threads that do not exist are refused. An agent is chosen by its name,
  or by a command the project runs already.
- What it does counts as yours: the hub vouches for each request once (AGENTS_USER_ACT_SOCKET), so an
  agent on the computer still cannot act as you.
- At a time, for each client: 24 open pages, 12 requests, 40 things done a minute; 48 MB a request. Someone with a key can
  still spend your agents' tokens at that pace.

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

## Its pages are one document

In the apps every page is a document of its own. A hub's pages change in place (`web/acp-view/src/hub-place.ts`,
`hub-router.ts`): the address is the same as ever, so a link, a reload and the browser's Back work, and a page
seen before is drawn in the same frame, where it was read, with the words in its field. So on a hub's page:

- In a narrow window the bar (`hub-bar.tsx`) is the iPhone app's, and all the way there is on a Home Screen: Back goes to
  the page before, or, on one opened by its address, to the page above. From 900 px (`useHubWide`) it is the Mac's top
  line, "Shop › Threads › Fix the cart", and the projects stand beside the page, which takes one more stream. The side is
  for going between projects, never for a project's threads: those have a page of their own at every width.
- Ask where the page is when it matters (`useHubPlace`, `hubBase()`), never once as the code loads.
- What a page has under way is its record's (`UnderWay`, record-page.ts). An answer that comes when the user has
  gone on is said on the page it was asked on.
- After an update of the agents CLI the document is older than the hub's files. It looks now and then, and the next
  page the user goes to is then a document of its own (`loadAnew`).
- A reading of the hub that ends takes its listeners with it and draws nothing more (`stop`).

## Where it is built to grow

The design is "Shared project server"; this is the first part of its step E1. Three seams keep the rest open:

- `HubProject` (src/hub/project.ts): what a project is to the hub. `FolderProject` is a folder on
  this computer; the threads another computer runs are that computer's to work on (src/hub/runners.ts).
- `entriesSince` (src/record-host/store.ts): how a record is read from a place. Nothing in it
  is a file to a client, so records may live in other storage.
- `RecordStreams` (src/record-host/streams.ts): lines to clients, over server-sent events here. Nothing of a
  client is kept between connections, so a host may sleep, or be another one next time.

## Not there yet

- No sandboxes. That another computer of yours runs some of a project's threads is [runner.md](runner.md).
- One person: every key is the user's own.
- The Mac, Windows and iPhone apps do not connect to a hub; a browser does.
- An agent's own chat or terminal is not shown, and a link to a server an agent runs on
  `localhost` does not open on the other device.
- No notifications to a browser that is closed.
- A picture sent with an answer to a question reaches the agent but is not shown on the page.
- The hub remembers sent ids of answers to questions only while it runs; the record holds the others.
