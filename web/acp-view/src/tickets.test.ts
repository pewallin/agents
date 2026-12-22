import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { applyTicketLook, ticketRules, ticketTokens, typedTicketTokens, wholeTicket, type TicketRule } from "./tickets";

const jira: TicketRule = { prefix: "AB-", url: "https://jira.example.com/browse/{id}" };

describe("ticket ids in prose", () => {
  it("takes only well-formed rules from the look", () => {
    expect(ticketRules(undefined)).toEqual([]);
    expect(ticketRules({ tickets: "x" })).toEqual([]);
    expect(ticketRules({ tickets: [
      { prefix: "AB-", url: "https://jira.example.com/browse/{id}" },
      { prefix: "OPS-", url: "https://t.example/{number}" },
      { prefix: "BAD-", url: "javascript:alert('{id}')" },
      { prefix: "NOID-", url: "https://t.example/" },
      { prefix: "", url: "https://t.example/{id}" },
    ] })).toEqual([jira, { prefix: "OPS-", url: "https://t.example/{number}" }]);
  });

  it("links an id as a word of its own", () => {
    const ids = (text: string) => ticketTokens(text, [jira]).map((token) => token.id);
    expect(ids("Fixed AB-1042 and (AB-12), see AB-7.")).toEqual(["AB-1042", "AB-12", "AB-7"]);
    expect(ids("ab-1042 too")).toEqual([]);
    expect(ids("AB-12345")).toEqual(["AB-12345"]);
    expect(ids("CRAB-12 AB-12-fix src/AB-12 AB-12.md AB-12x AB-")).toEqual([]);
    expect(ticketTokens("AB-1042", [jira])[0].href).toBe("https://jira.example.com/browse/AB-1042");
    expect(ticketTokens("OPS-5", [{ prefix: "OPS-", url: "https://t.example/{number}?k={id}" }])[0].href).toBe("https://t.example/5?k=OPS-5");
  });

  it("leaves ids in code alone in what you typed", () => {
    expect(typedTicketTokens("AB-1 `AB-2` ```\nAB-3\n``` AB-4", [jira]).map((token) => token.id)).toEqual(["AB-1", "AB-4"]);
  });
});

describe("ticket ids in the agent's text", () => {
  it("become chips in prose and in backticks, never in a code block or a link's text", async () => {
    applyTicketLook({ tickets: [jira] });
    const { default: Markdown } = await import("./markdown");
    const html = renderToStaticMarkup(createElement(Markdown, {
      text: "Done with AB-1042.\n\n`AB-1111` and [the ticket](https://example.com/x) AB-2222\n\n```\nAB-3333\n```",
      streaming: false,
    }));
    expect(html).toContain('class="chip ticket"');
    expect(html).toContain('data-path="https://jira.example.com/browse/AB-1042"');
    expect(html).toContain('data-path="https://jira.example.com/browse/AB-2222"');
    // An id in backticks is still the ticket (Peter, 2026-12-09: links are chips, not code).
    expect(html).toContain('data-path="https://jira.example.com/browse/AB-1111"');
    expect(html).not.toContain("browse/AB-3333");
    applyTicketLook({ tickets: [] });
  });
});

describe("titles of links and tickets", () => {
  it("are asked for once as the pointer reaches the chip, and kept", async () => {
    const { prefetchTitle } = await import("./chips");
    let asked = 0;
    const host = { hostJson: async () => { asked += 1; return { title: "Example", site: "example.com" }; } } as unknown as Parameters<typeof prefetchTitle>[1];
    prefetchTitle({ kind: "url", url: "https://example.com/a" }, host);
    prefetchTitle({ kind: "url", url: "https://example.com/a" }, host);
    prefetchTitle({ kind: "file", path: "/a", rel: "a" }, host);
    await Promise.resolve();
    expect(asked).toBe(1);
  });

  it("takes a ticket in backticks only when the code is the id alone", () => {
    const rule: TicketRule = { prefix: "PLAT-", url: "https://tickets.example.com/browse/{id}" };
    expect(wholeTicket("PLAT-415", [rule])).toMatchObject({ id: "PLAT-415", href: "https://tickets.example.com/browse/PLAT-415" });
    expect(wholeTicket("fix PLAT-415", [rule])).toBeUndefined();
    expect(wholeTicket("PLAT-415-retry", [rule])).toBeUndefined();
  });
});
