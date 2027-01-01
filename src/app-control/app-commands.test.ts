import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { commandsHelp, controlHelp, normalizeControlParams, requireFile, topicHelp, whatHappened } from "./app-commands.js";
import { catalogCommand } from "./catalog.js";
import { movedAppCommand, parseCommand } from "./command.js";

describe("agents app commands", () => {
  it("reads a bare pane number as a local pane", () => {
    expect(normalizeControlParams("pane.close", { pane: "%5" }).pane).toBe("local:%5");
    expect(normalizeControlParams("pane.close", { pane: "5" }).pane).toBe("local:%5");
    expect(normalizeControlParams("pane.move", { pane: "local:%5", beside: "%2" }).beside).toBe("local:%2");
  });

  it("turns a direction into a split", () => {
    expect(normalizeControlParams("web.open", { url: "localhost:3000", direction: "down" }))
      .toEqual({ url: "localhost:3000", axis: "vertical", placement: "split" });
    expect(normalizeControlParams("pane.split", { direction: "right" })).toEqual({ axis: "horizontal" });
  });

  it("resolves paths where the command runs", () => {
    expect(normalizeControlParams("file.open", { path: "README.md" }).path).toBe(path.resolve("README.md"));
    expect(normalizeControlParams("workspace.new", { cwd: "~/src" }).cwd).toBe(path.join(os.homedir(), "src"));
  });

  it("opens no pane for a file that is not there", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "open-file-"));
    const file = path.join(dir, "a.html");
    fs.writeFileSync(file, "<p>Hi</p>");
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const said = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(() => requireFile({ path: file, pane: "local:%1" })).not.toThrow();
      expect(() => requireFile({ path: path.join(dir, "b.html"), pane: "local:%1" })).toThrow("exit 2");
      expect(() => requireFile({ path: dir, pane: "local:%1" })).toThrow("exit 2");
      // Another computer's files are not here to look for.
      expect(() => requireFile({ path: path.join(dir, "b.html"), pane: "mini:%1" })).not.toThrow();
    } finally { exit.mockRestore(); said.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("takes a verb's text as words, from --file, or a brief by its name, once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verb-text-"));
    const file = path.join(dir, "q.md");
    fs.writeFileSync(file, "Which goes first?\n\n- import\n- export\n");
    expect(parseCommand(["agent", "ask", "--user", "--file", file])).toEqual({ kind: "agent-ask", text: "Which goes first?\n\n- import\n- export\n", params: { user: true } });
    expect(parseCommand(["agent", "spawn", "--title", "Do it", "--brief", "ROLE: worker\n\n## Goal"])).toEqual({ kind: "agent-spawn", prompt: "ROLE: worker\n\n## Goal", params: { title: "Do it" } });
    expect(parseCommand(["agent", "spawn", "--file", file, "--title", "Do it"]).prompt).toBe("Which goes first?\n\n- import\n- export\n");
    expect(parseCommand(["agent", "spawn", "--title", "Do it", "--brief-file", file])).toEqual({ kind: "agent-spawn", prompt: "Which goes first?\n\n- import\n- export\n", params: { title: "Do it" } });
    expect(parseCommand(["agent", "post", "--file", file]).text).toBe("Which goes first?\n\n- import\n- export\n");
    // A question for the user carries the files it rests on; nothing else takes --attach unsaid.
    expect(parseCommand(["agent", "ask", "--user", "Vilket?", "--attach", "/w/a.md", "--attach", "/w/b.md"]).params).toEqual({ user: true, attach: ["/w/a.md", "/w/b.md"] });
    const exit = vi.spyOn(process, "exit").mockImplementation(((code) => { throw new Error(`exit ${code}`); }) as never);
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(() => parseCommand(["agent", "ask", "Which?", "--file", file])).toThrow("exit 64");
      expect(() => parseCommand(["agent", "ask", "Which?", "--attach", file])).toThrow("exit 64");
      expect(() => parseCommand(["agent", "report", "Klart", "--done", "--attach", file])).toThrow("exit 64");
      expect(() => parseCommand(["agent", "spawn", "Go", "--brief", "Go", "--title", "Do it"])).toThrow("exit 64");
      expect(() => parseCommand(["agent", "spawn", "--title", "Do it"])).toThrow("exit 64");
      expect(() => parseCommand(["agent", "ask", "--user", "--file", path.join(dir, "none.md")])).toThrow("exit 2");
    } finally {
      exit.mockRestore();
      write.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses the commands an agent reaches for", () => {
    expect(parseCommand(["ls"])).toEqual({ kind: "ls" });
    expect(parseCommand(["open", "README.md", "--direction", "right"]))
      .toEqual({ kind: "invoke", controlID: "file.open", params: { direction: "right", path: "README.md" } });
    expect(parseCommand(["open", "localhost:8080"]).controlID).toBe("web.open");
    expect(parseCommand(["open", "https://example.com"]).controlID).toBe("web.open");
    expect(parseCommand(["workspace", "rename", "Shop work"]))
      .toEqual({ kind: "invoke", controlID: "workspace.rename", params: { name: "Shop work" } });
    expect(parseCommand(["workspace", "new", "--cwd", "../api", "--name", "API"]))
      .toEqual({ kind: "workspace-new", params: { cwd: "../api", name: "API" } });
    expect(parseCommand(["review", "--base", "main"])).toEqual({ kind: "review", params: { base: "main" } });
    expect(parseCommand(["surface", "send-text", "ls", "--pane", "%1", "--submit"]))
      .toEqual({ kind: "invoke", controlID: "surface.send-text", params: { pane: "%1", submit: "true", text: "ls" } });
  });

  it("answers --help with the command's own help", () => {
    expect(parseCommand(["workspace", "split", "--help"])).toEqual({ kind: "help", topic: "workspace" });
    expect(parseCommand(["pane", "close", "--help"])).toEqual({ kind: "help", topic: "pane.close" });
    expect(parseCommand(["help", "pane", "close"])).toEqual({ kind: "help", topic: "pane.close" });
    expect(parseCommand(["agent", "post", "--help"])).toEqual({ kind: "help", topic: "agent:post" });
    expect(parseCommand(["help", "review"])).toEqual({ kind: "help", topic: "review" });
    expect(topicHelp("review")).toContain("diff view");
  });

  it("runs any app command as <noun> <verb>, settings as setting <key>", () => {
    expect(parseCommand(["pane", "close", "--pane", "%5"])).toEqual({ kind: "invoke", controlID: "pane.close", params: { pane: "%5" } });
    expect(parseCommand(["pane", "zoom"])).toEqual({ kind: "invoke", controlID: "pane.zoom", params: {} });
    expect(parseCommand(["setting"])).toEqual({ kind: "socket", method: "settings.get", params: {} });
    expect(parseCommand(["setting", "terminal.theme"])).toEqual({ kind: "socket", method: "settings.get", params: { key: "terminal.theme" } });
    expect(parseCommand(["setting", "terminal.theme", "--value", "light"]))
      .toEqual({ kind: "socket", method: "settings.set", params: { key: "terminal.theme", value: "light" } });
    expect(parseCommand(["resize", "--width", "1400", "--height", "900"]))
      .toEqual({ kind: "socket", method: "window.resize", params: { width: 1400, height: 900 } });
    expect(parseCommand(["snapshot", "--path", "/tmp/w.png"]).method).toBe("window.snapshot");
  });

  it("answers an old form with the one that replaced it", () => {
    expect(movedAppCommand(["agent", "post", "Klart, PR uppe", "--json"])).toEqual({
      try: "agents post 'Klart, PR uppe'",
      message: "`agents app agent post` is now `agents post`. Run: agents post 'Klart, PR uppe'",
    });
    expect(movedAppCommand(["controls", "invoke", "pane.close", "--pane", "%5"]).try).toBe("agents app pane close --pane %5");
    expect(movedAppCommand(["controls", "list"]).try).toBe("agents app help commands");
    expect(movedAppCommand(["settings", "set", "terminal.theme", "light"]).try).toBe("agents app setting terminal.theme --value light");
    expect(movedAppCommand(["settings", "get"]).try).toBe("agents app help settings");
    expect(movedAppCommand(["mcp", "--as", "parser"]).try).toBe("agents mcp --as parser");
    expect(movedAppCommand(["feedback", "x"]).try).toBe("agents feedback x");
    expect(movedAppCommand(["pane", "close"])).toBeUndefined();
    expect(movedAppCommand(["ls"])).toBeUndefined();
    expect(movedAppCommand(["workspace", "split", "--direction", "right", "--json"]).try).toBe("agents app pane split --direction right");
    expect(movedAppCommand(["workspace", "tab"]).try).toBe("agents app pane new-tab");
    expect(movedAppCommand(["surface", "read-text", "--pane", "%1"]).try).toBe("agents app surface read --pane %1");
    expect(movedAppCommand(["workspace", "open-file-preview", "--path", "a.md"]).try).toBe("agents app file open --path a.md");
    expect(movedAppCommand(["pane", "zoom"])).toBeUndefined();
  });

  it("names the command an agent meant, in a line, not the whole usage (failures 2026-11-30 to 12-07)", () => {
    // A command of the CLI's own, given to the app.
    expect(movedAppCommand(["session-log", "--task", "wi07a", "--program", "/p"]).try).toBe("agents session-log --task wi07a --program /p");
    expect(movedAppCommand(["resolve", "a", "--dropped", "not wanted"]).try).toBe("agents resolve a --dropped 'not wanted'");
    // `app` once too often, and an old name under it.
    expect(movedAppCommand(["app", "surface", "read-text", "--pane", "%25", "--lines", "400"]).try).toBe("agents app surface read --pane %25 --lines 400");
    expect(movedAppCommand(["app", "pane", "close"]).try).toBe("agents app pane close");
    // The app's own commands say `app` twice: `agents app app welcome` runs app.welcome.
    expect(movedAppCommand(["app", "welcome"])).toBeUndefined();
    expect(parseCommand(["app", "welcome"])).toEqual({ kind: "invoke", controlID: "app.welcome", params: {} });
    // ... and without the noun, as agents first try it (eval 2026-12-16).
    expect(parseCommand(["toggle-right-panel", "--shown", "false"])).toEqual({ kind: "invoke", controlID: "app.toggle-right-panel", params: { shown: "false" } });
    // An app noun that is also a verb stays the app's.
    expect(movedAppCommand(["pane", "split"])).toBeUndefined();
    const refusal = (argv) => {
      const written = [];
      const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { written.push(String(chunk)); return true; });
      const exit = vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}`); });
      try { expect(() => parseCommand(argv)).toThrow("exit 64"); } finally { write.mockRestore(); exit.mockRestore(); }
      return JSON.parse(written.join("")).error;
    };
    const wrong = refusal(["sesion-lg", "--task", "a"]);
    expect(wrong.code).toBe("usage");
    expect(wrong.message).toMatch(/^No command 'agents app sesion-lg'\./);
    expect(wrong.message).toContain("agents app help commands");
    expect(wrong.message).toContain("Did you mean `agents session-log`?");
    // An option resolve does not know is refused, not passed over (it would resolve as done).
    expect(refusal(["agent", "resolve", "a", "--propose", "Målet är nått"]).message).toContain("takes no --propose");
    expect(wrong.message.length).toBeLessThan(300);
    const verb = refusal(["agent", "sesion-log"]);
    expect(verb.message).toContain("Did you mean `agents session-log`?");
    expect(verb.message.length).toBeLessThan(300);
  });

  it("helps from the bundled catalog while the app is not running", async () => {
    const token = process.env.AGENTS_APP_TOKEN;
    delete process.env.AGENTS_APP_TOKEN;
    try {
      const noSocket = path.join(os.tmpdir(), `agents-no-app-${process.pid}.sock`);
      const all = await commandsHelp(noSocket);
      expect(all).toContain("The app is not running");
      expect(all).toMatch(/agents app pane split +Split Pane/);
      expect(all).not.toContain("setting.");
      // Only a menu item in the app runs these yet.
      expect(all).not.toContain("agent.stop-turn");
      const one = await controlHelp(noSocket, "pane.new-tab");
      expect(one).toContain("pane.new-tab: New Pane Tab");
      expect(one).toContain("--beside");
    } finally {
      if (token !== undefined) process.env.AGENTS_APP_TOKEN = token;
    }
  });

  it("knows a command's arguments without asking the app", () => {
    expect(catalogCommand("pane.close")?.args?.some(argument => argument.name === "pane")).toBe(true);
    expect(catalogCommand("no.such")).toBeUndefined();
  });

  it("says what a command did: the panes it made and what it changed", () => {
    expect(whatHappened("pane.split", { pane: "local:%1" }, { newPane: "local:%9", kind: "terminal", workspace: "@4" }))
      .toEqual({ command: "pane.split", made: [{ ref: "local:%9", kind: "terminal", workspace: "@4" }], changed: {} });
    expect(whatHappened("pane.close", { pane: "local:%5" }, { closed: true }))
      .toEqual({ command: "pane.close", made: [], changed: { "local:%5": { closed: true } } });
    expect(whatHappened("pane.zoom", {}, {})).toEqual({ command: "pane.zoom", made: [], changed: {} });
    expect(whatHappened("pane.zoom", { pane: "local:%3" }, { output: "pane=local:%3 zoomed=true", pane: "local:%3" }))
      .toEqual({ command: "pane.zoom", made: [], changed: { "local:%3": { zoomed: true } } });
  });
});
