import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubBar } from "./hub-bar";
import { useHubPlace, useHubWide, type Place } from "./hub-place";

describe("the bar over a hub's pages", () => {
  beforeEach(() => { vi.stubGlobal("location", { hostname: "mini.example.ts.net" }); });
  afterEach(() => { vi.unstubAllGlobals(); useHubWide.setState({ wide: false }); });
  // zustand's server snapshot is a store's first state, so the place is put there.
  const drawn = (place: Place, props: Partial<Parameters<typeof HubBar>[0]> = {}, wide = false) => {
    useHubPlace.getInitialState().place = place;
    useHubWide.getInitialState().wide = wide;
    return renderToStaticMarkup(createElement(HubBar, { project: "Shop", thread: "Fix the cart", ...props }));
  };
  const thread: Place = { base: "/p/shop", page: "record", task: "cart" };

  it("has Back on every page but the first, and where the browser is not connected", () => {
    expect(drawn(thread)).toContain('aria-label="Back"');
    expect(drawn({ base: "", page: "projects" }, { name: "Projects" })).not.toContain('aria-label="Back"');
    expect(drawn(thread, { alone: true })).not.toContain('aria-label="Back"');
  });

  it("tells of the threads, and of one that waits, in words too", () => {
    expect(drawn(thread, { threads: { open: 3, waiting: 0 } })).toContain('aria-label="Threads, 3 open"');
    const waits = drawn(thread, { threads: { open: 3, waiting: 1 } });
    expect(waits).toContain('aria-label="Threads, 3 open, 1 needs you"');
    expect(waits).toContain("hub-dot");
  });

  it("is the Mac's top line in a wide window, with a link to every page above", () => {
    const line = (place: Place) => drawn(place, { threads: { open: 3, waiting: 1 }, runner: place.task && "Laptop" }, true).replace(/<svg.*?<\/svg>/g, "");
    const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const links = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((found) => found[1]);
    const base = "/p/shop";
    expect(words(line({ base, page: "record" }))).toBe("Shop · Threads 3");
    expect(links(line({ base, page: "record" }))).toEqual(["agents-thread:"]);
    expect(words(line(thread))).toBe("Shop › Threads › Fix the cart on Laptop");
    expect(links(line(thread))).toEqual(["agents-coordinator:", "agents-thread:"]);
    expect(words(line({ base, page: "threads" }))).toBe("Shop › Threads");
    expect(words(line({ base, page: "subagents" }))).toBe("Shop › Agents");
    expect(links(line({ ...thread, page: "subagents" }))).toEqual(["agents-coordinator:", "agents-thread:", "agents-thread:cart"]);
    expect(line(thread)).not.toContain("Back");
  });
});
