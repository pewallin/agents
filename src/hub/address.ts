// Where a hub may listen: this computer alone, unless the user names its address on their tailnet
// (Tailscale), whose traffic is encrypted between their own devices. A hub speaks plain HTTP and
// whoever holds a key can put its projects' agents to work, so it never listens on an address other
// computers could reach some other way: not on every interface, a home network or the internet.
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import os from "node:os";

export const HUB_PORT = 7717;

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8);
loopback.addAddress("::1", "ipv6");
/** What Tailscale gives a device: 100.64.0.0/10 and its own IPv6 range. */
const tailnet = new BlockList();
tailnet.addSubnet("100.64.0.0", 10);
tailnet.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

const within = (list: BlockList, address: string) => {
  const family = isIP(address);
  return family !== 0 && list.check(address, family === 6 ? "ipv6" : "ipv4");
};

/** Whether what goes to `url` can be read or answered by no other than the hub: over https, on this
 *  computer, or over the tailnet, which encrypts it and knows whose address is whose. */
export function privateWay(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return url.protocol === "https:" || host === "localhost" || host.endsWith(".ts.net") || within(loopback, host) || within(tailnet, host);
}

type Interfaces = ReturnType<typeof os.networkInterfaces>;

export function tailnetAddress(interfaces: Interfaces = os.networkInterfaces()): string | undefined {
  const found = Object.values(interfaces).flatMap((each) => each ?? []).map((each) => each.address).filter((address) => within(tailnet, address));
  return found.find((address) => isIP(address) === 4) ?? found[0];
}

/** Where to dial a hub at `url` now. Its address says that it is on the tailnet, not that this computer
 *  is: with Tailscale off, or on another network that uses the same addresses or answers for the
 *  same name, whoever is there would be asked instead. So over http this computer is on a tailnet
 *  itself, and the name leads to an address of one, which is the one that is dialled. */
export async function dialled(url: URL, { interfaces, resolve = async (name: string) => (await lookup(name)).address }: { interfaces?: Interfaces; resolve?: (name: string) => Promise<string> } = {}): Promise<URL> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol === "https:" || host === "localhost" || within(loopback, host)) return url;
  if (!tailnetAddress(interfaces)) throw new Error("Tailscale is not running here");
  const address = isIP(host) ? host : await resolve(host);
  if (!within(tailnet, address)) throw new Error(`${host} is not on your tailnet now`);
  const to = new URL(url);
  to.hostname = isIP(address) === 6 ? `[${address}]` : address;
  return to;
}

/** The address to listen on for `--listen`: none is this computer alone. */
export function listenAddress(given: string | undefined, interfaces?: Interfaces): { address: string } | { error: string } {
  if (!given || given === "localhost" || given === "loopback") return { address: "127.0.0.1" };
  if (given === "tailnet") {
    const address = tailnetAddress(interfaces);
    return address ? { address } : { error: "This computer has no tailnet address now: Tailscale is not running here." };
  }
  if (within(loopback, given) || within(tailnet, given)) return { address: given };
  return { error: `A hub listens on this computer alone (127.0.0.1) or on its tailnet address (--listen tailnet), never on ${given}: its traffic is not encrypted, and a key to it can put agents to work.` };
}

export function urlOf(address: string, port: number): string {
  return `http://${isIP(address) === 6 ? `[${address}]` : address}:${port}`;
}
