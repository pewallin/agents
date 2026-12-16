import { describe, expect, it } from "vitest";
import { MCP_APP_TOOLS, MCP_FEEDBACK_TOOL, MCP_TOOLS } from "./app-control/mcp.js";
import { AGENTS_TOOL_INPUTS, agentsTool, askWords, mcpTool } from "./permission-ask.js";
import { recordedToolCall } from "./acp-host.js";

describe("permission asks in plain words", () => {
  it("keeps the agents tools' inputs as the MCP server lists them", () => {
    const listed = Object.fromEntries([...MCP_TOOLS, ...MCP_APP_TOOLS, MCP_FEEDBACK_TOOL]
      .map((tool: { name: string; inputSchema?: { properties?: Record<string, unknown> } }) => [tool.name, Object.keys(tool.inputSchema?.properties ?? {})]));
    expect(AGENTS_TOOL_INPUTS).toEqual(listed);
  });

  it("reads an MCP tool however a harness titles it", () => {
    expect(mcpTool({ title: "mcp__agents__post" })).toEqual({ server: "agents", name: "post" });
    expect(mcpTool({ title: "@agents/post" })).toEqual({ server: "agents", name: "post" });
    expect(mcpTool({ title: "mcp.agents.post", rawInput: { server: "agents", tool: "post", arguments: { text: "Hej" } } })).toEqual({ server: "agents", name: "post" });
    expect(mcpTool({ title: "agents_post" })).toEqual({ server: "agents", name: "post" });
    expect(mcpTool({ title: "post", rawInput: { text: "Hej" } })).toEqual({ name: "post" });
    expect(mcpTool({ title: "Read File" })).toBeUndefined();
  });

  it("takes a bare tool name for the agents tool only when its input fits", () => {
    expect(agentsTool({ title: "post", rawInput: { text: "Klart", status: "Done" } })).toBe("post");
    expect(agentsTool({ title: "post", rawInput: { channel: "#general", text: "Hej" } })).toBeUndefined();
    expect(agentsTool({ title: "mcp__slack__post", rawInput: { text: "Hej" } })).toBeUndefined();
    expect(agentsTool({ title: "mcp.agents.report", rawInput: { server: "agents", tool: "report", arguments: { status: "Fixed it", state: "done" } } })).toBe("report");
  });

  it("says what the agent would do, not the tool's name", () => {
    // Peter's card, 2026-12-16: "May it: post?".
    expect(askWords({ title: "post", kind: "other", rawInput: { text: "PR 12 is open." } }, "Kiro"))
      .toMatchObject({ question: "May Kiro post this to you?", detail: "PR 12 is open.", prose: true, short: "post" });
    expect(askWords({ title: "mcp__agents__send", rawInput: { to: "parent", text: "Done" } }, "Claude").question).toBe("May Claude send this to its coordinator?");
    expect(askWords({ title: "mcp__agents__ask", rawInput: { question: "Deploy?", to_user: true } }, "Claude").question).toBe("May Claude ask you this?");
    expect(askWords({ title: "mcp__agents__app_run", rawInput: { command: "pane.split", args: { direction: "right" } } }, "Codex"))
      .toMatchObject({ question: "May Codex run pane.split in Agents Next?", detail: "direction: right" });
  });

  it("names any other tool with its server and arguments", () => {
    expect(askWords({ title: "mcp__github__create_issue", rawInput: { repo: "a/b", title: "Bug" } }, "Claude"))
      .toMatchObject({ question: "May Claude use create_issue from github?", detail: "repo: a/b\ntitle: Bug", short: "create_issue" });
  });

  it("asks about commands, files, plans and the rest as the chat view did", () => {
    expect(askWords({ title: "git push", kind: "execute", rawInput: { command: "git push origin main" } }, "Codex"))
      .toMatchObject({ question: "May Codex run this?", detail: "git push origin main", command: "git push origin main", short: "git push origin main" });
    expect(askWords({ title: "Edit /w/src/a.ts", kind: "edit", locations: [{ path: "/w/src/a.ts" }] }, "Claude", (path) => path.replace("/w/", "")).question).toBe("May Claude edit src/a.ts?");
    expect(askWords({ kind: "switch_mode" }, "Claude").question).toBe("Should Claude carry out the plan?");
    expect(askWords({ title: "Fetch", kind: "fetch", rawInput: { url: "https://example.com" } }, "Pi")).toMatchObject({ question: "May Pi open this?", detail: "https://example.com" });
    expect(askWords({ title: "Something odd" }, "Pi")).toMatchObject({ question: "May Pi do this?", detail: "Something odd" });
    expect(askWords({}, "Pi").question).toBe("May Pi go on?");
  });

  it("keeps a permission's tool call in the record with long input cut", () => {
    const kept = recordedToolCall({ toolCallId: "t1", title: " Write a.ts ", kind: "edit", rawInput: { path: "/w/a.ts", content: "x".repeat(5000) }, locations: [{ path: "/w/a.ts", line: 3 }] });
    expect(kept.title).toBe("Write a.ts");
    expect(kept.locations).toEqual([{ path: "/w/a.ts" }]);
    expect(((kept.rawInput as { content: string }).content).length).toBe(2001);
    expect(kept).not.toHaveProperty("toolCallId");
  });
});
