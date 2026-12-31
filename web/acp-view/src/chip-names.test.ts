import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChipHostContext, chipNames, isThreadAtOnce, namesSince, prefetchNames, unknownNames, type ChipHost } from "./chips";
import Markdown, { tasksNamed } from "./markdown";

/** A host that knows every name ending in .md, and what it was asked. */
function host(asked: string[][] = []): ChipHost {
  return {
    cwd: "/w", inApp: false, rawURL: (path) => path, open: () => {},
    hostJson: async <T>(_path: string, body?: unknown) => {
      const { names } = body as { names: string[] };
      asked.push(names);
      return { resolved: Object.fromEntries(names.map((name) => [name, name.endsWith(".md") ? { kind: "file", path: `/w/${name}`, rel: name } : null])) } as T;
    },
  };
}

describe("the names a page looks up before it shows", () => {
  it("are those its text will ask for: paths, code, links and pull requests", () => {
    expect(chipNames("See docs/a.md, `src/b.ts`, `npm run build`, `agents #17` and [the notes](my%20notes.md)."))
      .toEqual(expect.arrayContaining(["docs/a.md", "src/b.ts", "agents #17", "my notes.md"]));
    expect(chipNames("`npm run build`")).toEqual([]);
  });

  it("are all answered at once, also when there are more than a host takes at a time", async () => {
    const asked: string[][] = [];
    const names = Array.from({ length: 450 }, (_, index) => `many-${index}.md`);
    const page = host(asked);
    await prefetchNames(names, page);
    expect(asked.map((batch) => batch.length)).toEqual([200, 200, 50]);
    expect(unknownNames(names, page)).toEqual([]);
  });

  it("of what came to an open page are the new entries' alone", async () => {
    const before = [{ id: "a", text: "`old-one.md`" }];
    const now = [...before, { id: "b", text: "`new-one.md` and `gone.ts`" }];
    const page = host();
    const names = namesSince(before, now, (entry) => entry.text);
    expect(unknownNames(names, page)).toEqual(["new-one.md", "gone.ts"]);
    await prefetchNames(names, page);
    // One that names nothing is known to, and nothing waits for it again.
    expect(unknownNames(names, page)).toEqual([]);
  });
});

describe("a post that arrives", () => {
  const text = "It is in `arrives.md`, in docs/arrives.md and at `https://example.com/a`.";
  const chips = (props: { streaming: boolean; wordEvery?: number }, page: ChipHost) =>
    renderToStaticMarkup(createElement(ChipHostContext, { value: page }, createElement(Markdown, { text, ...props }))).match(/class="chip/g)?.length ?? 0;

  it("has its links while its words still fade in, as it has them after", async () => {
    const page = host();
    await prefetchNames(chipNames(text), page);
    expect(chips({ streaming: false }, page)).toBe(3);
    expect(chips({ streaming: true, wordEvery: 5 }, page)).toBe(3);
  });

  it("is not a reply under way, whose code is half written: only the path in its prose is a link yet", async () => {
    const page = host();
    await prefetchNames(chipNames(text), page);
    expect(chips({ streaming: true }, page)).toBe(1);
  });
});

describe("a thread's name in a post", () => {
  it("is its link in the first frame, unless a file could have it", () => {
    expect(isThreadAtOnce("fix-the-login")).toBe(true);
    expect(isThreadAtOnce("v2.notes")).toBe(false);
  });

  it("has the post drawn again only when a thread the post names changes", () => {
    const threads = "fix-login\tFix the login\nprices\tCompare ingredient prices";
    expect(tasksNamed("Compare  ingredient\nprices is done.", threads)).toBe("prices\tCompare ingredient prices");
    expect(tasksNamed("fix-login goes on.", threads)).toBe("fix-login\tFix the login");
    expect(tasksNamed("Nothing of theirs.", threads)).toBe("");
  });
});
