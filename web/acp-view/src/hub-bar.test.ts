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
    return renderToStaticMarkup(createElement(HubBar, { title: "Fix the cart", under: "Shop", ...props }));
  };
  const thread: Place = { base: "/p/shop", page: "record", task: "cart" };

  it("has Back on every page but the first, and where the browser is not connected", () => {
    expect(drawn(thread)).toContain('aria-label="Back"');
    expect(drawn({ base: "", page: "projects" })).not.toContain('aria-label="Back"');
    expect(drawn(thread, { alone: true })).not.toContain('aria-label="Back"');
  });

  it("tells of the threads, and of one that waits, in words too", () => {
    expect(drawn(thread, { threads: { open: 3, waiting: 0 } })).toContain('aria-label="Threads, 3 open"');
    const waits = drawn(thread, { threads: { open: 3, waiting: 1 } });
    expect(waits).toContain('aria-label="Threads, 3 open, 1 needs you"');
    expect(waits).toContain("hub-dot");
  });

  it("leaves out Back and Threads where the rows stand beside, but not the way out of an agents list", () => {
    const wide = drawn(thread, { threads: { open: 3, waiting: 1 } }, true);
    expect(wide).not.toContain("Back");
    expect(wide).not.toContain("Threads");
    expect(drawn({ ...thread, page: "subagents" }, {}, true)).toContain('aria-label="Back"');
  });
});
