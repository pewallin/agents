import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addMemory, checkMemory, readMemory, replaceMemory } from "../memory.js";
import { noteHead } from "./claude-notes.js";
import { ledgerOf, markItems, type Source } from "./sources.js";
import { takeOver } from "./take-over.js";
import { tellOfConflicts, updateMemory } from "./update.js";

let program: string;
beforeEach(() => {
  program = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "update-")));
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", agent: "claude" }));
});
afterEach(() => fs.rmSync(program, { recursive: true, force: true }));

function source(files: Record<string, string>, problems: string[] = []): Source {
  return {
    kind: "claude-project", ref: "x", title: "Shop at Claude", mode: "follow", read: (id) => files[id],
    items: Object.entries(files).map(([id, text]) => {
      const head = noteHead(text);
      return { id, kind: id === "MEMORY.md" ? "index" : "note", title: head.title ?? id.slice(0, -3), summary: head.summary, type: head.type, updatedAt: "2026-12-26T02:00:00Z", bytes: text.length, sha256: crypto.createHash("sha256").update(text).digest("hex"), ...(problems.includes(id) ? { problem: "differs" as const } : {}) };
    }),
  };
}
const index = () => fs.readFileSync(path.join(program, "MEMORY.md"), "utf8");
const bodies = () => Object.fromEntries(readMemory(program).files.map((file) => [file.slug, file.body]));
const file = (name: string) => readMemory(program).files.find((each) => each.slug === name)!;
const nothing = { updated: [], added: [], conflicts: [], private: [], unreadable: [] };
const long = `- [A](a.md)\n${"- Something that was so.\n".repeat(600)}`;

it("takes what changed only there, and nothing the next time", () => {
  const first = { "MEMORY.md": "- [A](a.md): first\n", "a.md": "a", "b.md": "b" };
  takeOver(program, source(first), {});
  expect(updateMemory(program, source(first), {})).toEqual(nothing);
  const id = file("a").head.id;
  const now = source({ "MEMORY.md": "- [A](a.md): second\n- [C](c.md): new\n", "a.md": "a2", "b.md": "b", "c.md": "c" });
  expect(updateMemory(program, now, {})).toEqual({ ...nothing, updated: ["a.md", "MEMORY.md"], added: ["c.md"] });
  expect(bodies()).toEqual({ a: "a2", b: "b", c: "c" });
  expect(file("a").head).toMatchObject({ id, version: 2 });
  expect(index()).toContain("[A](memory/a.md): second");
  expect(index()).toContain("[C](memory/c.md): new");
  expect(checkMemory(program)).toEqual([]);
  expect(updateMemory(program, now, {})).toEqual(nothing);
});

it("keeps ours where both sides changed, until the coordinator has weighed it", () => {
  takeOver(program, source({ "MEMORY.md": "- [A](a.md)\n", "a.md": "a", "b.md": "b" }), {});
  replaceMemory(program, "a", { text: "ours" });
  fs.rmSync(path.join(program, "memory/b.md"));
  addMemory(program, { title: "Own", type: "rule", summary: "s", text: "t" });
  const before = index();
  const now = source({ "MEMORY.md": "- [A](a.md) more\n", "a.md": "theirs", "b.md": "b2" });
  expect(updateMemory(program, now, {})).toEqual({ ...nothing, conflicts: ["a.md", "b.md", "MEMORY.md"] });
  expect(bodies()).toEqual({ a: "ours", own: "t" });
  expect(index()).toBe(before);
  expect(updateMemory(program, now, {}).conflicts).toHaveLength(3);
  markItems(program, now, ["a.md", "b.md", "MEMORY.md"], "kept", []);
  expect(updateMemory(program, now, {})).toEqual(nothing);
  // What was weighed is the project's own words: the next change there is weighed again.
  expect(updateMemory(program, source({ "MEMORY.md": "- [A](a.md) more\n", "a.md": "theirs 2", "b.md": "b2" }), {}).conflicts).toEqual(["a.md"]);
});

