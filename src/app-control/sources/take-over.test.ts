import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { addMemory, checkMemory, readMemory } from "../memory.js";
import { readJSON } from "../program.js";
import { noteHead } from "./claude-notes.js";
import { itemStates, type Source } from "./sources.js";
import { indexHere, takeOver } from "./take-over.js";

let program: string;
beforeEach(() => {
  program = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "take-over-")));
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop" }));
});
afterEach(() => fs.rmSync(program, { recursive: true, force: true }));

const index = () => fs.readFileSync(path.join(program, "MEMORY.md"), "utf8");
function source(files: Record<string, string>, problems: string[] = []): Source {
  return {
    kind: "claude-project", ref: "x", title: "Shop at Claude", mode: "follow", read: (id) => files[id],
    items: Object.entries(files).map(([id, text]) => {
      const head = noteHead(text);
      return { id, kind: id === "MEMORY.md" ? "index" : "note", title: head.title ?? id.slice(0, -3), summary: head.summary, type: head.type, updatedAt: id === "deploys.md" ? "2026-11-06T15:36:34Z" : "", bytes: text.length, sha256: crypto.createHash("sha256").update(text).digest("hex"), ...(problems.includes(id) ? { problem: "differs" as const } : {}) };
    }),
  };
}
const note = (name: string, type: string, text: string) => `---\nname: ${name}\ndescription: When ${name} matters\nmetadata:\n  type: ${type}\n---\n${text}\n`;

it("takes the files as they are, with an index that leads to them", () => {
  const long = "Long. ".repeat(1500).trim();
  const from = source({
    "MEMORY.md": "# Shop\n\n- [Deploys](deploys.md): Tuesdays\n- [[old/prices]]\n- [Peter](about-peter.md): likes tea\n- key in /keys.md\n- Now: sale until Friday\n",
    "deploys.md": note("Deploys", "feedback", "Only Tuesdays. See [[old/prices]]."), "old/prices.md": note("Prices", "project", long),
    "about-peter.md": note("Peter", "user", "Likes tea."), "keys.md": note("Keys", "reference", "API_KEY=abcdef123456"), "extra.md": "No head.", "bad.md": "reworded",
  }, ["bad.md"]);
  expect(takeOver(program, from, {})).toEqual({ taken: 4, private: ["about-peter.md", "keys.md"], leftOut: [], unreadable: ["bad.md"], indexToWrite: false });
  const { files } = readMemory(program);
  expect(files.map((file) => [file.slug, file.head.type, file.head.approved, file.body])).toEqual([["deploys", "rule", "none", "Only Tuesdays. See [[old/prices]]."], ["extra", "reference", "none", "No head."], ["old-prices", "reference", "none", long]]);
  expect(files.map((file) => file.head.updated)).toEqual(["2026-11-06", files[1].head.created, files[2].head.created]);
  expect(files[0].head.sources).toEqual([{ kind: "claude-project", id: expect.stringMatching(/^deploys\.md@[0-9a-f]{12}$/) }]);
  expect(index()).toContain("- [Deploys](memory/deploys.md): Tuesdays");
  expect(index()).toContain("- [old/prices](memory/old-prices.md)");
  expect(index()).toContain("Now: sale until Friday");
  expect(index()).toContain("(memory/extra.md)");
  expect(index()).not.toMatch(/tea|keys/);
  expect(checkMemory(program)).toEqual([]);
  const states = itemStates(from, readJSON(path.join(program, "sources.json"), { sources: {} }));
  expect(Object.fromEntries(states.map((item) => [item.id, item.outcome]))).toEqual({ "MEMORY.md": "kept", "deploys.md": "kept", "old/prices.md": "kept", "about-peter.md": "private", "keys.md": "private", "extra.md": "kept", "bad.md": undefined });
});

it("takes a private-looking file only when the user ticked it, and leaves what they unticked", () => {
  const from = source({ "a.md": "a", "keys.md": "password: hunter22", "b.md": "b" });
  expect(takeOver(program, from, { with: ["keys.md"], leave: ["b.md"] })).toMatchObject({ taken: 2, private: [], leftOut: ["b.md"] });
  expect(readMemory(program).files.map((file) => file.slug)).toEqual(["a", "keys"]);
});

it("keeps an index that is too long beside a short one that says it is to be written", () => {
  const from = source({ "MEMORY.md": `- [A](a.md)\n${"- Something that was so.\n".repeat(600)}`, "a.md": "a" });
  expect(takeOver(program, from, {})).toMatchObject({ taken: 2, indexToWrite: true });
  expect(Buffer.byteLength(index())).toBeLessThan(1000);
  expect(index()).toContain("memory/original-index.md");
  expect(readMemory(program).files.find((file) => file.slug === "original-index")!.body).toContain("- [A](memory/a.md)");
  expect(checkMemory(program).map((problem) => [problem.problem, problem.name])).toEqual([["notInIndex", "a"]]);
});

it("writes nothing into a project that remembers something, or for a file there is not", () => {
  const from = source({ "a.md": "a" });
  expect(() => takeOver(program, from, { leave: ["b.md"] })).toThrow(/no 'b.md'/);
  expect(() => takeOver(program, from, { leave: ["a.md"] })).toThrow(/No file is left/);
  addMemory(program, { title: "Own", type: "rule", summary: "s", text: "t" });
  const before = index();
  expect(() => takeOver(program, from, {})).toThrow(/has a memory already/);
  expect(index()).toBe(before);
  expect(readMemory(program).files.map((file) => file.slug)).toEqual(["own"]);
});

it("leaves links to other places as they are", () => {
  expect(indexHere("[x](https://example.com/a.md) [y](a.md) [z](%E0%A4%A.md)", new Map([["a.md", "a"]]), [])).toBe("[x](https://example.com/a.md) [y](memory/a.md) [z](%E0%A4%A.md)");
});
