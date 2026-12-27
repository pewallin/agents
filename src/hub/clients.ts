// Who may read and write a hub's projects (docs/hub.md): one key per client (a phone, a browser),
// asked for by hand (`agents hub link`) and taken back by hand (`agents hub unlink`). The hub keeps a
// key's hash alone, so the file gives nobody in.
//
// A link carries no key. It carries an invitation, good once and for ten minutes, which the page
// changes for a key of its own (POST /api/pair): a link left in a chat, a browser's history or a
// terminal's scrollback, where an agent could read it, lets nobody in afterwards.
//
// A key is the user's own: what its client does on a page counts as the user's act (project.ts), as
// the app's does. So a client can do to these projects what the user can, their agents' work
// included.
//
// A runner's key (docs/runner.md) is another kind: it takes work for one project and brings back what
// came of it, and opens nothing else here. It is never sent: each request is signed with it, and each
// answer proves that it comes from here (src/runner/proof.ts).
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withRecordLock } from "../app-control/record.js";
import type { Passkey } from "../approvals/passkey.js";
import { getAgentsHome } from "../paths.js";
import { askedBy, hashOf, proofOf, sameProof } from "../runner/proof.js";

/** What a key is for: a client's pages, or (`runner`) one project's work on another computer. */
interface Kind {
  runner?: string;
  /** The projects it opens, by their ids; every one the hub serves when it says none. */
  projects?: string[];
  /** The client whose Home Screen app this is: it opens what that one opens, and goes with it. */
  of?: string;
}
export interface Client extends Kind {
  id: string; name: string; hash: string; createdAt: string;
  /** The user let it approve, at this computer: with the one passkey it then made (approving.ts). */
  approves?: { since: string; passkey?: Passkey };
}
/** A link not opened yet. With `asks` the device that opens it says its own name. */
export interface Invitation extends Kind { id: string; name: string; hash: string; until: string; asks?: boolean; /** The device may approve, once it has made its passkey. */ approve?: boolean }

/** How long a link can be opened. */
export const INVITED_MS = 10 * 60_000;
/** How often a client that is here is written down as seen. */
const SEEN_MS = 60_000;
/** How many runners' keys that were taken back are remembered, to tell those runners so. */
const GONE_KEPT = 50;
/** How long the link for a client's Home Screen app is good, which its page names once, as it opens: the
 *  user may add the app any time after. Whoever has it had the client's own key. */
const HOME_MS = 24 * 60 * 60_000;
/** How many of them a client has at once, one for each page it opens. */
const HOME_LINKS = 10;

/** What a device calls itself, as a row can show it. */
function deviceName(given: unknown): string {
  const name = typeof given === "string" ? given.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 40).trim() : "";
  return name || "Browser";
}

/** The name with a number when another has it: "Safari on iPhone 2". */
function unlike(name: string, taken: string[]): string {
  for (let number = 1; ; number += 1) {
    const each = number === 1 ? name : `${name} ${number}`;
    if (!taken.includes(each)) return each;
  }
}

export function hubFolder(): string {
  return path.join(getAgentsHome(), "hub");
}

/** The one of `kept` a key or an invitation (`id.secret`) is of. */
function named<T extends { id: string; hash: string }>(kept: T[], key: string | null | undefined): T | undefined {
  const at = key?.indexOf(".") ?? -1;
  if (!key || at < 1) return undefined;
  const found = kept.find((each) => each.id === key.slice(0, at));
  if (!found) return undefined;
  const given = Buffer.from(hashOf(key.slice(at + 1)));
  const own = Buffer.from(found.hash);
  return given.length === own.length && timingSafeEqual(given, own) ? found : undefined;
}

function fresh(): { id: string; secret: string } {
  return { id: randomBytes(4).toString("hex"), secret: randomBytes(24).toString("base64url") };
}

export class Clients {
  private known: Client[] = [];
  private readAt = "";
  private readonly folder: string;
  private readonly seenAt = new Map<string, number>();

  constructor(private readonly file = path.join(hubFolder(), "clients.json")) {
    this.folder = path.dirname(file);
  }

