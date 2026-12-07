import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendRun, recordDir } from "./record.js";
import { normalPaneID, paneThread } from "./pane-lookup.js";

let program: string;
beforeEach(() => {
  program = fs.mkdtempSync(path.join(os.tmpdir(), "pane-lookup-"));
  for (const [task, title] of [["cart", "Fix the cart"], ["search", "Speed up search"]]) {
    fs.mkdirSync(path.join(program, "tasks", task), { recursive: true });
    fs.writeFileSync(path.join(program, "tasks", task, "task.json"), JSON.stringify({ title }));
  }
  appendRun(recordDir(program), { id: "run-c", agent: "claude", startedAt: "2026-12-07T10:00:00Z", uuid: "u-c", session: "s-c" } as never);
  appendRun(recordDir(program, "cart"), { id: "run-1", agent: "codex", startedAt: "2026-12-07T10:01:00Z", uuid: "u-1", session: "s-1" } as never);
  appendRun(recordDir(program, "search"), { id: "run-2", agent: "kiro", startedAt: "2026-12-07T10:02:00Z", uuid: "u-2", session: "s-2" } as never);
});
afterEach(() => fs.rmSync(program, { recursive: true, force: true }));

const view = (url: string) => Buffer.from(JSON.stringify({ surface: { web: { _0: { url: { _0: url } } } } })).toString("base64");

describe("a pane the user names", () => {
  it("is the thread whose agent runs in it", () => {
    expect(paneThread(program, { pane: "%27", run: "run-2", program }, "%27")).toEqual({ pane: "%27", task: "search", title: "Speed up search", shows: "runs the thread's agent" });
    expect(paneThread(program, { pane: "%9", run: "run-c", program }, "9")).toMatchObject({ coordinator: true, shows: "runs the coordinator's agent" });
  });

  it("is the thread whose page, transcript or agent view it shows", () => {
    const page = `agents-page://local/index.html?page=record&program=${encodeURIComponent(program)}&task=cart`;
    expect(paneThread(program, { pane: "%31", view: view(page) }, "%31")).toMatchObject({ task: "cart", shows: "shows the thread's page" });
    const transcript = `agents-page://local/index.html?page=transcript&program=${encodeURIComponent(program)}&task=search&run=run-2`;
    expect(paneThread(program, { pane: "%32", view: view(transcript) }, "%32")).toMatchObject({ task: "search" });
    expect(paneThread(program, { pane: "%33", view: view("http://127.0.0.1:4000/acp-view/%2533/thread/s-1?agents-next=acp-view") }, "%33")).toMatchObject({ task: "cart", shows: "shows the thread's agent" });
    const coordinator = `agents-page://local/index.html?page=record&program=${encodeURIComponent(program)}`;
    expect(paneThread(program, { pane: "%34", view: view(coordinator) }, "%34")).toMatchObject({ coordinator: true, shows: "shows the coordinator's page" });
  });

  it("names another project's thread with that project", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "pane-lookup-other-"));
    fs.mkdirSync(path.join(other, "tasks", "docs"), { recursive: true });
    appendRun(recordDir(other, "docs"), { id: "run-9", agent: "pi", startedAt: "2026-12-07T10:03:00Z" } as never);
    expect(paneThread(program, { pane: "%40", run: "run-9", program: other }, "%40")).toMatchObject({ task: "docs", program: other });
    fs.rmSync(other, { recursive: true, force: true });
  });

  it("says when it is no thread's, or not there, instead of a guess", () => {
    const shell = paneThread(program, { pane: "%27", command: "zsh", cwd: "/Users/x/code" }, "%27");
    expect(shell.task).toBeUndefined();
    expect(shell.shows).toBe("is no thread's: it shows zsh in /Users/x/code");
    expect(shell.next).toMatch(/ask which thread they mean; never pick one by its number/);
    const gone = paneThread(program, undefined, "27");
    expect(gone).toMatchObject({ pane: "%27", shows: "no pane: tmux has no pane by that id now" });
    expect(gone.task).toBeUndefined();
    // A run the records do not know is no thread either.
    expect(paneThread(program, { pane: "%5", run: "run-unknown", program, command: "node" }, "%5").task).toBeUndefined();
  });

  it("takes the id with or without its %", () => {
    expect(normalPaneID("27")).toBe("%27");
    expect(normalPaneID(" %27 ")).toBe("%27");
    expect(normalPaneID("cart")).toBeUndefined();
  });
});
