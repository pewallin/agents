import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { appAskRequests, readAppAsks } from "./app-asks";
import { AppAskCards } from "./record-view";
import type { RecordPageData } from "./record-page";

// An agent in a project's own session (a thread's or the coordinator's subagent) has no pane the
// app shows: its app command waits on its thread's page, as the chat view's card, with the script
// as the card's detail.
describe("app asks on a thread's page", () => {
  it("draw the chat view's card with the command's detail and its answers", () => {
    const requests = appAskRequests(readAppAsks({ asks: [{
      id: "ask-0e1f2a3b", line: "Claude wants to run a script in Shop · localhost:5173", detail: "return document.title", offer: false,
      choices: [{ answer: "allow", title: "Allow" }, { answer: "always", title: "Always Allow" }, { answer: "deny", title: "Deny" }],
    }] }));
    const thread = renderToStaticMarkup(createElement(AppAskCards, { requests, data: { task: "cart", host: { cwd: "/repo" } } as unknown as RecordPageData }));
    expect(thread).toContain("The thread asks you");
    expect(thread).toContain("Claude wants to run a script in Shop · localhost:5173");
    expect(thread).toContain("return document.title");
    for (const answer of ["Allow", "Always Allow", "Deny"]) expect(thread).toContain(`>${answer}<`);
    const coordinator = renderToStaticMarkup(createElement(AppAskCards, { requests, data: { host: { cwd: "/repo" } } as unknown as RecordPageData }));
    expect(coordinator).toContain("The coordinator asks you");
    expect(renderToStaticMarkup(createElement(AppAskCards, { requests: [], data: { task: "cart" } as unknown as RecordPageData }))).toBe("");
  });
});
