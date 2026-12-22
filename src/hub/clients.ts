// Who may read and write a hub's projects (docs/hub.md): one key per client (a phone, a browser),
// made by hand (`agents hub link`) and taken back by hand (`agents hub unlink`). The hub keeps a
// key's hash alone, so the file gives nobody in; the key itself is shown once, in the link.
//
// A key is the user's own: what its client does on a page counts as the user's act (server.ts), as
// the app's does. So a client can do to these projects what the user can, their agents' work
// included, and nothing else on the computer.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAgentsHome } from "../paths.js";

export interface Client { id: string; name: string; hash: string; createdAt: string }

export function hubFolder(): string {
  return path.join(getAgentsHome(), "hub");
}

const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");

export class Clients {
  private known: Client[] = [];
  private readAt = "";

  constructor(private readonly file = path.join(hubFolder(), "clients.json")) {}

  /** The clients there are, read again when the file changed (a key taken back counts at once). */
  list(): Client[] {
    let stamp = "";
    try { const stat = fs.statSync(this.file); stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`; } catch { /* none yet */ }
    if (stamp === this.readAt) return this.known;
    this.readAt = stamp;
    try {
      const value: unknown = stamp ? JSON.parse(fs.readFileSync(this.file, "utf8")) : [];
      this.known = Array.isArray(value) ? value.filter((client): client is Client => typeof client?.id === "string" && typeof client?.hash === "string") : [];
    } catch { this.known = []; }
    return this.known;
  }

  /** Makes a client; its key is answered here and nowhere else. */
  add(name: string): { client: Client; key: string } {
    const id = randomBytes(4).toString("hex");
    const secret = randomBytes(24).toString("base64url");
    const client = { id, name, hash: hashOf(secret), createdAt: new Date().toISOString() };
    this.write([...this.list(), client]);
    return { client, key: `${id}.${secret}` };
  }

  /** Takes back the keys a name or an id names; answers the clients that lost theirs. */
  remove(nameOrID: string): Client[] {
    const gone = this.list().filter((client) => client.id === nameOrID || client.name === nameOrID);
    if (gone.length) this.write(this.list().filter((client) => !gone.includes(client)));
    return gone;
  }

  /** The client a key is of. */
  find(key: string | null | undefined): Client | undefined {
    const at = key?.indexOf(".") ?? -1;
    if (!key || at < 1) return undefined;
    const client = this.list().find((candidate) => candidate.id === key.slice(0, at));
    if (!client) return undefined;
    const given = Buffer.from(hashOf(key.slice(at + 1)));
    const kept = Buffer.from(client.hash);
    return given.length === kept.length && timingSafeEqual(given, kept) ? client : undefined;
  }

  private write(clients: Client[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(clients, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, this.file);
    this.readAt = "";
  }
}
