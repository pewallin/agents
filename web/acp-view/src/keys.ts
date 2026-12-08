/** The platform's keys: the Mac's ⌘ and ⌥ are Ctrl and Alt in the Windows app, which shows this
 *  view too. Anything not Windows keeps the Mac's. `command` is the key that hands a link to
 *  another app and confirms with ⏎. */
export const isMac = typeof navigator === "undefined" || !/Win/.test(navigator.platform || navigator.userAgent);

/** Whether the platform's command key is held: ⌘ on the Mac, Ctrl on Windows. */
export function commandKey(event: { metaKey: boolean; ctrlKey: boolean }): boolean {
  return isMac ? event.metaKey : event.ctrlKey;
}

/** How the keys are written: "⌘", "⌥", "⌘⏎" on the Mac; "Ctrl", "Alt", "Ctrl+Enter" on Windows. */
export const keyNames = isMac
  ? { command: "⌘", option: "⌥", commandEnter: "⌘⏎", folders: "Finder" }
  : { command: "Ctrl", option: "Alt", commandEnter: "Ctrl+Enter", folders: "File Explorer" };
