import { describe, expect, it } from "vitest";
import { isPlumbingAsk, shellCommands } from "./plumbing-asks.js";

const places = { cli: "/home/p/.agents/agents-app/bin/agents-app-control", program: "/home/p/.agents/projects/shop", readable: ["/app/skills"] };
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
    expect(isPlumbingAsk(shell(`cd ${places.program}; cat WORKER.md; echo ----; cat tasks/fix/brief.md`), places)).toBe(true);
    expect(isPlumbingAsk({ title: "Edit MEMORY.md", kind: "edit", locations: [{ path: `${places.program}/MEMORY.md` }] }, places)).toBe(true);
    expect(isPlumbingAsk({ title: "mcp__agents__report" }, places)).toBe(true);
    expect(isPlumbingAsk({ title: "Read WORKER.md", kind: "read", locations: [{ path: `${places.program}/WORKER.md` }] }, places)).toBe(true);
    expect(isPlumbingAsk({ title: "Read File", kind: "read", rawInput: { ops: [{ path: "/app/skills/agents-coordinator/coordinator.md" }] } }, places)).toBe(true);
  });

  it("asks the user about everything else", () => {
    expect(isPlumbingAsk(shell("ls /home/p/code/shop"), places)).toBe(false);
    expect(isPlumbingAsk(shell(`${places.cli} agent status --json && git commit -am x`), places)).toBe(false);
    expect(isPlumbingAsk(shell(`C=/tmp/evil; $C agent status`), places)).toBe(false);
    expect(isPlumbingAsk(shell(`cat ${places.program}/../other/secret`), places)).toBe(false);
    expect(isPlumbingAsk(shell(`P=${places.program}; cat > $P/MEMORY.md <<'EOF'`), places)).toBe(false);
    expect(isPlumbingAsk({ title: "Read File", kind: "read", locations: [{ path: "/home/p/code/shop/src/cart.py" }] }, places)).toBe(false);
    expect(isPlumbingAsk({ title: "Write File", kind: "edit", locations: [{ path: "/app/skills/agents-coordinator/coordinator.md" }] }, places)).toBe(false);
    expect(isPlumbingAsk(shell("cd /home/p/code/shop && cat calc.py"), places)).toBe(false);
    expect(isPlumbingAsk(shell("cat WORKER.md"), places)).toBe(false);
    expect(isPlumbingAsk({ title: "@agents/post; rm" }, places)).toBe(false);
  });
});
