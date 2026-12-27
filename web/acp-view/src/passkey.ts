// A yes from a device the user let approve (docs/approvals.md): the device signs it with its passkey,
// which takes the user's face or finger each time. The page only carries what the hub asks and the device
// answers; src/approvals/passkey.ts decides.
import type { PageItem } from "./record-page";
import { hubKey } from "./hub-client";

type Card = Extract<PageItem, { kind: "card" }>;

/** What the device asks its user with, as a button names it. */
export function passkeyName(agent = typeof navigator === "undefined" ? "" : navigator.userAgent): string {
  return /iPhone/.test(agent) ? "Face ID" : "a Passkey";
}

const bytesOf = (text: unknown) => Uint8Array.from(atob(String(text).replace(/-/g, "+").replace(/_/g, "/")), (each) => each.charCodeAt(0));
const textOf = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function ask(address: string, body: object, fetcher: typeof fetch): Promise<Record<string, unknown>> {
  const response = await fetcher(address, { method: "POST", headers: { Authorization: `Bearer ${hubKey() ?? ""}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const answer = await response.json() as { refused?: unknown; message?: unknown };
  const refused = answer.refused ?? (response.ok ? undefined : answer.message ?? "the hub said no");
  if (refused !== undefined) throw new Error(String(refused));
  return answer as Record<string, unknown>;
}

/** Makes this device's passkey; throws why it could not. */
export async function makePasskey(fetcher: typeof fetch = fetch): Promise<void> {
  const asked = await ask("/api/passkey/ask", {}, fetcher);
  const made = await navigator.credentials.create({ publicKey: {
    challenge: bytesOf(asked.challenge),
    rp: { id: String(asked.host), name: "Agents Next" },
    user: { id: new TextEncoder().encode(String(asked.user)), name: String(asked.host), displayName: "Agents Next" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "preferred", userVerification: "required" },
  } }) as PublicKeyCredential;
  const answer = made.response as AuthenticatorAttestationResponse;
  await ask("/api/passkey", { id: made.id, key: textOf(answer.getPublicKey()!), authenticator: textOf(answer.getAuthenticatorData()), clientData: textOf(answer.clientDataJSON) }, fetcher);
}

/** Allows what an agent asks on a card, once the device has seen its user; throws why it could not. */
export async function approveWithPasskey(base: string, record: string, item: Card, option: string, fetcher: typeof fetch = fetch): Promise<void> {
  const asked = await ask(`${base}/api/approve/ask`, { record, card: item.card, option, shown: { text: item.text, tool: item.tool, options: item.options } }, fetcher);
  const given = await navigator.credentials.get({ publicKey: {
    challenge: bytesOf(asked.challenge), rpId: String(asked.host), userVerification: "required",
    allowCredentials: [{ type: "public-key", id: bytesOf(asked.id), transports: ["internal"] }],
  } }) as PublicKeyCredential;
  const answer = given.response as AuthenticatorAssertionResponse;
  await ask(`${base}/api/approve`, { id: given.id, authenticator: textOf(answer.authenticatorData), clientData: textOf(answer.clientDataJSON), signature: textOf(answer.signature) }, fetcher);
}

/** Why a passkey was not made or used, for the page: the browser says one thing for "no" and for "none here". */
export function passkeyFailure(error: unknown): string {
  return whyNot(error).replace(/\.*$/, ".");
}

function whyNot(error: unknown): string {
  if (error instanceof DOMException) return error.name === "NotAllowedError" || error.name === "AbortError" ? `${passkeyName() === "Face ID" ? "Face ID" : "the passkey"} was not given` : error.message;
  return error instanceof TypeError ? "no answer" : error instanceof Error ? error.message : String(error);
}
