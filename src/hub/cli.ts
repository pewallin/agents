// `agents hub …` (docs/hub.md): one computer's projects read and written from other devices of the
// user's. Experimental, and off: nothing here runs unless the user starts it, and it stops with the
// command, or they add a device in Agents Next, which keeps one going (kept.ts).
import path from "node:path";
import { fail } from "../app-control/output.js";
import { projectAgent } from "../app-control/project-agent.js";
import { listProjects } from "../app-control/project-list.js";
import { requireUserAct } from "../app-control/user-act.js";
import { passkeyPlace } from "../approvals/passkey.js";
import { asksAlways, cannotProve } from "../approvals/proof.js";
import { thisComputer } from "../approvals/rule.js";
import { getProgramsDir } from "../paths.js";
import { HUB_PORT, listenAddress } from "./address.js";
import { Clients } from "./clients.js";
import { forgetCaller, inviteDevice, keepHub, noteServing, reachedAt, serveKept, serving } from "./kept.js";
import { FolderProject } from "./project.js";
import { startHub } from "./server.js";

const USAGE = `Usage: agents hub <command>   (experimental)

  agents hub serve --project <name> [--project <name>]… [--listen tailnet] [--port ${HUB_PORT}] [--address <url>]
                        serves those projects' pages to clients that hold a key, until it is stopped (Ctrl-C)
      --all             every project of this computer
      --listen tailnet  also reached from your tailnet; without it only from this computer
      --address <url>   where clients reach it when something stands in front of it (tailscale serve)
  agents hub link [--name <client>]   a link to open on another device, once, within ten minutes: it gets a key
      --runner --project <name>       a link that has another computer of yours run agents for that project
                                      (\`agents runner join\` there); named as its coordinator will call it
  agents hub clients [--json]         the clients that have a key, and when each was last here
  agents hub unlink <name|id> [--json]   takes a client's key back
  agents hub open <id> --project <folder>…|--all --json   changes which projects a client opens

What Agents Next's Settings › Access runs, for a hub it keeps going while a device has a key:
  agents hub invite [--project <folder>]… [--approve] [--get-address] --json   a link for a device that says its own name
  agents hub may <id> approve|reply --json   whether a device approves what agents ask, with its passkey
  agents hub keep --json                 has that hub run, or not, as the devices have it

A client can read and write in these projects as you do, and so steer what their agents do on this computer. It
can refuse what an agent asks leave to do, and allow it only from a device you let approve in
Agents Next (docs/approvals.md). Give no key to a device or a person you would not let sit at it.`;

/** A time as the user's clock has it: 2026-12-23 08:15. */
function localTime(at: string): string {
  const time = new Date(at);
  return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16).replace("T", " ");
}

function stop(message: string): never {
  console.error(message);
  process.exit(64);
}

/** The invitation goes after the #, which a browser sends to no server. */
export function linkTo(url: string, invitation: string): string {
  return `${url.replace(/\/+$/, "")}/?page=projects#pair=${invitation}`;
}

/** A runner's link says which it is, so a browser that opens it does not take it for its own. */
export function runnerLink(url: string, invitation: string): string {
  return `${url.replace(/\/+$/, "")}/#runner=${invitation}`;
}

/** The projects `--project` names, by name or folder; an error names what there is. */
export function chosenProjects(names: string[], all: boolean, dir = getProgramsDir()): { programs: string[] } | { error: string } {
  const listed = listProjects(dir).filter((project) => !project.archived);
  const has = listed.length ? `This computer has: ${listed.map((project) => project.name).join(", ")}.` : "This computer has no projects yet.";
  if (all) return listed.length ? { programs: listed.map((project) => project.program) } : { error: has };
  if (!names.length) return { error: `Name the projects to serve (--project <name>, or --all). ${has}` };
  const programs: string[] = [];
  for (const name of names) {
    const folder = listed.filter((project) => path.basename(project.program) === name || project.program === path.resolve(name));
    const found = folder.length ? folder : listed.filter((project) => project.name === name);
    if (!found.length) return { error: `No project is called ${name}. ${has}` };
    if (found.length > 1) return { error: `Several projects are called ${name}; name its folder: ${found.map((project) => path.basename(project.program)).join(", ")}.` };
    if (!programs.includes(found[0].program)) programs.push(found[0].program);
  }
  return { programs };
}

