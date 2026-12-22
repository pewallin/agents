// `agents hub …` (docs/hub.md): one computer's projects read and written from other devices of the
// user's. Experimental, and off: nothing here runs unless the user starts it, and it stops with the
// command (no daemon).
import fs from "node:fs";
import path from "node:path";
import { listProjects } from "../app-control/project-list.js";
import { getProgramsDir } from "../paths.js";
import { HUB_PORT, listenAddress } from "./address.js";
import { Clients, hubFolder } from "./clients.js";
import { FolderProject } from "./project.js";
import { startHub } from "./server.js";

const USAGE = `Usage: agents hub <command>   (experimental)

  agents hub serve --project <name> [--project <name>]… [--listen tailnet] [--port ${HUB_PORT}] [--address <url>]
                        serves those projects' pages to clients that hold a key, until it is stopped (Ctrl-C)
      --all             every project of this computer
      --listen tailnet  also reached from your tailnet; without it only from this computer
      --address <url>   where clients reach it when something stands in front of it (tailscale serve)
  agents hub link [--name <client>]   makes a client's key; answers the link to open there, once
  agents hub clients                  the clients that have a key
  agents hub unlink <name|id>         takes a client's key back

A client can do to these projects what you can, their agents' work included. Treat its link as a password.`;

/** Where the hub that runs can be reached: written by serve for link. */
const servingFile = () => path.join(hubFolder(), "serving.json");

function stop(message: string): never {
  console.error(message);
  process.exit(64);
}

export function linkTo(url: string, key: string): string {
  return `${url.replace(/\/+$/, "")}/?page=projects#token=${key}`;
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
  // What the hub runs for its clients is the user's, not the pane's it was started in.
  for (const name of ["AGENTS_APP_AGENT_UUID", "AGENTS_APP_TMUX_PANE_ID", "AGENTS_USER_ACT", "AGENTS_USER_ACT_SOCKET", "TMUX_PANE"]) delete process.env[name];
  const clients = new Clients();
  const made = listProjects(getProgramsDir()).map((project) => project.program);
  const projects = chosen.programs.map((program) => new FolderProject(program, { position: made.indexOf(program) }));
  const hub = await startHub({ projects, clients, address: listen.address, port }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") return stop(`Something already listens on port ${port} (another hub?). Stop it, or pass --port.`);
    if (error.code === "EADDRNOTAVAIL") return stop(`This computer has no address ${listen.address}.`);
    throw error;
  });
  const url = given.address?.replace(/\/$/, "") ?? hub.url;
  fs.mkdirSync(hubFolder(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(servingFile(), `${JSON.stringify({ url, pid: process.pid })}\n`, { mode: 0o600 });
  console.log(`Serving ${projects.map((project) => project.listing()?.name ?? project.id).join(", ")} at ${url} until you stop it (Ctrl-C).`);
  console.log(clients.list().length ? `Clients with a key: ${clients.list().map((client) => client.name).join(", ")}.` : "No client has a key yet: `agents hub link --name Phone` makes one.");
  const end = () => {
    try { if (JSON.parse(fs.readFileSync(servingFile(), "utf8")).pid === process.pid) fs.rmSync(servingFile()); } catch { /* another's, or gone */ }
    hub.close();
    process.exit(0);
  };
  process.on("SIGINT", end);
  process.on("SIGTERM", end);
  process.on("SIGHUP", end);
  return new Promise<never>(() => { /* until a signal */ });
}

export async function runHub(words: string[]): Promise<void> {
  const [command, ...rest] = words;
  if (command === "serve") await serve(rest);
  if (command === "link") {
    const at = rest.indexOf("--name");
    const name = at >= 0 ? rest[at + 1]?.trim() : "Client";
    if (!name) stop("--name needs a name.");
    let url: string | undefined;
    try { url = JSON.parse(fs.readFileSync(servingFile(), "utf8")).url; } catch { /* none runs */ }
    if (!url) stop("No hub runs here: start one first (agents hub serve --project <name>).");
    const clients = new Clients();
    if (clients.list().some((client) => client.name === name)) stop(`${name} has a key already. Give this one another name, or take that one back: agents hub unlink ${JSON.stringify(name)}.`);
    console.log(`Open this on ${name}. It is shown once, and whoever has it can do to these projects what you can:\n\n  ${linkTo(url, clients.add(name).key)}\n`);
    return;
  }
  if (command === "clients") {
    const clients = new Clients().list();
    console.log(clients.length ? clients.map((client) => `${client.id}  ${client.name}  since ${client.createdAt.slice(0, 10)}`).join("\n") : "No client has a key.");
    return;
  }
  if (command === "unlink") {
    if (!rest[0]) stop("Name the client: agents hub unlink <name|id>.");
    const gone = new Clients().remove(rest[0]);
    if (!gone.length) stop(`No client is called ${rest[0]}.`);
    console.log(`${gone.map((client) => client.name).join(", ")} can no longer read or write here.`);
    return;
  }
  if (command === undefined || command === "help" || command === "--help") { console.log(USAGE); return; }
  stop(USAGE);
}
