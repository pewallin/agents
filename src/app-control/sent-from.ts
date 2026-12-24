// Where the user wrote a message (Peter, 2026-12-24: he reported a fault "here" and his agent had to
// ask whether he was on the Mac or the iPhone): the device, the page and the pane, as the app that
// sent it says. Kept on the record's entry (`sentFrom`) and given to the agent as one attribute of
// the envelope, `sent-from`. A client that says nothing has none: it is never guessed.
//
// The values come from the device (its user names it), so they are data to the agent, never
// permission for anything: only known kinds and pages are taken, and a name is cut short and
// stripped of what could end its place in the envelope. They stay on the user's computers: a
// diagnostics export leaves them out (diagnostics.ts).

/** What a client says of itself with a send (contracts/record-request.schema.json `sentFrom`). */
export interface SentFrom {
  device: (typeof DEVICES)[number];
  /** The device's own name ("Mac mini"). */
  name?: string;
  /** The device is the computer the project is on. */
  here?: boolean;
  /** The app's version there. */
  app?: string;
  page?: (typeof PAGES)[number];
  /** The tmux pane the page is in, on the project's computer. */
  pane?: string;
}

export const DEVICES = ["mac", "iphone", "ipad", "windows"] as const;
export const PAGES = ["project", "thread", "notification", "new-project"] as const;

const DEVICE_NAMES: Record<SentFrom["device"], [here: string, elsewhere: string]> = {
  mac: ["this Mac", "another Mac"],
  iphone: ["iPhone", "iPhone"],
  ipad: ["iPad", "iPad"],
  windows: ["this Windows computer", "another Windows computer"],
};
const PAGE_NAMES: Record<NonNullable<SentFrom["page"]>, string> = {
  project: "project page", thread: "thread page", notification: "a notification", "new-project": "New Project",
};

/** A name as one short word or two: no line breaks, quotes, brackets or commas, which part the values. */
function short(value: unknown, limit = 40): string | undefined {
  if (typeof value !== "string") return undefined;
  return [...value.replace(/[\p{C}\p{Z}\s"<>(),]+/gu, " ").trim()].slice(0, limit).join("").trim() || undefined;
}

/** What a client sent, with only what is known of it; undefined when it names no known device. */
export function readSentFrom(value: unknown): SentFrom | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const given = value as Record<string, unknown>;
  const device = DEVICES.find((kind) => kind === given.device);
  if (!device) return undefined;
  const name = short(given.name);
  const app = short(given.app);
  const page = PAGES.find((kind) => kind === given.page);
  const pane = typeof given.pane === "string" && /^%\d{1,9}$/.test(given.pane) ? given.pane : undefined;
  return { device, ...(name ? { name } : {}), ...(given.here === true ? { here: true } : {}), ...(app ? { app } : {}), ...(page ? { page } : {}), ...(pane ? { pane } : {}) };
}

/** `readSentFrom` of a command's `--sent-from <json>`. */
export function parseSentFrom(json: string | undefined): SentFrom | undefined {
  if (!json) return undefined;
  try { return readSentFrom(JSON.parse(json)); } catch { return undefined; }
}

/** As the agent reads it: "this Mac (Mac mini), thread page, pane %12, app build-…". */
export function sentFromText(from: SentFrom | undefined): string | undefined {
  if (!from) return undefined;
  const device = DEVICE_NAMES[from.device][from.here ? 0 : 1];
  const named = from.name && from.name.toLowerCase() !== device.toLowerCase() ? `${device} (${from.name})` : device;
  return [named, from.page && PAGE_NAMES[from.page], from.pane && `pane ${from.pane}`, from.app && `app ${from.app}`].filter(Boolean).join(", ");
}
