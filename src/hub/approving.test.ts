import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendEntry, readRecord, recordDir } from "../app-control/record.js";
import { passkeyPlace, Questions } from "../approvals/passkey.js";
import * as proof from "../approvals/proof.js";
import type { CommandRunner } from "../record-host/actions.js";
import { Clients } from "./clients.js";
import { FolderProject } from "./project.js";
import { startHub, type Hub } from "./server.js";

const AT = "https://mini.tail1.ts.net";
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest();

/** A phone's passkey, as WebAuthn has a device make and use one. */
class Phone {
  readonly id = randomBytes(20);
  private readonly key: KeyObject;
  readonly spki: string;
  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.key = privateKey;
    this.spki = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  }
  private said(type: string, challenge: string, origin = AT) { return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false })); }
  make(challenge: string, { host = "mini.tail1.ts.net", flags = 0x45, origin = AT } = {}) {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(this.id.length);
    return {
      id: this.id.toString("base64url"), key: this.spki, clientData: this.said("webauthn.create", challenge, origin).toString("base64url"),
      authenticator: Buffer.concat([sha(host), Buffer.from([flags]), Buffer.alloc(4), Buffer.alloc(16), length, this.id]).toString("base64url"),
    };
  }
  yes(challenge: string, { host = "mini.tail1.ts.net", flags = 0x05, origin = AT, type = "webauthn.get" } = {}) {
    const data = Buffer.concat([sha(host), Buffer.from([flags]), Buffer.alloc(4)]);
    const clientData = this.said(type, challenge, origin);
    return { id: this.id.toString("base64url"), authenticator: data.toString("base64url"), clientData: clientData.toString("base64url"), signature: sign("sha256", Buffer.concat([data, sha(clientData)]), this.key).toString("base64url") };
  }
}

let root: string;
let hub: Hub | undefined;
const realHome = process.env.HOME;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agents-approving-"))); process.env.HOME = root; });
afterEach(() => { hub?.close(); hub = undefined; vi.restoreAllMocks(); process.env.HOME = realHome; fs.rmSync(root, { recursive: true, force: true }); });

const ASK = { text: "May it: npm test?", options: ["Allow", "Always npm test", "Reject"], kinds: ["allow_once", "allow_always", "reject_once"], tool: { title: "npm test", kind: "execute", rawInput: { command: "npm test" } } };
const SHOWN = { text: ASK.text, options: ASK.options, tool: ASK.tool };

async function serving(at = AT) {
  const program = path.join(root, "projects", "shop");
  fs.mkdirSync(program, { recursive: true });
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder: program }));
  const ask = (card: string, more = {}) => appendEntry(recordDir(program), { kind: "card", card, ask: "permission", ...ASK, ...more } as never);
  ask("c1");
  const clients = new Clients(path.join(root, "hub", "clients.json"));
  const { client, key } = clients.add("Phone");
  /** What each command was vouched as, by the socket the real one asks. */
  const ran: Array<{ words: string[]; by: string }> = [];
  const run: CommandRunner = async (words, { env, input }) => {
    const { verifyOverSocket } = await import("../app-control/user-act.js");
    const answer = await verifyOverSocket(env!.AGENTS_USER_ACT_SOCKET!, String(input).trim()) as { verified: boolean; by?: string };
    ran.push({ words, by: answer.verified ? answer.by ?? "computer" : "nobody" });
    return { stdout: JSON.stringify({ ok: true, result: {} }) } as never;
  };
  hub = await startHub({ projects: [new FolderProject(program, { run, keep: async () => {} })], clients, address: "127.0.0.1", port: 0, at: () => at });
  const post = async (address: string, body: unknown, own = key) => (await fetch(`${hub!.url}${address}`, { method: "POST", headers: { Authorization: `Bearer ${own}` }, body: JSON.stringify(body) })).json() as Promise<Record<string, string>>;
  const setUp = async (phone: Phone) => post("/api/passkey", phone.make((await post("/api/passkey/ask", {})).challenge));
  const asked = (more = {}) => post("/p/shop/api/approve/ask", { record: "coordinator", card: "c1", option: "Allow", shown: SHOWN, ...more });
  return { program, ask, clients, client, key, ran, post, setUp, asked };
}