async function serve(words: string[]): Promise<never> {
  if (words[0] === "--kept") return serveKept();
  const names: string[] = [];
  const given: Record<string, string> = {};
  let all = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--all") { all = true; continue; }
    const value = words[index + 1];
    if (!["--project", "--listen", "--port", "--address"].includes(word) || value === undefined || value.startsWith("--")) stop(`${word}: not understood.\n\n${USAGE}`);
    if (word === "--project") names.push(value); else given[word.slice(2)] = value;
    index += 1;
  }
  const listen = listenAddress(given.listen);
  if ("error" in listen) stop(listen.error);
  const port = given.port === undefined ? HUB_PORT : Number(given.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) stop(`${given.port} is no port.`);
  if (given.address !== undefined && !/^https?:\/\/[^/]+\/?$/.test(given.address)) stop("--address is where clients reach the hub, as https://name.");
  const chosen = chosenProjects(names, all);
  if ("error" in chosen) stop(chosen.error);
  forgetCaller();
  const clients = new Clients();
  const made = listProjects(getProgramsDir()).map((project) => project.program);
  const projects = chosen.programs.map((program) => new FolderProject(program, { position: made.indexOf(program), clients }));
  const hub = await startHub({ projects, chosen: !all, clients, address: listen.address, port, at: () => given.address?.replace(/\/$/, ""), terminal: cannotProve() === undefined }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") return stop(`Something already listens on port ${port} (another hub?). Stop it, or pass --port.`);
    if (error.code === "EADDRNOTAVAIL") return stop(`This computer has no address ${listen.address}.`);
    throw error;
  });
  const url = given.address?.replace(/\/$/, "") ?? hub.url;
  const forget = noteServing(url);
  console.log(`Serving ${projects.map((project) => project.listing()?.name ?? project.id).join(", ")} at ${url} until you stop it (Ctrl-C).`);
  console.log(clients.list().length ? `Clients with a key: ${clients.list().map((client) => client.name).join(", ")}.` : "No client has a key yet: `agents hub link --name Phone` makes a link for one.");
  const end = () => {
    forget();
    hub.close();
    process.exit(0);
  };
  process.on("SIGINT", end);
  process.on("SIGTERM", end);
  process.on("SIGHUP", end);
  return new Promise<never>(() => { /* until a signal */ });
}

/** Whoever says yes acts as this computer's user, so which device may is theirs to say, in the app. */
async function usersToChange(approve: boolean): Promise<void> {
  if (await requireUserAct() !== "computer") fail(2, "userActRefused", "Only the user lets a device approve. Ask them to do it in Settings › Access.");
  if (approve && asksAlways()) fail(2, "password", `Every yes takes the password of ${thisComputer()}, which a device can not give.`);
}

