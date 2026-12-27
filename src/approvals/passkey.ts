// A yes given on a device the user let approve (docs/approvals.md): a passkey of that device's, which it
// uses only once it has seen the user's face or finger, or taken the device's code. What it signs names
// the exact request and its answer, and a number used once, so a signature is worth nothing for anything
// else, or a second time. The check is here; which devices there are, the hub knows (src/hub/clients.ts).
//
// WebAuthn, level 2 (https://www.w3.org/TR/webauthn-2/), sections 7.1 and 7.2. No attestation is asked
// for: what the user turned on is the device that holds the client's key, whatever it is made of.
import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";

/** A device's passkey as the hub keeps it: nothing here signs. */
export interface Passkey { id: string; /** Its public key, SPKI in base64url. */ key: string; /** The host it is for. */ host: string }
/** Where a page is: a passkey is for one host, and answers a page of it alone. */
export interface Place { origin: string; host: string }

/** How long a question for the device stands: the user looks at it and at the phone's own sheet. */
const GOOD_MS = 3 * 60_000;
/** How many a client has at once. */
const MOST = 8;

const digest = (text: string | Buffer) => createHash("sha256").update(text).digest();
const bytes = (given: unknown, most = 8192) => (typeof given === "string" && given.length <= most && /^[\w-]+$/.test(given) ? Buffer.from(given, "base64url") : undefined);

/** Where devices reach a page, if a passkey can be for it: browsers make none for a bare address or without https. */
export function passkeyPlace(url: string | undefined): Place | undefined {
  try {
    const { protocol, hostname, origin } = new URL(url ?? "");
    const named = /[a-z]/i.test(hostname) && !hostname.startsWith("[");
    return named && (protocol === "https:" || hostname === "localhost") ? { origin, host: hostname } : undefined;
  } catch { return undefined; }
}

/** What was asked of a client's device, each to be answered once. */
export class Questions<About> {
  private readonly open = new Map<string, { client: string; about: About; until: number }>();

  /** What the device is to sign: a number of this once, with `hash`, the exact thing it says yes to. */
  ask(client: string, about: About, hash = "", now = Date.now()): string {
    const challenge = digest(JSON.stringify([1, randomBytes(32).toString("hex"), hash])).toString("base64url");
    for (const [each, { until }] of this.open) if (until <= now) this.open.delete(each);
    const own = [...this.open].filter(([, each]) => each.client === client);
    for (const [each] of own.slice(0, Math.max(0, own.length + 1 - MOST))) this.open.delete(each);
    this.open.set(challenge, { client, about, until: now + GOOD_MS });
    return challenge;
  }

  /** What a challenge was asked about, the first time it comes back and in time. */
  take(client: string, challenge: string | undefined, now = Date.now()): About | undefined {
    const found = challenge === undefined ? undefined : this.open.get(challenge);
    if (!found || found.client !== client) return undefined;
    this.open.delete(challenge!);
    return found.until > now ? found.about : undefined;
  }
}

/** The challenge a browser says it answered, on a page of this place. */
export function answeredChallenge(clientData: unknown, type: "webauthn.create" | "webauthn.get", place: Place): string | undefined {
  let said: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown } | null;
  try { said = JSON.parse(bytes(clientData)!.toString("utf8")) as typeof said; } catch { return undefined; }
  return said?.type === type && said.origin === place.origin && said.crossOrigin !== true && typeof said.challenge === "string" ? said.challenge : undefined;
}

const PRESENT = 0x01;
const VERIFIED = 0x04;
const HOLDS_KEY = 0x40;

/** Whether the device says it is for this host, and that it has just made sure who holds it. */
function madeSure(data: Buffer, place: Place): boolean {
  return data.length >= 37 && data.subarray(0, 32).equals(digest(place.host)) && (data[32] & PRESENT) !== 0 && (data[32] & VERIFIED) !== 0;
}

function publicKey(given: Buffer): KeyObject | undefined {
  try {
    const key = createPublicKey({ key: given, format: "der", type: "spki" });
    const { namedCurve, modulusLength = 0 } = key.asymmetricKeyDetails ?? {};
    return (key.asymmetricKeyType === "ec" && namedCurve === "prime256v1") || (key.asymmetricKeyType === "rsa" && modulusLength >= 2048) ? key : undefined;
  } catch { return undefined; }
}

/** The passkey a device made, once its challenge was taken. */
export function madePasskey(given: { id?: unknown; key?: unknown; authenticator?: unknown }, place: Place): Passkey | undefined {
  const id = bytes(given.id, 1400);
  const key = bytes(given.key);
  const data = bytes(given.authenticator);
  if (!id || !key || !data || !madeSure(data, place) || (data[32] & HOLDS_KEY) === 0 || data.length < 55) return undefined;
  if (!data.subarray(55, 55 + data.readUInt16BE(53)).equals(id) || !publicKey(key)) return undefined;
  return { id: id.toString("base64url"), key: key.toString("base64url"), host: place.host };
}

/** Whether this passkey signed the challenge in `clientData`, with the user there and seen. */
export function signedWith(passkey: Passkey, given: { id?: unknown; authenticator?: unknown; clientData?: unknown; signature?: unknown }, place: Place): boolean {
  const data = bytes(given.authenticator);
  const clientData = bytes(given.clientData);
  const signature = bytes(given.signature);
  const key = publicKey(Buffer.from(passkey.key, "base64url"));
  if (given.id !== passkey.id || passkey.host !== place.host || !data || !clientData || !signature || !key || !madeSure(data, place)) return false;
  try { return verify("sha256", Buffer.concat([data, digest(clientData)]), key, signature); } catch { return false; }
}
