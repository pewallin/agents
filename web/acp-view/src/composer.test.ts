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

describe("files put in the field", () => {
  const MB = 1024 * 1024;
  const file = (name: string, size: number, broken = false) => ({ name, size, type: "", arrayBuffer: async () => { if (broken) throw new Error("no"); return new ArrayBuffer(4); } }) as unknown as File;

  it("takes several at once, in their order, a big one by the path the app gives", async () => {
    const { takeFiles, leftOutLine } = await import("./composer");
    const app = { files: [{ name: "film 1.mov", path: "/Users/me/film 1.mov", size: 900 * MB }, { name: "a.txt", path: "/Users/me/a.txt", size: 3 }] };
    const { taken, leftOut } = await takeFiles([file("a.txt", 3), file("film 1.mov", 900 * MB), file("b.txt", 3)], 20 * MB, app);
    expect(taken.map((each) => [each.name, each.path])).toEqual([["a.txt", undefined], ["film 1.mov", "/Users/me/film 1.mov"], ["b.txt", undefined]]);
    expect(leftOutLine(leftOut)).toBeUndefined();
  });

  it("sends by path what is too much together, not only what is big alone", async () => {
    const { takeFiles } = await import("./composer");
    const files = [file("a.zip", 15 * MB), file("b.zip", 15 * MB)];
    const { taken } = await takeFiles(files, 20 * MB, { files: files.map(({ name, size }) => ({ name, size, path: `/d/${name}` })) });
    expect(taken.map((each) => each.path)).toEqual([undefined, "/d/b.zip"]);
  });

  it("does not take another file's path for one the app does not know", async () => {
    const { takeFiles } = await import("./composer");
    const { taken } = await takeFiles([file("a.zip", 30 * MB)], 20 * MB, { files: [{ name: "a.zip", path: "/old/a.zip", size: 5 }] });
    expect(taken[0]).toMatchObject({ name: "a.zip", data: "AAAAAA==" });
    expect(taken[0].path).toBeUndefined();
  });

  it("names what it cannot take and keeps the rest", async () => {
    const { takeFiles, leftOutLine } = await import("./composer");
    const { taken, leftOut } = await takeFiles([file("folder", 96, true), file("a.txt", 3), file("huge.iso", 900 * MB)], 20 * MB, undefined);
    expect(taken.map((each) => each.name)).toEqual(["a.txt"]);
    expect(leftOutLine(leftOut)).toBe("Not attached: huge.iso is bigger than 100 MB; folder could not be read.");
  });

  it("says what another computer does not take, however the app knows the file", async () => {
    const { takeFiles, leftOutLine } = await import("./composer");
    const { taken, leftOut } = await takeFiles([file("film.mov", 40 * MB)], 20 * MB, { largest: 32 * MB, files: [{ name: "film.mov", path: "/d/film.mov", size: 40 * MB }] });
    expect(taken).toEqual([]);
    expect(leftOutLine(leftOut)).toBe("Not attached: film.mov is bigger than 32 MB.");
  });
});
