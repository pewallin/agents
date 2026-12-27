// What this device calls itself to a hub (its row in Settings › Access on the computer), and its Home
// Screen app. An app added there has nothing of what the browser keeps, so it opens with an invitation of
// its own: the page's manifest names one, made anew while the page is in sight, since a link lasts
// ten minutes.
import { hubKey } from "./hub-client";

/** How often the manifest gets a new invitation: well within the ten minutes one lasts. */
const RENEW_MS = 5 * 60_000;

type Browser = Pick<Navigator, "userAgent" | "maxTouchPoints">;

const isIPad = ({ userAgent, maxTouchPoints }: Browser) => /iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);

/** "Safari on iPhone". */
export function deviceName(browser: Browser = navigator): string {
  const agent = browser.userAgent;
  const [, name] = ([[/Edg|EdgiOS/, "Edge"], [/SamsungBrowser/, "Samsung Internet"], [/Firefox|FxiOS/, "Firefox"], [/Chrome|CriOS/, "Chrome"], [/Safari|iPhone|iPad/, "Safari"]] as const).find(([mark]) => mark.test(agent)) ?? [undefined, "Browser"];
  const [, device] = ([[/iPhone/, "iPhone"], [/Android.*Mobile/, "Android phone"], [/Android/, "Android tablet"], [/Macintosh/, "Mac"], [/Windows/, "Windows"], [/Linux/, "Linux"]] as const).find(([mark]) => mark.test(agent)) ?? [];
  const on = isIPad(browser) ? "iPad" : device;
  return on ? `${name} on ${on}` : name;
}

/** Whether the page can be added to a Home Screen: a phone's or a tablet's, in its browser. */
function mayBecomeApp(): boolean {
  const alone = matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
  return !alone && (/iPhone|Android/.test(navigator.userAgent) || isIPad(navigator));
}

let madeAt = 0;

/** Has the page's manifest open its app with an invitation of its own, once the page is connected. */
export async function renewHomeApp(fetcher: typeof fetch = fetch): Promise<void> {
  const key = hubKey();
  if (!key || !mayBecomeApp() || document.visibilityState === "hidden" || Date.now() - madeAt < RENEW_MS) return;
  madeAt = Date.now();
  try {
    const response = await fetcher("/api/home", { method: "POST", headers: { Authorization: `Bearer ${key}` } });
    const { invitation } = await response.json() as { invitation?: unknown };
    if (!response.ok || typeof invitation !== "string") throw new Error(String(response.status));
    document.querySelector('link[rel="manifest"]')?.setAttribute("href", `/home.webmanifest?pair=${encodeURIComponent(invitation)}`);
  } catch { madeAt = 0; /* asked again at the next look */ }
}

export function followHomeApp(): void {
  void renewHomeApp();
  setInterval(() => void renewHomeApp(), 30_000);
  document.addEventListener("visibilitychange", () => void renewHomeApp());
}
