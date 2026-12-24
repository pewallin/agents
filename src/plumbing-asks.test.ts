import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPlumbingAsk, shellCommands, skillFolders } from "./plumbing-asks.js";

const places = { cli: "/home/p/.agents/agents-next/bin/agents", program: "/home/p/.agents/projects/shop", readable: ["/app/skills"] };
const shell = (command: string, title = command) => ({ title, kind: "execute", rawInput: { command } });

describe("a project's own plumbing", () => {
  it("cuts a shell line at unquoted separators and refuses what it does not read", () => {
    expect(shellCommands(`C=/x; $C agent post "a; b && c" && echo rc=$? 2>&1`)).toEqual(["C=/x", `$C agent post "a; b && c"`, "echo rc=$? 2>&1"]);
    expect(shellCommands("cat > f <<'EOF'")).toBeUndefined();
    expect(shellCommands("echo $(rm -rf x)")).toBeUndefined();
    expect(shellCommands("ls > out.txt")).toBeUndefined();
    expect(shellCommands("ls 2>/dev/null")).toEqual(["ls 2>/dev/null"]);
  });

  it("allows the agents CLI, by its path or a variable set to it, with echo and reads of the project's files", () => {
    expect(isPlumbingAsk(shell(`${places.cli} agent language Swedish && ${places.cli} agent status --json`), places)).toBe(true);
    expect(isPlumbingAsk(shell(`C=${places.cli}; $C agent spawn --title "Fixa moms" "## Goal; fix it"; echo rc=$?`), places)).toBe(true);
    expect(isPlumbingAsk(shell(`P=${places.program}; cat $P/MEMORY.md; tail -40 "$P/thread.jsonl"`), places)).toBe(true);
    // Kiro: the command only in the title.
    expect(isPlumbingAsk({ title: `${places.cli} agent post "Klart"`, kind: "other" }, places)).toBe(true);
    expect(isPlumbingAsk({ title: "@agents/post" }, places)).toBe(true);
    // Titled by its bare name (Peter's card, 2026-12-16: "May it: post?"), with the agents tool's input.
    expect(isPlumbingAsk({ title: "post", kind: "other", rawInput: { text: "Klart" } }, places)).toBe(true);
    expect(isPlumbingAsk({ title: "mcp.agents.post", kind: "execute", rawInput: { server: "agents", tool: "post", arguments: { text: "Klart" } } }, places)).toBe(true);
    expect(isPlumbingAsk(shell(`cd ${places.program}; cat WORKER.md; echo ----; cat tasks/fix/brief.md`), places)).toBe(true);
    expect(isPlumbingAsk({ title: "Edit MEMORY.md", kind: "edit", locations: [{ path: `${places.program}/MEMORY.md` }] }, places)).toBe(true);
    expect(isPlumbingAsk({ title: "mcp__agents__report" }, places)).toBe(true);
    expect(isPlumbingAsk({ title: "Read WORKER.md", kind: "read", locations: [{ path: `${places.program}/WORKER.md` }] }, places)).toBe(true);
    expect(isPlumbingAsk({ title: "Read File", kind: "read", rawInput: { ops: [{ path: "/app/skills/agents-coordinator/coordinator.md" }] } }, places)).toBe(true);
    // A skill in the app's bundle, its path quoted for its space (a Claude coordinator's first read).
    const bundled = { ...places, readable: ["/Apps/Agents Next.app/Contents/Resources/skills"] };
    expect(isPlumbingAsk(shell(`cat "/Apps/Agents Next.app/Contents/Resources/skills/agents-coordinator/coordinator.md" | head -150; echo ----; cat ${places.program}/MEMORY.md; echo ----; tail -40 ${places.program}/thread.jsonl; echo ----; ${places.cli} agent status --json`), bundled)).toBe(true);
    expect(isPlumbingAsk(shell(`cat "/Apps/Agents Next.app/Contents/Resources/other file"`), bundled)).toBe(false);
    expect(isPlumbingAsk(shell(`cat /home/p/code/shop/.env | head -5`), places)).toBe(false);
    expect(isPlumbingAsk(shell(`cd ${places.program}; ls`), places)).toBe(false);
  });

  it("asks the user about everything else", () => {
    expect(isPlumbingAsk(shell("ls /home/p/code/shop"), places)).toBe(false);
    expect(isPlumbingAsk(shell(`${places.cli} agent status --json && git commit -am x`), places)).toBe(false);
    expect(isPlumbingAsk(shell(`C=/tmp/evil; $C agent status`), places)).toBe(false);
    expect(isPlumbingAsk(shell(`cat ${places.program}/../other/secret`), places)).toBe(false);
    expect(isPlumbingAsk(shell(`P=${places.program}; cat > $P/MEMORY.md <<'EOF'`), places)).toBe(false);
    expect(isPlumbingAsk({ title: "Read File", kind: "read", locations: [{ path: "/home/p/code/shop/src/cart.py" }] }, places)).toBe(false);
    expect(isPlumbingAsk({ title: "Write File", kind: "edit", locations: [{ path: "/app/skills/agents-coordinator/coordinator.md" }] }, places)).toBe(false);
    // The records are the CLI's to write: an answer of the user's stands in one.
    for (const file of ["conversation.jsonl", "tasks/fix/conversation.jsonl", "tasks/fix/task.json", "program.json", ".run/m-1.md", "tasks/fix/../../../other/MEMORY.md"]) {
      expect(isPlumbingAsk({ title: `Edit ${file}`, kind: "edit", rawInput: { file_path: `${places.program}/${file}` } }, places)).toBe(false);
    }
    expect(isPlumbingAsk({ title: "Edit", kind: "edit", rawInput: { file_path: `${places.program}/tasks/fix/report.md` } }, places)).toBe(true);
    expect(isPlumbingAsk(shell("cd /home/p/code/shop && cat calc.py"), places)).toBe(false);
    expect(isPlumbingAsk(shell("cat WORKER.md"), places)).toBe(false);
    expect(isPlumbingAsk({ title: "@agents/post; rm" }, places)).toBe(false);
  });
});

describe("the skills a subagent may read", () => {
  it("are the ones the shared CLI pins and where they link to", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skills-")));
    const bundle = path.join(root, "Agents Next.app", "skills");
    fs.mkdirSync(path.join(bundle, "agents-next"), { recursive: true });
    fs.mkdirSync(path.join(root, "home"));
    fs.symlinkSync(path.join(bundle, "agents-next"), path.join(root, "home", "agents-next"));
    const cli = path.join(root, "agents-next");
    fs.writeFileSync(cli, `#!/bin/sh\nexport AGENTS_APP_SKILL_DIR='${path.join(bundle, "agents-next")}'\nexec node cli.js "$@"\n`);
    expect(skillFolders(cli, undefined, {})).toEqual([bundle]);
    expect(skillFolders(path.join(root, "missing"), path.join(root, "home", "agents-next"), {})).toEqual([path.join(root, "home"), bundle]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
