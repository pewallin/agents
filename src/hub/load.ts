// How much one client may have the hub do at a time: more than any person's pages need, and little
// enough that a page gone wrong (or a stolen key) neither fills this computer nor puts its agents to
// work a thousand times before someone sees it.

export interface Limits { streams: number; requests: number; actionsAMinute: number }
export const LIMITS: Limits = { streams: 24, requests: 12, actionsAMinute: 40 };

export class Load {
  private readonly now = new Map<string, number>();
  private readonly actions = new Map<string, number[]>();

  constructor(private readonly limits: Limits = LIMITS) {}

  /** Takes a place for a client's stream or request; the function that gives it back, or undefined
   *  when it has as many as it may. */
  take(client: string, kind: "streams" | "requests"): (() => void) | undefined {
    const key = `${client} ${kind}`;
    const has = this.now.get(key) ?? 0;
    if (has >= this.limits[kind]) return undefined;
    this.now.set(key, has + 1);
    let given = false;
    return () => {
      if (given) return;
      given = true;
      const left = (this.now.get(key) ?? 1) - 1;
      if (left > 0) this.now.set(key, left); else this.now.delete(key);
    };
  }

  /** Whether a client may do one more thing this minute. */
  act(client: string, at = Date.now()): boolean {
    const lately = (this.actions.get(client) ?? []).filter((time) => at - time < 60_000);
    const may = lately.length < this.limits.actionsAMinute;
    if (may) lately.push(at);
    this.actions.set(client, lately);
    return may;
  }
}
