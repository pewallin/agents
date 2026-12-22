import { afterEach, describe, expect, it, vi } from "vitest";
import { pasteFromApp, pasteWay } from "./composer";

describe("a paste into the composer", () => {
  it("attaches the files it carries", () => {
    expect(pasteWay({ files: 1, types: ["Files", "image/png"], uris: "" })).toBe("files");
  });

  it("asks the app when a picture comes with its words, as a picked web element does", () => {
    expect(pasteWay({ files: 1, types: ["Files", "image/png", "text/plain"], uris: "" })).toBe("app");
    expect(pasteWay({ files: 1, types: ["Files", "text/uri-list", "text/plain"], uris: "file:///Users/me/shot.png" })).toBe("files");
  });

  it("attaches a file copied in Finder by its path when the page got no bytes", () => {
    expect(pasteWay({ files: 0, types: ["text/uri-list", "text/plain"], uris: "file:///Users/me/shot.png" })).toBe("uris");
  });

  it("asks the app for a Finder file's bytes in a remote agent's view, where its path is no file", () => {
    expect(pasteWay({ files: 0, types: ["text/uri-list", "text/plain"], uris: "file:///Users/me/shot.png" }, true)).toBe("app");
    expect(pasteWay({ files: 1, types: ["Files", "image/png"], uris: "" }, true)).toBe("files");
    expect(pasteWay({ files: 0, types: ["text/plain"], uris: "" }, true)).toBe("text");
  });

  it("asks the app when the page got nothing it can paste: no types, or a picture without its bytes", () => {
    expect(pasteWay({ files: 0, types: [], uris: "" })).toBe("app");
    expect(pasteWay({ files: 0, types: ["image/png"], uris: "" })).toBe("app");
    expect(pasteWay({ files: 0, types: ["Files"], uris: "" })).toBe("app");
  });

  it("leaves text and web addresses to the field", () => {
    expect(pasteWay({ files: 0, types: ["text/plain"], uris: "" })).toBe("text");
    expect(pasteWay({ files: 0, types: ["text/uri-list", "text/plain"], uris: "https://example.com" })).toBe("text");
  });
});

describe("what the app hands a paste", () => {
  afterEach(() => vi.unstubAllGlobals());
  const app = (reply: unknown) => vi.stubGlobal("window", { webkit: { messageHandlers: { agentsNextPasteboard: { postMessage: async () => reply } } } });
  const image = { name: "a.png", mimeType: "image/png", data: "AAAA" };

  it("leaves the words of a paste with files out", async () => {
    app({ text: "https://example.com/a.png", images: [image] });
    expect(await pasteFromApp()).toMatchObject({ attachments: [{ kind: "image" }] });
    expect((await pasteFromApp()).text).toBeUndefined();
    // A picked element: its two files, and its details file's path as text.
    const folder = "/Users/me/.agents/agents-next/attachments/a-pick-1";
    app({ text: `${folder}/SaveButton.md`, files: [{ name: "SaveButton.md", path: `${folder}/SaveButton.md` }, { name: "SaveButton.png", path: `${folder}/SaveButton.png` }] });
    const pasted = await pasteFromApp();
    expect(pasted.text).toBeUndefined();
    expect(pasted.attachments).toMatchObject([{ kind: "file", name: "SaveButton.md" }, { kind: "image", name: "SaveButton.png" }]);
  });
});

describe("files for a hub", () => {
  it("are refused before they are sent when they are too big", async () => {
    const { tooBigToSend } = await import("./composer");
    const file = (name: string, megabytes: number) => ({ name, size: megabytes * 1024 * 1024 });
    expect(tooBigToSend([file("till.png", 20)])).toBeUndefined();
    expect(tooBigToSend([file("till.png", 1), file("film.mov", 21)])).toBe("Not attached: film.mov is bigger than 20 MB.");
    expect(tooBigToSend([file("a.png", 18), file("b.png", 18)])).toMatch(/more than one message can carry/);
    expect(tooBigToSend([file("a.png", 18)], [{ data: "x".repeat(24 * 1024 * 1024) }])).toMatch(/more than one message can carry/);
  });
});