/** What the page's stream tells of the device as it starts. */
async function told(key: string): Promise<unknown> {
  const stop = new AbortController();
  const reader = (await fetch(`${hub!.url}/p/shop/api/record/events?record=coordinator`, { headers: { Authorization: `Bearer ${key}` }, signal: stop.signal })).body!.getReader();
  let text = "";
  while (!text.includes('"ready"')) text += new TextDecoder().decode((await reader.read()).value);
  stop.abort();
  return text.split("\n\n").filter((each) => each.startsWith("data: ")).map((each) => JSON.parse(each.slice(6))).find((line) => line.type === "host")?.approves;
}

describe("a device that may approve", () => {
  it("makes one passkey once the user turned it on, and its yes counts as from the computer", async () => {
    const { clients, client, key, ran, post, setUp, asked } = await serving();
    const phone = new Phone();
    expect(await told(key)).toBeUndefined();
    expect(await setUp(phone)).toMatchObject({ refused: expect.stringContaining("can not approve") });
    expect(clients.may(client.id, true)).toBe(true);
    expect(await told(key)).toBe("set-up");
    expect(await asked()).toMatchObject({ refused: expect.any(String) });
    expect(await setUp(phone)).toEqual({});
    expect(await told(key)).toBe("ready");
    // One passkey for each time it is turned on.
    expect(await setUp(new Phone())).toMatchObject({ refused: expect.any(String) });

    const { challenge, host, id } = await asked();
    expect({ host, id }).toEqual({ host: "mini.tail1.ts.net", id: phone.id.toString("base64url") });
    const yes = phone.yes(challenge);
    expect(await post("/p/shop/api/approve", yes)).toEqual({});
    expect(ran).toHaveLength(1);
    expect(ran[0].by).toBe("computer");
    expect(ran[0].words).toEqual(expect.arrayContaining(["project", "send", "coordinator", "Allow", "--card", "c1"]));
    // The same again is worth nothing.
    expect(await post("/p/shop/api/approve", yes)).toMatchObject({ refused: expect.any(String) });
    // All else it does counts as from the project alone, as before.
    await post("/p/shop/api/record", { op: "action", action: "send", record: "coordinator", text: "Allow", card: "c1" });
    expect(ran.map((each) => each.by)).toEqual(["computer", "project"]);

    clients.may(client.id, false);
    expect(await told(key)).toBeUndefined();
    expect(await asked()).toMatchObject({ refused: expect.any(String) });
    // Turned on again, the old passkey is no longer one.
    clients.may(client.id, true);
    expect(await told(key)).toBe("set-up");
  });

  it("is taken at nothing less than its own signature of exactly this, with the user seen", async () => {
    const { clients, client, ran, post, setUp, asked, ask, program } = await serving();
    clients.may(client.id, true);
    const phone = new Phone();
    const start = async () => (await post("/api/passkey/ask", {})).challenge;
    for (const wrong of [phone.make(await start(), { flags: 0x41 }), phone.make(await start(), { host: "evil.example" }), phone.make(await start(), { origin: "https://evil.example" }), phone.make("AAAA"), { ...phone.make(await start()), id: "AAAA" }, { ...phone.make(await start()), key: "AAAA" }]) {
      expect(await post("/api/passkey", wrong)).toMatchObject({ refused: expect.any(String) });
    }
    expect(await setUp(phone)).toEqual({});
    const other = new Phone();
    const sent = async (make: (challenge: string) => object) => post("/p/shop/api/approve", make((await asked()).challenge));
    for (const wrong of [
      (challenge: string) => phone.yes(challenge, { flags: 0x01 }),
      (challenge: string) => phone.yes(challenge, { host: "evil.example" }),
      (challenge: string) => phone.yes(challenge, { origin: "https://evil.example" }),
      (challenge: string) => phone.yes(challenge, { type: "webauthn.create" }),
      (challenge: string) => other.yes(challenge),
      (challenge: string) => ({ ...other.yes(challenge), id: phone.id.toString("base64url") }),
      () => phone.yes("AAAA"),
      () => ({}),
    ]) expect(await sent(wrong)).toMatchObject({ refused: expect.any(String) });
    // Another device's question is not this one's to answer.
    const { client: second, key: secondKey } = clients.add("Tablet");
    clients.may(second.id, true);
    await post("/api/passkey", other.make((await post("/api/passkey/ask", {}, secondKey)).challenge), secondKey);
    expect(await post("/p/shop/api/approve", other.yes((await asked()).challenge), secondKey)).toMatchObject({ refused: expect.any(String) });
    // What it does not show, no yes to, and none to a no, to a thread that is not, or to one that was answered meanwhile.
    for (const more of [{ shown: { ...SHOWN, text: "May it: ls?" } }, { shown: undefined }, { option: "Reject" }, { option: "Else" }, { card: "c9" }, { record: "t9" }]) expect(await asked(more)).toMatchObject({ refused: expect.any(String) });
    const { challenge } = await asked();
    appendEntry(recordDir(program), { kind: "answer", card: "c1", choice: "Reject" } as never);
    ask("c2");
    expect(await post("/p/shop/api/approve", phone.yes(challenge))).toEqual({ refused: "That question is no longer open." });
    expect(ran).toEqual([]);
    expect(readRecord(recordDir(program)).filter((entry) => entry.kind === "answer")).toHaveLength(1);
  });

  it("is its Home Screen app too", async () => {
    const { clients, client, post, setUp, asked } = await serving();
    clients.may(client.id, true);
    const phone = new Phone();
    await setUp(phone);
    const { key } = clients.accept(clients.inviteHome(client))!;
    expect(await told(key)).toBe("ready");
    const { challenge } = await post("/p/shop/api/approve/ask", { record: "coordinator", card: "c1", option: "Always npm test", shown: SHOWN }, key);
    expect(await post("/p/shop/api/approve", phone.yes(challenge), key)).toEqual({});
    expect(await asked()).toHaveProperty("challenge");
  });

  it("only replies while every yes takes the password, and where a page has no name over https", async () => {
    const { clients, client, key } = await serving("http://100.64.1.2:7717");
    clients.may(client.id, true);
    expect(await told(key)).toBeUndefined();
    hub!.close();
    const named = await serving();
    named.clients.may(named.client.id, true);
    expect(await told(named.key)).toBe("set-up");
    vi.spyOn(proof, "asksAlways").mockReturnValue(true);
    expect(await told(named.key)).toBeUndefined();
    const link = named.clients.invite("Tablet", Date.now(), { approve: true });
    named.clients.onlyReply();
    expect(named.clients.accept(link)!.client.approves).toBeUndefined();
    vi.restoreAllMocks();
    expect(await told(named.key)).toBeUndefined();
  });
});

it("a passkey is for a name over https", () => {
  expect(passkeyPlace("https://mini.tail1.ts.net:8443/")).toEqual({ origin: "https://mini.tail1.ts.net:8443", host: "mini.tail1.ts.net" });
  expect(passkeyPlace("http://localhost:7717")?.host).toBe("localhost");
  for (const none of [undefined, "", "http://mini.local:7717", "https://100.64.1.2", "https://[fd7a::1]"]) expect(passkeyPlace(none)).toBeUndefined();
});

it("a question is answered once, in time, and a client has only so many", () => {
  const questions = new Questions<number>();
  const first = questions.ask("a", 1, "x", 0);
  expect(questions.take("b", first, 1)).toBeUndefined();
  expect(questions.take("a", first, 1)).toBe(1);
  expect(questions.take("a", first, 1)).toBeUndefined();
  expect(questions.take("a", questions.ask("a", 2, "x", 0), 10 * 60_000)).toBeUndefined();
  const many = Array.from({ length: 9 }, (_, index) => questions.ask("a", index, "x", 0));
  expect(questions.take("a", many[0], 1)).toBeUndefined();
  expect(questions.take("a", many[8], 1)).toBe(8);
});
