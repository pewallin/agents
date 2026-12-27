// What this device calls itself to a hub (its row in Settings › Access on the computer), and its Home
// Screen app. An app added there has nothing of what the browser keeps, so it opens with an invitation of
// its own, which the page's manifest names. Safari reads the first manifest a page names and no other, so
// the page names none before it has that one (src/hub/server.ts).
import { hubKey } from "./hub-client";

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

/** Whether the page names its manifest, or is about to. */
let named = false;

/** Names the page's manifest: on a phone one whose app opens with an invitation of its own, once the page
 *  is connected. */
export async function nameHomeApp(fetcher: typeof fetch = fetch): Promise<void> {
  const key = hubKey();
  if (named || !key || document.visibilityState === "hidden") return;
  named = true;
  try {
    let address = "/site.webmanifest";
    if (mayBecomeApp()) {
      const response = await fetcher("/api/home", { method: "POST", headers: { Authorization: `Bearer ${key}` } });
      const { invitation } = await response.json() as { invitation?: unknown };
      if (!response.ok || typeof invitation !== "string") throw new Error(String(response.status));
      address = `/home.webmanifest?pair=${encodeURIComponent(invitation)}`;
    }
    const link = document.createElement("link");
    Object.assign(link, { rel: "manifest", href: address });
    document.head.append(link);
  } catch { named = false; /* asked again as the page is next connected or looked at */ }
}

export function followHomeApp(): void {
  void nameHomeApp();
  document.addEventListener("visibilitychange", () => void nameHomeApp());
}
