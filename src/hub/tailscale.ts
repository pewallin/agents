// The way a kept hub (kept.ts) is reached from the user's other devices: Tailscale's own HTTPS address of this
// computer, which forwards to the hub on loopback (`tailscale serve`). Only ever within the tailnet, never
// `funnel`, and only what the hub set up itself is taken down again.
import { spawn } from "node:child_process";
import fs from "node:fs";

/** Why devices cannot reach this computer; `url` is where the user solves it. */
export interface Problem { code: "tailscale-missing" | "tailscale-off" | "https-off" | "failed"; message: string; url?: string }
export type Run = (args: string[]) => Promise<{ status: number; stdout: string; stderr: string }>;

const PLACES = ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "/usr/bin/tailscale"];
/** How long a command of Tailscale's may take. Without HTTPS in the tailnet, `serve` waits for it. */
const RUN_MS = 10_000;
/** The ports tried in turn, the one an address needs not name first. */
const HTTPS_PORTS = [443, 8443, 10443, 17717];

function program(): string | undefined {
  if (process.env.AGENTS_TAILSCALE_BIN !== undefined) return process.env.AGENTS_TAILSCALE_BIN || undefined;
  const onPath = (process.env.PATH ?? "").split(":").filter(Boolean).map((folder) => `${folder}/tailscale`);
  return [...onPath, ...PLACES].find((file) => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; } });
}

const runTailscale: Run = (args) => new Promise((resolve) => {
  const file = program();
  if (!file) { resolve({ status: 127, stdout: "", stderr: "" }); return; }
  // The Mac app's own program is its command line only when told so.
  const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TAILSCALE_BE_CLI: "1" } });
  let stdout = "";
  let stderr = "";
  const late = setTimeout(() => child.kill(), RUN_MS);
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.on("error", () => { clearTimeout(late); resolve({ status: 127, stdout, stderr }); });
  child.on("close", (status) => { clearTimeout(late); resolve({ status: status ?? 124, stdout, stderr }); });
});

function parsed(text: string): Record<string, unknown> {
  try { const value: unknown = JSON.parse(text); return value && typeof value === "object" ? value as Record<string, unknown> : {}; } catch { return {}; }
}

interface Served { TCP?: Record<string, unknown>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>; AllowFunnel?: Record<string, boolean> }

export class Tailscale {
  constructor(private readonly run: Run = runTailscale) {}

  /** This computer's name on the tailnet, or why it has none now. */
  async name(): Promise<{ name: string } | { problem: Problem }> {
    const { status, stdout } = await this.run(["status", "--json"]);
    if (status === 127) return { problem: { code: "tailscale-missing", message: "Tailscale is not installed on this computer.", url: "https://tailscale.com/download" } };
    const found = parsed(stdout) as { BackendState?: string; Self?: { DNSName?: string }; CertDomains?: string[] | null };
    if (found.BackendState !== "Running") return { problem: { code: "tailscale-off", message: "Tailscale is not connected on this computer." } };
    const name = found.Self?.DNSName?.replace(/\.$/, "");
    if (!name || !found.CertDomains?.length) return { problem: { code: "https-off", message: "Your tailnet has no HTTPS addresses yet.", url: "https://login.tailscale.com/admin/dns" } };
    return { name };
  }

  /** The port whose address leads to `port` here and to nothing else, and the first one free. */
  async ports(name: string, port: number): Promise<{ ours?: number; free?: number }> {
    const served = parsed((await this.run(["serve", "status", "--json"])).stdout) as Served;
    const at = (https: number) => served.Web?.[`${name}:${https}`]?.Handlers;
    const open = (https: number) => served.AllowFunnel?.[`${name}:${https}`] === true;
    const ours = Object.keys(served.TCP ?? {}).map(Number).find((https) => {
      const handlers = Object.entries(at(https) ?? {});
      return !open(https) && handlers.length === 1 && handlers[0][0] === "/" && handlers[0][1].Proxy === proxyTo(port);
    });
    return { ours, free: HTTPS_PORTS.find((https) => served.TCP?.[String(https)] === undefined && !at(https) && !open(https)) };
  }

  /** Has the address at `https` lead to the hub. */
  async serve(https: number, port: number): Promise<Problem | undefined> {
    const { status, stdout, stderr } = await this.run(["serve", "--bg", `--https=${https}`, proxyTo(port)]);
    if (status === 0) return undefined;
    const said = `${stdout}\n${stderr}`;
    const url = said.match(/https:\/\/login\.tailscale\.com\/\S+/)?.[0];
    if (url) return { code: "https-off", message: "Your tailnet has no HTTPS addresses yet.", url };
    return { code: "failed", message: `Tailscale did not make the address. ${said.trim().split("\n")[0]}`.trim() };
  }

  /** Takes the address down, when it still leads to the hub. */
  async end(name: string, https: number, port: number): Promise<void> {
    if ((await this.ports(name, port)).ours === https) await this.run(["serve", `--https=${https}`, "off"]);
  }
}

const proxyTo = (port: number) => `http://127.0.0.1:${port}`;

export function addressOf(name: string, https: number): string {
  return `https://${name}${https === 443 ? "" : `:${https}`}`;
}
