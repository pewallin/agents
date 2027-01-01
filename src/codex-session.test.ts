import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { codexPermissionOptions, codexPlanToolConfig, codexUpdateCheckConfig, createCodexSessionLaunchPlan, runPaneLocalCodexSession } from "./codex-session.js";

/** No update notice at start: a menu in the TUI that would take a Chat view's pane to its terminal. */
const NO_UPDATE_CHECK = ["-c", "check_for_update_on_startup=false"];

describe("createCodexSessionLaunchPlan", () => {
  it("routes the Codex TUI through a pane-local app server", () => {
    const plan = createCodexSessionLaunchPlan({
      command: "codex --dangerously-bypass-approvals-and-sandbox resume 'thread-123'",
      paneId: "%346",
      runtimeTempDir: "/tmp/agents-runtime",
      processId: 4242,
      supportsNoDaemon: true,
      supportsServerToken: false,
      codexConfig: "",
    });

    expect(plan.endpointMetadataPath).toBe("/tmp/agents-runtime/codex-app-server/pane-346.json");
    expect(plan.logPath).toBe("/tmp/agents-runtime/codex-app-server/pane-346-4242.log");
    // Codex refuses permission options on a TUI that resumes over --remote (codex 0.166): the
    // pane's app-server takes them as its config instead.
    expect(plan.server).toEqual({
      executable: "codex",
      args: [
        "app-server",
        "-c", 'approval_policy="never"',
        "-c", 'sandbox_mode="danger-full-access"',
        "-c", "tools.update_plan.enabled=true",
        "--listen",
        "ws://127.0.0.1:0",
      ],
    });
    expect(plan.tui).toEqual({ executable: "codex", args: [...NO_UPDATE_CHECK, "resume", "thread-123"] });
    // The thread is resumed on the app-server with them before the TUI attaches, and the ACP view
    // starts in the same mode, so its turns run as the TUI's do.
    expect(plan.resumePermissions).toEqual({ threadId: "thread-123", approvalPolicy: "never", sandbox: "danger-full-access" });
    expect(plan.viewMode).toBe("agent-full-access");
    // Without an app-server Codex runs on its own, with the options as given.
    expect(plan.plainTui.args).toEqual(["--no-daemon", "-c", "tools.update_plan.enabled=true", ...NO_UPDATE_CHECK, "--dangerously-bypass-approvals-and-sandbox", "resume", "thread-123"]);
  });

  it("keeps the permission options of a new session in its TUI too, and gives them to the app-server", () => {
    const plan = createCodexSessionLaunchPlan({
      command: "codex -a on-request --sandbox=workspace-write -c approval_policy=untrusted -c model=o3 -m gpt-6 'Fix it -s'",
      paneId: "%1", runtimeTempDir: "/tmp/agents-runtime", processId: 1, supportsNoDaemon: false, supportsServerToken: false, codexConfig: "",
    });
    expect(plan.tui.args).toEqual([...NO_UPDATE_CHECK, "-a", "on-request", "--sandbox=workspace-write", "-c", "approval_policy=untrusted", "-c", "model=o3", "-m", "gpt-6", "Fix it -s"]);
    expect(plan.server.args).toEqual(["app-server", "-c", 'approval_policy="untrusted"', "-c", 'sandbox_mode="workspace-write"', "-c", "tools.update_plan.enabled=true", "--listen", "ws://127.0.0.1:0"]);
  });

  it("tells permission options from the rest of a Codex command", () => {
    expect(codexPermissionOptions(["--full-auto", "resume", "--last", "--", "--yolo"])).toEqual({
      serverConfig: ["-c", 'approval_policy="on-request"', "-c", 'sandbox_mode="workspace-write"'],
      rest: ["resume", "--last", "--", "--yolo"],
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
    });
    expect(codexPermissionOptions(["--config", 'sandbox_mode="read-only"', "-s", "danger-full-access", "resume", "t1"])).toEqual({
      serverConfig: ["-c", 'sandbox_mode="danger-full-access"'],
      rest: ["resume", "t1"],
      approvalPolicy: undefined,
      sandboxMode: "danger-full-access",
    });
  });

  it("drops --no-daemon, which Codex refuses beside the --remote it adds", () => {
    const plan = createCodexSessionLaunchPlan({
      command: "codex --no-daemon -m gpt-6-astra 'ROLE: worker.'",
      paneId: "%25",
      runtimeTempDir: "/tmp/agents-runtime",
      processId: 4242,
      supportsNoDaemon: true,
      supportsServerToken: false,
      codexConfig: "",
    });

    expect(plan.tui.args).toEqual([...NO_UPDATE_CHECK, "-m", "gpt-6-astra", "ROLE: worker."]);
  });

  it("drops a --remote the command inherited, so the TUI runs on this pane's app-server only", () => {
    const plan = createCodexSessionLaunchPlan({
      command: "codex --remote ws://127.0.0.1:9 --remote-auth-token-env=TOKEN --no-daemon -c model_reasoning_effort=high resume --last -- '--remote stays in the prompt'",
      paneId: "%25",
      runtimeTempDir: "/tmp/agents-runtime",
      processId: 4242,
      supportsNoDaemon: true,
      supportsServerToken: false,
      codexConfig: "",
    });

    expect(plan.tui.args).toEqual([
      ...NO_UPDATE_CHECK, "-c", "model_reasoning_effort=high", "resume", "--last", "--", "--remote stays in the prompt",
    ]);
    expect(plan.plainTui.args).toEqual(["--no-daemon", "-c", "tools.update_plan.enabled=true", ...plan.tui.args]);
  });

  it("starts the TUI on its own with --no-daemon only where Codex has it", () => {
    const input = { command: "codex -m gpt-test", paneId: "%25", runtimeTempDir: "/tmp/agents-runtime", processId: 1, codexConfig: "check_for_update_on_startup = true\n[tools.update_plan]\nenabled = false\n" };
    expect(createCodexSessionLaunchPlan({ ...input, supportsNoDaemon: true, supportsServerToken: false }).plainTui.args).toEqual(["--no-daemon", "-m", "gpt-test"]);
    expect(createCodexSessionLaunchPlan({ ...input, supportsNoDaemon: false, supportsServerToken: false }).plainTui.args).toEqual(["-m", "gpt-test"]);
  });

  it("starts Codex without its update notice unless the user set the check in the command or config.toml", () => {
    expect(codexUpdateCheckConfig(["-m", "gpt-test"], "")).toEqual(NO_UPDATE_CHECK);
    expect(codexUpdateCheckConfig([], "# check_for_update_on_startup = true\n")).toEqual(NO_UPDATE_CHECK);
    expect(codexUpdateCheckConfig([], "check_for_update_on_startup = true\n")).toEqual([]);
    expect(codexUpdateCheckConfig(["-c", "check_for_update_on_startup=true"], "")).toEqual([]);
    expect(codexUpdateCheckConfig(["--config=check_for_update_on_startup=true"], "")).toEqual([]);
    expect(codexUpdateCheckConfig(["--", "-c check_for_update_on_startup=true"], "")).toEqual(NO_UPDATE_CHECK);
  });

  it("turns Codex's todo list on unless the user set it in the command or config.toml", () => {
    const on = ["-c", "tools.update_plan.enabled=true"];
    expect(codexPlanToolConfig(["-m", "gpt-test"], "")).toEqual(on);
    expect(codexPlanToolConfig([], "model = \"gpt-6\"\n# update_plan is a comment\n")).toEqual(on);
    expect(codexPlanToolConfig([], "[tools.update_plan]\nenabled = false\n")).toEqual([]);
    expect(codexPlanToolConfig([], "[tools]\nupdate_plan = { enabled = false }\n")).toEqual([]);
    expect(codexPlanToolConfig(["-c", "tools.update_plan.enabled=false"], "")).toEqual([]);
    expect(codexPlanToolConfig(["--config=tools.update_plan.enabled=false"], "")).toEqual([]);
    // A prompt that mentions it is not a setting.
    expect(codexPlanToolConfig(["--", "-c tools.update_plan.enabled=false"], "")).toEqual(on);
  });

  it("keeps the pane identity in the app-server environment, gives the TUI the server's token, and cleans up", () => {
    const directory = mkdtempSync(join(tmpdir(), "agents-codex-session-"));
    const runtimeDirectory = `${realpathSync("/tmp")}/agents-codex-runtime-${process.pid}`;
    const executable = join(directory, "codex");
    const outputPath = join(directory, "tui.json");
    writeFileSync(executable, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "app-server") {
  fs.writeFileSync(process.env.CODEX_SESSION_TEST_OUTPUT + ".server", JSON.stringify(args));
  process.stderr.write("  listening on: ws://127.0.0.1:43123\\n");
  const timer = setInterval(() => {}, 1000);
  process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
} else {
  fs.writeFileSync(process.env.CODEX_SESSION_TEST_OUTPUT, JSON.stringify({
    args,
    paneId: process.env.TMUX_PANE,
    token: process.env.AGENTS_CODEX_APP_SERVER_TOKEN,
    endpoint: JSON.parse(fs.readFileSync(process.env.CODEX_SESSION_TEST_METADATA_PATH, "utf8")),
  }));
}
`);
    chmodSync(executable, 0o755);

    try {
      const result = runPaneLocalCodexSession({
        acpHostArgv: null,
        codexConfig: "",
        command: `${executable} --model gpt-test`,
        paneId: "%55",
        runtimeTempDir: runtimeDirectory,
        processId: 101,
        supportsNoDaemon: true,
        supportsServerToken: true,
        environment: {
          ...process.env,
          TMUX_PANE: "%55",
          CODEX_SESSION_TEST_OUTPUT: outputPath,
          CODEX_SESSION_TEST_METADATA_PATH: join(runtimeDirectory, "codex-app-server", "pane-55.json"),
        },
      });

      expect(result.status).toBe(0);
      const tokenPath = join(runtimeDirectory, "codex-app-server", "token");
      const token = readFileSync(tokenPath, "utf8");
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
      const server = JSON.parse(readFileSync(`${outputPath}.server`, "utf8")) as string[];
      expect(server.slice(-4)).toEqual(["--ws-auth", "capability-token", "--ws-token-file", tokenPath]);
      expect(server.join(" ")).not.toContain(token);
      expect(JSON.parse(readFileSync(outputPath, "utf8"))).toEqual({
        args: [
          "--remote",
          "ws://127.0.0.1:43123",
          "--remote-auth-token-env",
          "AGENTS_CODEX_APP_SERVER_TOKEN",
          ...NO_UPDATE_CHECK,
          "--model",
          "gpt-test",
        ],
        paneId: "%55",
        token,
        endpoint: {
          url: "ws://127.0.0.1:43123",
          processId: 101,
        },
      });
      expect(result.endpointMetadataRemoved).toBe(true);
    } catch (error) {
      const logPath = join(runtimeDirectory, "codex-app-server", "pane-55-101.log");
      const log = readFileSync(logPath, "utf8");
      throw new Error(`${String(error)}\n${log}`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("starts Codex without an app-server when the app-server does not start, so the agent still runs", () => {
    const directory = mkdtempSync(join(tmpdir(), "agents-codex-session-"));
    const runtimeDirectory = `${realpathSync("/tmp")}/agents-codex-runtime-fallback-${process.pid}`;
    const executable = join(directory, "codex");
    const outputPath = join(directory, "tui.json");
    writeFileSync(executable, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "app-server") {
  process.stderr.write("error: address in use\\n");
  process.exit(1);
} else {
  fs.writeFileSync(process.env.CODEX_SESSION_TEST_OUTPUT, JSON.stringify({ args }));
  process.exit(7);
}
`);
    chmodSync(executable, 0o755);

    try {
      const result = runPaneLocalCodexSession({
        acpHostArgv: null,
        codexConfig: "",
        command: `${executable} --no-daemon -m gpt-test 'ROLE: worker.'`,
        paneId: "%56",
        runtimeTempDir: runtimeDirectory,
        processId: 102,
        startupTimeoutMs: 500,
        supportsNoDaemon: true,
        supportsServerToken: false,
        environment: { ...process.env, TMUX_PANE: "%56", CODEX_SESSION_TEST_OUTPUT: outputPath },
      });

      // Codex on its own, never on the shared daemon, and its own exit status.
      expect(JSON.parse(readFileSync(outputPath, "utf8"))).toEqual({
        args: ["--no-daemon", "-c", "tools.update_plan.enabled=true", ...NO_UPDATE_CHECK, "-m", "gpt-test", "ROLE: worker."],
      });
      expect(result.status).toBe(7);
      expect(result.appServer).toBe(false);
      expect(result.endpointMetadataRemoved).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("removes the endpoint when Codex exits, so no one connects to an app-server that is gone", () => {
    const directory = mkdtempSync(join(tmpdir(), "agents-codex-session-"));
    const runtimeDirectory = `${realpathSync("/tmp")}/agents-codex-runtime-exit-${process.pid}`;
    const executable = join(directory, "codex");
    writeFileSync(executable, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "app-server") {
  process.stderr.write("  listening on: ws://127.0.0.1:43124\\n");
  const timer = setInterval(() => {}, 1000);
  process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
} else {
  process.exit(3);
}
`);
    chmodSync(executable, 0o755);

    try {
      const result = runPaneLocalCodexSession({
        acpHostArgv: null,
        codexConfig: "",
        command: `${executable}`,
        paneId: "%57",
        runtimeTempDir: runtimeDirectory,
        processId: 103,
        supportsNoDaemon: true,
        supportsServerToken: false,
        environment: { ...process.env, TMUX_PANE: "%57" },
      });

      expect(result.status).toBe(3);
      expect(result.appServer).toBe(true);
      expect(result.endpointMetadataRemoved).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });
});
