// How a runner and its hub know each other (docs/runner.md) without either saying the key: whoever
// answers at the hub's address has the runner's computer do what it says, and on another network
// than the hub's that may be anyone. So each request is signed, with a word of its own, and each
// answer carries the hub's proof over that word before anything in it is believed.
//
// What signs is the hash of the key's secret: all that the hub keeps of it (src/hub/clients.ts).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** The hub's proof, in each answer to a runner. */
export const PROOF_HEADER = "agents-proof";

export const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");

export const freshWord = () => randomBytes(18).toString("base64url");

/** `what` says which of the proofs it is, so one is never taken for another. */
export function proofOf(hash: string, what: "ask" | "answer" | "join" | "joined", ...said: string[]): string {
  return createHmac("sha256", hash).update(JSON.stringify([what, ...said])).digest("base64url");
}

export function sameProof(given: unknown, own: string): boolean {
  const [a, b] = [Buffer.from(typeof given === "string" ? given : ""), Buffer.from(own)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A key or an invitation, `<id>.<secret>`: who it is of, and what it signs with. */
export function signer(key: string): { id: string; hash: string } {
  const at = key.indexOf(".");
  return { id: key.slice(0, at), hash: hashOf(key.slice(at + 1)) };
}

/** What a runner asks with, and whether what came back is the hub's answer to that. */
export function asking(key: string, method: string, target: string): { authorization: string; proven: (proof: string | null) => boolean } {
  const { id, hash } = signer(key);
  const word = freshWord();
  return {
    authorization: `Agents ${id}.${word}.${proofOf(hash, "ask", word, method, target)}`,
    proven: (proof) => sameProof(proof, proofOf(hash, "answer", word, method, target)),
  };
}

/** Whose signed request it is, and the proof for its answer; undefined when it is nobody's. */
export function askedBy<T extends { id: string; hash: string }>(known: T[], authorization: string | undefined, method: string, target: string): { client: T; proof: string } | undefined {
  const [, id, word, proof] = /^Agents ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(authorization ?? "") ?? [];
  const client = known.find((each) => each.id === id);
  if (!client || !sameProof(proof, proofOf(client.hash, "ask", word, method, target))) return undefined;
  return { client, proof: proofOf(client.hash, "answer", word, method, target) };
}