  /** The clients there are, read again when the file changed (a key taken back counts at once). */
  list(): Client[] {
    let stamp = "";
    try { const stat = fs.statSync(this.file); stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`; } catch { /* none yet */ }
    if (stamp === this.readAt) return this.known;
    this.readAt = stamp;
    this.known = this.read<Client>("clients.json");
    return this.known;
  }

  /** The links that can still be opened. */
  invited(now = Date.now()): Invitation[] {
    return this.read<Invitation>("invited.json").filter((invitation) => Date.parse(invitation.until) > now);
  }

  /** When each client was last here, by its id. */
  seen(): Record<string, string> {
    try { return JSON.parse(fs.readFileSync(path.join(this.folder, "seen.json"), "utf8")) as Record<string, string>; } catch { return {}; }
  }

  /** Notes that a client is here, at most once a minute. */
  saw(client: Client, now = Date.now()): void {
    if (now - (this.seenAt.get(client.id) ?? 0) < SEEN_MS) return;
    this.seenAt.set(client.id, now);
    const before = this.seen();
    const kept = Object.fromEntries(this.list().flatMap(({ id }) => (before[id] ? [[id, before[id]]] : [])));
    try { this.write("seen.json", { ...kept, [client.id]: new Date(now).toISOString() }); } catch { /* told the next time */ }
  }

  /** Invites a client: what its link carries, said here and nowhere else. A name has one link at a time. */
  invite(name: string, now = Date.now(), kind: Kind & { asks?: boolean; approve?: boolean } = {}): string {
    const { id, secret } = fresh();
    this.change(() => this.write("invited.json", [...this.invited(now).filter((other) => other.of !== undefined || other.name !== name), { id, name, ...kind, hash: hashOf(secret), until: new Date(now + INVITED_MS).toISOString() }]));
    return `${id}.${secret}`;
  }

  /** Invites the Home Screen app of a client's page: an app there has nothing of what the browser
   *  keeps, and is no device of its own. */
  inviteHome(client: Client, now = Date.now()): string {
    const of = client.of ?? client.id;
    const { id, secret } = fresh();
    this.change(() => {
      const open = this.invited(now);
      const kept = new Set(open.filter((other) => other.of === of).slice(1 - HOME_LINKS));
      this.write("invited.json", [...open.filter((other) => other.of !== of || kept.has(other)), { id, name: client.name, of, hash: hashOf(secret), until: new Date(now + HOME_MS).toISOString() }]);
    });
    return `${id}.${secret}`;
  }

  /** Lets in the client an invitation is of, once; undefined when it is used, too old or none.
   *  `device` is what it calls itself; `served` the projects of a hub started for those alone. */
  accept(invitation: unknown, now = Date.now(), { device, served }: { device?: unknown; served?: string[] } = {}): { client: Client; key: string } | undefined {
    if (typeof invitation !== "string" || invitation.length > 200 || !named(this.invited(now), invitation)) return undefined;
    return this.change(() => {
      const open = this.invited(now);
      const taken = named(open, invitation);
      if (!taken || taken.runner !== undefined) return undefined;
      const clients = this.read<Client>("clients.json");
      if (taken.of !== undefined && !clients.some((client) => client.id === taken.of)) return undefined;
      const name = taken.asks ? unlike(deviceName(device), clients.map((client) => client.name)) : taken.name;
      return this.take({ ...taken, name, ...(taken.projects ?? served ? { projects: taken.projects ?? served } : {}) }, open, now);
    });
  }

  /** The device a client is of, as it stands now: itself, or the one whose Home Screen app it is. */
  device(client: Client): Client | undefined {
    return this.list().find((each) => each.id === (client.of ?? client.id));
  }

  /** Lets a device approve, or only reply; false when there is no such one. Turned on again it makes a new passkey. */
  may(id: string, approve: boolean, now = Date.now()): boolean {
    return this.changeOne(id, (own) => {
      if (!approve) delete own.approves;
      else own.approves ??= { since: new Date(now).toISOString() };
      return true;
    });
  }

  /** Keeps the passkey a device made, the first since the user let it approve. */
  keepPasskey(id: string, passkey: Passkey): boolean {
    return this.changeOne(id, (own) => {
      if (!own.approves || own.approves.passkey) return false;
      own.approves.passkey = passkey;
      return true;
    });
  }

  /** No device approves any longer, nor one that has a link. */
  onlyReply(): void {
    if (!this.list().some((client) => client.approves) && !this.invited().some((link) => link.approve)) return;
    this.change(() => {
      this.write("invited.json", this.invited().map(({ approve: _approve, ...link }) => link));
      this.write("clients.json", this.read<Client>("clients.json").map(({ approves: _approves, ...client }) => client));
      this.readAt = "";
    });
  }

  /** Whether a client that has a key now opens a project. */
  opens(client: Client, project: string): boolean {
    const own = this.device(client);
    return own !== undefined && own.runner === undefined && (own.projects === undefined || own.projects.includes(project));
  }

  /** Changes what a client opens (every project without any named); false when there is no such one. */
  open(id: string, projects: string[] | undefined): boolean {
    return this.changeOne(id, (own) => {
      delete own.projects;
      if (projects) own.projects = projects;
      return true;
    });
  }

  /** Changes what is kept of one device; nothing when `work` answers false. */
  private changeOne(id: string, work: (own: Client) => boolean): boolean {
    return this.change(() => {
      const clients = this.read<Client>("clients.json");
      const own = clients.find((client) => client.id === id && client.runner === undefined && client.of === undefined);
      if (!own || !work(own)) return false;
      this.write("clients.json", clients);
      this.readAt = "";
      return true;
    });
  }

  /** The same for a computer that runs agents: it shows that it has the link without sending it, and
   *  `proof` shows it that the key comes from the hub that made the link. */
  acceptRunner({ invited, word, proof }: { invited?: unknown; word?: unknown; proof?: unknown }, now = Date.now()): { client: Client; key: string; proof: string } | undefined {
    if (typeof word !== "string" || word.length > 200) return undefined;
    return this.change(() => {
      const open = this.invited(now);
      const taken = open.find((each) => each.id === invited && each.runner !== undefined && sameProof(proof, proofOf(each.hash, "join", word)));
      if (!taken) return undefined;
      const made = this.take(taken, open, now);
      return { ...made, proof: proofOf(taken.hash, "joined", word, made.key) };
    });
  }

  private take(taken: Invitation, open: Invitation[], now: number): { client: Client; key: string } {
    this.write("invited.json", open.filter((other) => other.id !== taken.id));
    const { runner, projects, of, approve } = taken;
    return this.make(taken.name, now, { ...(approve ? { approves: { since: new Date(now).toISOString() } } : {}), ...(runner !== undefined ? { runner } : {}), ...(projects && of === undefined ? { projects } : {}), ...(of !== undefined ? { of } : {}) });
  }

  /** Makes a client; its key is answered here and nowhere else. */
  add(name: string, kind: Kind = {}): { client: Client; key: string } {
    return this.change(() => this.make(name, Date.now(), kind));
  }

  /** Takes back the keys (and the unopened links) a name or an id names, their Home Screen apps' too;
   *  answers whose. */
  remove(nameOrID: string): Array<Client | Invitation> {
    return this.change(() => {
      const clients = this.read<Client>("clients.json");
      const links = this.invited();
      const named = (each: { id: string; name: string }) => each.id === nameOrID || each.name === nameOrID;
      const own = new Set(clients.filter(named).map((client) => client.id));
      const is = (each: { id: string; name: string; of?: string }) => named(each) || (each.of !== undefined && own.has(each.of));
      const gone = [...clients.filter(is), ...links.filter(is)];
      const runners = clients.filter((client) => is(client) && client.runner !== undefined);
      if (runners.length) this.write("gone.json", [...this.read<Client>("gone.json"), ...runners].slice(-GONE_KEPT));
      if (clients.some(is)) { this.write("clients.json", clients.filter((client) => !is(client))); this.readAt = ""; }
      if (links.some(is)) this.write("invited.json", links.filter((link) => !is(link)));
      return gone;
    });
  }

  /** The client a key is of. */
  find(key: string | null | undefined): Client | undefined {
    return named(this.list(), key);
  }

  /** The runner a signed request is of, and the proof its answer carries. */
  signed(authorization: string | undefined, method: string, target: string): { client: Client; proof: string } | undefined {
    return askedBy(this.list().filter((client) => client.runner !== undefined), authorization, method, target);
  }

  /** The proof for a runner whose key was taken back: that it is this hub that says so, not whatever
   *  else answers at its address. It opens nothing. */
  refusal(authorization: string | undefined, method: string, target: string): string | undefined {
    return authorization?.startsWith("Agents ") ? askedBy(this.read<Client>("gone.json"), authorization, method, target)?.proof : undefined;
  }

  private make(name: string, now = Date.now(), kind: Kind & Pick<Client, "approves"> = {}): { client: Client; key: string } {
    const { id, secret } = fresh();
    const client = { id, name, ...kind, hash: hashOf(secret), createdAt: new Date(now).toISOString() };
    this.write("clients.json", [...this.read<Client>("clients.json"), client]);
    this.readAt = "";
    return { client, key: `${id}.${secret}` };
  }

  /** One change at a time, whoever makes it (the hub, or a command beside it): a key taken back
   *  never comes back with another's change. */
  private change<T>(work: () => T): T {
    fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    return withRecordLock(this.folder, work);
  }

  private read<T extends { id: string; hash: string }>(file: string): T[] {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(path.join(this.folder, file), "utf8"));
      return Array.isArray(value) ? value.filter((each): each is T => typeof each?.id === "string" && typeof each?.hash === "string") : [];
    } catch { return []; }
  }

  private write(file: string, value: unknown): void {
    const target = path.join(this.folder, file);
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, target);
  }
}