export async function runHub(words: string[]): Promise<void> {
  const [command, ...rest] = words;
  if (command === "serve") await serve(rest);
  if (command === "link") {
    const flag = (word: string) => { const at = rest.indexOf(word); return at >= 0 ? rest[at + 1]?.trim() ?? "" : undefined; };
    const runner = rest.includes("--runner");
    const name = flag("--name") ?? (runner ? "Runner" : "Client");
    if (!name) stop("--name needs a name.");
    const url = serving()?.url;
    if (!url) stop("No hub runs here: start one first (agents hub serve --project <name>).");
    if (projectAgent()) stop("A project's agent makes no links to a hub: whoever opens one acts as the user. Ask the user to run it.");
    const clients = new Clients();
    if (clients.list().some((client) => client.name === name)) stop(`${name} has a key already. Give this one another name, or take that one back: agents hub unlink ${JSON.stringify(name)}.`);
    if (runner) {
      const project = flag("--project");
      const chosen = chosenProjects(project ? [project] : [], false);
      if ("error" in chosen) stop(chosen.error);
      console.log(`Run this on ${name}, in your checkout there, within ten minutes. It works once:\n\n  agents runner join '${runnerLink(url, clients.invite(name, Date.now(), { runner: path.basename(chosen.programs[0]) }))}' --folder .\n`);
      return;
    }
    console.log(`Open this on ${name} within ten minutes. It works once:\n\n  ${linkTo(url, clients.invite(name))}\n`);
    return;
  }
  if (command === "clients") {
    const clients = new Clients();
    const seen = clients.seen();
    // For an app's Settings: who is let in, never what a key is made of.
    // A client's Home Screen app is the client: seen when either was.
    const own = clients.list().filter((client) => client.of === undefined);
    for (const { id, of } of clients.list()) if (of !== undefined && seen[id] && !(seen[of] > seen[id])) seen[of] = seen[id];
    const invited = clients.invited().filter((link) => link.of === undefined);
    if (rest[0] === "--json") {
      const projects = listProjects(getProgramsDir()).filter((project) => !project.archived).map(({ program, name }) => ({ id: path.basename(program), name }));
      console.log(JSON.stringify({ ok: true, result: {
        clients: own.map(({ id, name, createdAt, runner, projects, approves }) => ({ id, name, createdAt, ...(runner ? { runner } : {}), ...(projects ? { projects } : {}), ...(approves && !asksAlways() ? { approves: true } : {}), ...(seen[id] ? { seenAt: seen[id] } : {}) })),
        invited: invited.map(({ id, name, until }) => ({ id, name, until })),
        projects,
        // A device makes a passkey only for a page with a name of its own, over https.
        mayApprove: passkeyPlace(reachedAt()) !== undefined,
      } }));
      return;
    }
    const lines = [
      ...own.map((client) => `${client.id}  ${client.name}  ${client.runner ? `runs agents for ${client.runner}, ` : ""}since ${client.createdAt.slice(0, 10)}, ${seen[client.id] ? `last here ${localTime(seen[client.id])}` : "not here yet"}`),
      ...invited.map((link) => `${link.id}  ${link.name}  has a link not opened yet, good until ${localTime(link.until)}`),
    ];
    console.log(lines.join("\n") || "No client has a key.");
    return;
  }
  if (command === "unlink") {
    if (!rest[0]) stop("Name the client: agents hub unlink <name|id>.");
    const gone = new Clients().remove(rest[0]);
    if (rest[1] === "--json") {
      if (!gone.length) fail(4, "gone", `No client is called ${rest[0]}.`);
      console.log(JSON.stringify({ ok: true, result: {} }));
      return;
    }
    if (!gone.length) stop(`No client is called ${rest[0]}.`);
    console.log(`${[...new Set(gone.map((client) => client.name))].join(", ")} can no longer read or write here.`);
    return;
  }
  if (command === "may") {
    const [id, to] = rest;
    if (!id || !["approve", "reply"].includes(to)) fail(64, "usage", "Name the device, and approve or reply.");
    await usersToChange(to === "approve");
    if (to === "approve" && !passkeyPlace(reachedAt())) fail(2, "address", "Devices approve only over https, at a name of this computer's.");
    if (!new Clients().may(id, to === "approve")) fail(4, "gone", "That device is no longer let in.");
    console.log(JSON.stringify({ ok: true, result: {} }));
    return;
  }
  if (command === "open" || command === "invite" || command === "keep") {
    if (projectAgent()) fail(2, "userActRefused", "Only the user lets a device in. Ask them to do it in Settings › Access.");
    if (command === "keep") { console.log(JSON.stringify({ ok: true, result: await keepHub() })); process.exit(0); }
    const known = new Set(listProjects(getProgramsDir()).map((project) => path.basename(project.program)));
    const projects = rest.flatMap((word, index) => (rest[index - 1] === "--project" ? [word] : []));
    const unknown = projects.find((project) => !known.has(project));
    if (unknown !== undefined) fail(4, "gone", `This computer has no project ${unknown}.`);
    if (command === "open") {
      if (!projects.length && !rest.includes("--all")) fail(64, "usage", "Name the projects it opens (--project <folder>), or --all.");
      if (!new Clients().open(rest[0], projects.length ? projects : undefined)) fail(4, "gone", "That device is no longer let in.");
      console.log(JSON.stringify({ ok: true, result: {} }));
      return;
    }
    const approve = rest.includes("--approve");
    if (approve) await usersToChange(true);
    const invited = await inviteDevice({ ...(projects.length ? { projects } : {}), approve, mayGetAddress: rest.includes("--get-address"), linkTo });
    console.log(JSON.stringify({ ok: true, result: invited }));
    // Nothing is waited for: the hub it started is a process of its own.
    process.exit(0);
  }
  if (command === undefined || command === "help" || command === "--help") { console.log(USAGE); return; }
  stop(USAGE);
}