it("takes a private-looking file only by the user's yes, and remembers a no", () => {
  takeOver(program, source({ "a.md": "a", "keys.md": "password: hunter22" }), {});
  const now = source({ "a.md": "API_KEY=abcdef123456", "keys.md": "password: hunter23", "new.md": "password: hunter24" });
  const asked = updateMemory(program, now, {});
  // One the user left out before is not asked about again.
  expect(asked).toEqual({ ...nothing, private: [{ id: "a.md", title: "a", reason: "secret" }, { id: "new.md", title: "new", reason: "secret" }] });
  expect(updateMemory(program, now, {}).private).toHaveLength(2);
  expect(updateMemory(program, now, { with: ["a.md"], leave: ["new.md"] })).toEqual({ ...nothing, updated: ["a.md"] });
  expect(bodies()).toEqual({ a: "API_KEY=abcdef123456" });
  expect(updateMemory(program, now, {})).toEqual(nothing);
  // No secret in it any more.
  expect(updateMemory(program, source({ "a.md": "API_KEY=abcdef123456", "keys.md": "in the keychain", "new.md": "password: hunter24" }), {})).toEqual({ ...nothing, added: ["keys.md"] });
  expect(() => updateMemory(program, now, { with: ["z.md"] })).toThrow(/no 'z.md'/);
});

it("leaves out for good what the user left out, and keeps what is gone there", () => {
  takeOver(program, source({ "a.md": "a", "b.md": "b", "c.md": "c" }), { leave: ["b.md"] });
  expect(updateMemory(program, source({ "a.md": "a", "b.md": "b2" }), {})).toEqual(nothing);
  expect(bodies()).toEqual({ a: "a", c: "c" });
});

it("does not take a copy that is not what its list says", () => {
  takeOver(program, source({ "a.md": "a" }), {});
  expect(updateMemory(program, source({ "a.md": "reworded", "b.md": "b" }, ["a.md"]), {})).toEqual({ ...nothing, added: ["b.md"], unreadable: ["a.md"] });
  expect(bodies()).toEqual({ a: "a", b: "b" });
});

it("renews the long index beside the project's own short one", () => {
  takeOver(program, source({ "MEMORY.md": long, "a.md": "a" }), {});
  fs.writeFileSync(path.join(program, "MEMORY.md"), "# Shop\n\n- [A](memory/a.md): mine\n");
  expect(updateMemory(program, source({ "MEMORY.md": `${long}- [N](n.md) now\n`, "a.md": "a", "n.md": "n" }), {})).toEqual({ ...nothing, updated: ["MEMORY.md"], added: ["n.md"] });
  expect(bodies()["original-index"]).toContain("- [N](memory/n.md) now");
  expect(index()).toBe("# Shop\n\n- [A](memory/a.md): mine\n- [n](memory/n.md): n\n");
});

it("tells the coordinator once of each version to weigh, and an agent that ran it at once", async () => {
  takeOver(program, source({ "a.md": "a" }), {});
  replaceMemory(program, "a", { text: "ours" });
  const now = source({ "a.md": "theirs" });
  const updated = updateMemory(program, now, {});
  const deliver = vi.fn(async (..._: unknown[]) => ({ message: "m-1", delivered: true })) as never;
  expect((await tellOfConflicts(program, now, updated, false, deliver)).next).toContain("memory/a.md; at Claude:");
  expect(deliver).not.toHaveBeenCalled();
  expect(await tellOfConflicts(program, now, updated, true, deliver)).toEqual({ told: true });
  expect(await tellOfConflicts(program, now, updateMemory(program, now, {}), true, deliver)).toEqual({});
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(ledgerOf(program).sources["claude-project"].items["a.md"]).toMatchObject({ outcome: "kept", told: now.items[0].sha256 });
  const text = (deliver as ReturnType<typeof vi.fn>).mock.calls[0][2] as string;
  expect(text).toContain("mark claude-project/<note> --outcome kept");
  expect(text).not.toContain("theirs");
});
