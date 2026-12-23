import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keep, readKept } from "./kept";

describe("what a page on a phone keeps of what you wrote", () => {
  const stored = new Map<string, string>();
  const at = (search: string) => vi.stubGlobal("location", { pathname: "/", search });
  beforeEach(() => {
    stored.clear();
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => stored.get(name) ?? null,
      setItem: (name: string, value: string) => { stored.set(name, value); },
      removeItem: (name: string) => { stored.delete(name); },
    });
    at("?page=record&program=/menu");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("has a message that did not go, and the words in the field, each page its own", () => {
    keep({ sends: [{ id: "c-1", text: "And bread", at: "2026-12-23T01:56:00Z", failed: "no answer" }] });
    keep({ draft: "Half a line" });
    expect(readKept()).toEqual({ draft: "Half a line", sends: [{ id: "c-1", text: "And bread", at: "2026-12-23T01:56:00Z", failed: "no answer" }] });
    at("?page=record&program=/menu&task=prices");
    expect(readKept()).toEqual({});
  });

  it("leaves nothing behind once it went", () => {
    keep({ draft: "Half a line", sends: [{ id: "c-1", text: "x", at: "2026-12-23T01:56:00Z" }] });
    keep({ draft: "" });
    keep({ sends: [] });
    expect(stored.size).toBe(0);
  });

  it("goes on without a place to keep it", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("none"); }, setItem: () => { throw new Error("full"); }, removeItem: () => {} });
    expect(() => keep({ draft: "x" })).not.toThrow();
    expect(readKept()).toEqual({});
  });
});
