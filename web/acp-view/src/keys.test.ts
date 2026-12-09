import { afterEach, describe, expect, it, vi } from "vitest";

async function keysOn(platform: string) {
  vi.resetModules();
  vi.stubGlobal("navigator", { platform, userAgent: "" });
  return import("./keys");
}

describe("the platform's keys", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("are ⌘ and ⌥ on the Mac", async () => {
    const keys = await keysOn("MacIntel");
    expect(keys.commandKey({ metaKey: true, ctrlKey: false })).toBe(true);
    expect(keys.commandKey({ metaKey: false, ctrlKey: true })).toBe(false);
    expect(keys.keyNames.commandEnter).toBe("⌘⏎");
  });

  it("are Ctrl and Alt in the Windows app", async () => {
    const keys = await keysOn("Win32");
    expect(keys.commandKey({ metaKey: false, ctrlKey: true })).toBe(true);
    expect(keys.commandKey({ metaKey: true, ctrlKey: false })).toBe(false);
    expect(keys.keyNames).toMatchObject({ command: "Ctrl", option: "Alt", commandEnter: "Ctrl+Enter", folders: "File Explorer" });
  });
});
