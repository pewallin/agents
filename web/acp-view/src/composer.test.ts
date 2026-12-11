import { describe, expect, it } from "vitest";
import { pasteWay } from "./composer";

describe("a paste into the composer", () => {
  it("attaches the files it carries", () => {
    expect(pasteWay({ files: 1, types: ["Files", "image/png"], uris: "" })).toBe("files");
  });

  it("attaches a file copied in Finder by its path when the page got no bytes", () => {
    expect(pasteWay({ files: 0, types: ["text/uri-list", "text/plain"], uris: "file:///Users/me/shot.png" })).toBe("uris");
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
