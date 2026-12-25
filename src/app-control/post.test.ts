import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { attachedFiles, attachFiles, postText } from "./post.js";
import { mcpArguments } from "./mcp.js";

describe("a post's text", () => {
  it("turns line breaks an agent escaped for the shell into paragraphs, and leaves a text with its own alone", () => {
    expect(postText("Två trådar:\\n\\n**A** väntar.\\r\\nVill du?")).toBe("Två trådar:\n\n**A** väntar.\nVill du?");
    expect(postText("rad ett\nkod: \\n")).toBe("rad ett\nkod: \\n");
  });
});

describe("a post's files", () => {
  it("copies what it attaches into the record as it is now, and refuses folders and what is not there", () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "attach-"));
    const record = path.join(work, "record");
    fs.mkdirSync(record);
    fs.writeFileSync(path.join(work, "plan.md"), "# The plan\n\nStep one.\n");
    fs.mkdirSync(path.join(work, "other"));
    fs.writeFileSync(path.join(work, "other", "plan.md"), "# Another plan\n");
    const [first, second] = attachFiles(record, [path.join(work, "plan.md"), path.join(work, "other", "plan.md")]);
    expect(first.startsWith(path.join(record, "files"))).toBe(true);
    expect(path.basename(first)).toBe("plan.md");
    expect(path.basename(second)).toBe("plan-2.md");
    // The agent edits its plan later: the post keeps what the user was shown.
    fs.writeFileSync(path.join(work, "plan.md"), "# Changed\n");
    expect(fs.readFileSync(first, "utf8")).toBe("# The plan\n\nStep one.\n");
    expect(attachFiles(record, undefined)).toEqual([]);
    expect(() => attachFiles(record, [path.join(work, "other")])).toThrow();
    expect(() => attachFiles(record, [path.join(work, "missing.md")])).toThrow();
    fs.rmSync(work, { recursive: true, force: true });
  });

  it("copies the user's own file whatever its size, while an agent's stays a plan or report", () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "attach-"));
    const record = path.join(work, "record");
    fs.mkdirSync(record);
    fs.writeFileSync(path.join(work, "export.zip"), "");
    fs.truncateSync(path.join(work, "export.zip"), 300 * 1024 * 1024);
    const [copy] = attachFiles(record, [path.join(work, "export.zip")], { maxBytes: Infinity });
    expect(fs.statSync(copy).size).toBe(300 * 1024 * 1024);
    expect(() => attachFiles(record, [path.join(work, "export.zip")])).toThrow();
    fs.rmSync(work, { recursive: true, force: true });
  });

  it("keeps which file each copy was made from, the same each time and through a link", () => {
    const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "attach-")));
    const record = path.join(work, "record");
    fs.mkdirSync(record);
    fs.writeFileSync(path.join(work, "plan.md"), "# The plan\n");
    fs.symlinkSync(work, path.join(work, "link"));
    const first = attachedFiles(record, path.join(work, "plan.md"));
    const again = attachedFiles(record, [path.join(work, "link", "plan.md")]);
    expect(first.files).not.toEqual(again.files);
    expect(first.sources).toEqual([path.join(work, "plan.md")]);
    expect(again.sources).toEqual(first.sources);
    expect(attachedFiles(record, undefined)).toEqual({});
    fs.rmSync(work, { recursive: true, force: true });
  });

  it("takes the send tool's forward as one --forward each", () => {
    expect(mcpArguments("send", { text: "Gäller fältet.", to: "fix", forward: ["m-1", "last"] }).argv)
      .toEqual(["send", "Gäller fältet.", "--to", "fix", "--forward", "m-1", "--forward", "last"]);
  });

  it("takes the MCP tool's attach as one --attach each", () => {
    expect(mcpArguments("post", { text: "Planen", attach: ["/w/plan.md", "/w/risks.md"] }).argv)
      .toEqual(["post", "Planen", "--attach", "/w/plan.md", "--attach", "/w/risks.md"]);
  });

  it("takes the ask tool's attach for a question to the user, and refuses it for one to the coordinator", () => {
    expect(mcpArguments("ask", { question: "Vilket förslag?", to_user: true, attach: ["/w/forslag.md"] }).argv)
      .toEqual(["ask", "--user", "Vilket förslag?", "--attach", "/w/forslag.md"]);
    expect(mcpArguments("ask", { question: "Vilket förslag?", attach: ["/w/forslag.md"] }).error).toMatch(/to_user/);
  });
});
