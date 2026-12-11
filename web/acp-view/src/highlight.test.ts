import { describe, expect, it } from "vitest";
import { highlightLines, languageOf, readableOnLight } from "./highlight";

describe("languageOf", () => {
  it("knows a file's language by its name", () => {
    expect(languageOf("/x/fib.py")).toBe("python");
    expect(languageOf("src/App.TSX")).toBe("tsx");
    expect(languageOf("Dockerfile")).toBe("dockerfile");
    expect(languageOf("notes.unknownext")).toBeUndefined();
  });
});

describe("highlightLines", () => {
  it("colours each line for both themes", async () => {
    const lines = await highlightLines("def f():\n    return 1", "a.py");
    expect(lines).toHaveLength(2);
    const def = lines![0].find((token) => token.content === "def");
    expect(def?.color).toMatch(/^#/);
    expect(def?.dark).toMatch(/^#/);
  });

  it("leaves unknown languages plain", async () => {
    expect(await highlightLines("x", "a.unknownext")).toBeNull();
  });
});

describe("readableOnLight", () => {
  const ratio = (hex: string) => {
    const lum = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    return (lum("#ededef") + 0.05) / (lum(hex) + 0.05);
  };

  it("deepens github-light's pale red, green and comment grey to 4.5:1 on the code ground", () => {
    for (const pale of ["#d73a49", "#22863a", "#6a737d"]) {
      expect(ratio(pale)).toBeLessThan(4.5);
      expect(ratio(readableOnLight(pale))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps a colour that already reads, and anything that is not a hex colour", () => {
    expect(readableOnLight("#24292e")).toBe("#24292e");
    expect(readableOnLight("#005cc5")).toBe("#005cc5");
    expect(readableOnLight("inherit")).toBe("inherit");
  });
});
