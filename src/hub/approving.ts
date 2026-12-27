// The devices that may approve (docs/approvals.md): what a hub asks of one and takes from it. The user turns
// it on for a device at the computer (`agents hub may <id> approve`), the device then makes one passkey, and
// each yes is signed with it. Without that a client can only refuse.
import { answeredChallenge, madePasskey, passkeyPlace, Questions, signedWith } from "../approvals/passkey.js";
import type { Client, Clients } from "./clients.js";

/** An answer a device is to sign: which one, and the name of all it was shown (approvals/proof.ts, requestHash). */
export interface Yes { project: string; record: string; card: string; option: string; hash: string }
/** How a client's device stands: it is to make its passkey, or has one. */
export type Approves = "set-up" | "ready";

const NO = "This device can not approve. It is turned on in Agents Next, Settings › Access.";
const NOT_TAKEN = "That did not show that it is you. Try again.";

export class Approving {
  private readonly made = new Questions<true>();
  private readonly given = new Questions<Yes>();

  /** at: where devices reach the hub. withPassword: whether every yes takes the computer's password, which a device can not give. */
  constructor(private readonly clients: Clients, private readonly at: () => string | undefined, private readonly withPassword: () => boolean) {}

  state(client: Client): Approves | undefined {
    const place = passkeyPlace(this.at());
    const own = this.clients.device(client);
    if (!own?.approves || !place || this.withPassword()) return undefined;
    if (!own.approves.passkey) return "set-up";
    return own.approves.passkey.host === place.host ? "ready" : undefined;
  }

  /** What the browser makes the device's passkey with. */
  askToMake(client: Client): { challenge: string; host: string; user: string } | { refused: string } {
    const place = passkeyPlace(this.at());
    const own = this.clients.device(client);
    if (!own || !place || this.state(client) !== "set-up") return { refused: NO };
    return { challenge: this.made.ask(own.id, true), host: place.host, user: own.id };
  }

  make(client: Client, given: Record<string, unknown>): { refused?: string } {
    const place = passkeyPlace(this.at());
    const own = this.clients.device(client);
    if (!own || !place || this.state(client) !== "set-up") return { refused: NO };
    const passkey = this.made.take(own.id, answeredChallenge(given.clientData, "webauthn.create", place)) && madePasskey(given, place);
    return passkey && this.clients.keepPasskey(own.id, passkey) ? {} : { refused: NOT_TAKEN };
  }

  /** What the device signs for a yes. */
  ask(client: Client, yes: Yes): { challenge: string; host: string; id: string } | { refused: string } {
    const own = this.clients.device(client);
    const passkey = own?.approves?.passkey;
    if (!own || !passkey || this.state(client) !== "ready") return { refused: NO };
    return { challenge: this.given.ask(own.id, yes, yes.hash), host: passkey.host, id: passkey.id };
  }

  /** The yes a device signed; it is good for this once. */
  take(client: Client, given: Record<string, unknown>): Yes | { refused: string } {
    const place = passkeyPlace(this.at());
    const own = this.clients.device(client);
    const passkey = own?.approves?.passkey;
    if (!own || !passkey || !place || this.state(client) !== "ready") return { refused: NO };
    const yes = this.given.take(own.id, answeredChallenge(given.clientData, "webauthn.get", place));
    return yes && signedWith(passkey, given, place) ? yes : { refused: NOT_TAKEN };
  }
}
