import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addMemory, checkMemory, dropMemory, lastUserWords, MemoryError, memoryText, parseMemory, readMemory, replaceMemory, withIndexLine, type MemoryWords } from "./memory.js";
import { appendEntry, recordDir } from "./record.js";

const made: string[] = [];
function project(memory?: string) {
  const program = fs.mkdtempSync(path.join(os.tmpdir(), "memory-"));
  made.push(program);
  fs.writeFileSync(path.join(program, "program.json"), JSON.stringify({ name: "Shop", folder: "/code/shop" }));
  if (memory !== undefined) fs.writeFileSync(path.join(program, "MEMORY.md"), memory);
  return program;
}
afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const index = (program: string) => fs.readFileSync(path.join(program, "MEMORY.md"), "utf8");
const words = (more: Partial<MemoryWords> = {}): MemoryWords => ({ title: "Deploy days", type: "rule", summary: "Before any deploy", text: "Deploys happen on Tuesdays only.", ...more });
const code = (work: () => unknown) => { try { work(); } catch (error) { return error instanceof MemoryError ? error.code : String(error); } return "nothing thrown"; };

describe("a project's memory", () => {
  it("adds one file a subject and its line in the index", () => {
    const program = project();
    const file = addMemory(program, words({ why: "The shop is quiet: \"calm\"", how: "Ask before a Friday", sources: [{ kind: "thread", id: "deploys" }] }));
    expect(file.slug).toBe("deploy-days");
    expect(index(program)).toBe("# Shop\n\n- [Deploy days](memory/deploy-days.md): Before any deploy\n");
    const { files } = readMemory(program);
    expect(files).toHaveLength(1);
    expect(files[0]).toEqual(file);
    expect(files[0].body).toBe("Deploys happen on Tuesdays only.\n\n**Why:** The shop is quiet: \"calm\"\n\n**How to apply:** Ask before a Friday");
    expect(checkMemory(program)).toEqual([]);
  });

  it("keeps a head readable whatever its words are", () => {
    for (const title of ["yes", "a: b # c", "- x", "Å \"q\" \\ {}", "12"]) {
      const head = { id: "k-1", title, type: "rule", summary: title, status: "active" as const, version: 3, created: "2026-12-25", updated: "2026-12-25", approved: "none" as const, sources: [{ kind: "file", id: "a b/{c}.md" }], why: title };
      expect(parseMemory(memoryText(head, "x\n---\ny"))).toEqual({ head, body: "x\n---\ny" });
    }
    expect(parseMemory("no head")).toBeUndefined();
    expect(parseMemory("---\ntitle: \"broken\n---\nx")).toBeUndefined();
  });

  it("leaves a memory from before as it was, under the lines of its files", () => {
    const before = "# Shop\n\n## Decisions\n\nWe sell shoes.\n";
    const program = project(before);
    addMemory(program, words());
    addMemory(program, words({ title: "Shoe sizes" }));
    expect(index(program)).toBe("# Shop\n\n- [Deploy days](memory/deploy-days.md): Before any deploy\n- [Shoe sizes](memory/shoe-sizes.md): Before any deploy\n\n## Decisions\n\nWe sell shoes.\n");
    expect(withIndexLine("Just text.", "a", "- [A](memory/a.md): a", "Shop")).toBe("- [A](memory/a.md): a\n\nJust text.");
  });

  it("changes one in place, and asks for a new yes for new words", () => {
    const program = project();
    appendEntry(recordDir(program), { kind: "message", from: "user", text: "only Tuesdays" });
    const said = lastUserWords(program, undefined)!;
    addMemory(program, words({ approved: "user", sources: [{ kind: "message", id: said }] }));
    expect(readMemory(program).files[0].head.approved).toBe("user");
    const changed = replaceMemory(program, "memory/deploy-days.md", { text: "Tuesdays and Wednesdays.", summary: "Before a deploy" });
    expect(changed.head).toMatchObject({ version: 2, approved: "none", summary: "Before a deploy", sources: [{ kind: "message", id: said }] });
    expect(index(program)).toContain("deploy-days.md): Before a deploy\n");
    expect(replaceMemory(program, "deploy-days", { summary: "x" }).body).toBe("Tuesdays and Wednesdays.");
    expect(code(() => replaceMemory(program, "deploy-days", { why: "y" }))).toBe("usage");
    expect(code(() => replaceMemory(program, "nothing", { text: "y" }))).toBe("noMemory");
  });

  it("says the user approved it only with words of theirs", () => {
    const program = project();
    const thread = recordDir(program, "deploys");
    fs.mkdirSync(thread, { recursive: true });
    const agent = appendEntry(thread, { kind: "message", from: "coordinator", text: "use Tuesdays" });
    appendEntry(thread, { kind: "card", card: "q-1", ask: "question", text: "Tuesdays?" });
    appendEntry(thread, { kind: "card", card: "p-1", ask: "permission", text: "Run?" });
    appendEntry(thread, { kind: "answer", card: "p-1", choice: "Yes" });
    const approve = (id: string, title = "T") => () => addMemory(program, words({ title, approved: "user", sources: [{ kind: "message", id }] }));
    for (const id of [agent.id, "q-1", "p-1", "m-none"]) expect(code(approve(id))).toBe("noUserWords");
    expect(code(() => addMemory(program, words({ approved: "user" })))).toBe("noUserWords");
    expect(fs.existsSync(path.join(program, "MEMORY.md"))).toBe(false);
    appendEntry(thread, { kind: "answer", card: "q-1", text: "yes" });
    expect(approve("q-1")().head.approved).toBe("user");
    expect(lastUserWords(program, "deploys")).toMatch(/^a-/);
    expect(lastUserWords(program, undefined)).toBeUndefined();
  });

  it("replaces and drops: out of the index, the file stays and says why", () => {
    const program = project();
    const old = addMemory(program, words());
    expect(code(() => addMemory(program, words()))).toBe("memoryExists");
    const next = addMemory(program, { ...words(), replaces: "deploy-days" });
    expect(next).toMatchObject({ slug: "deploy-days-2", head: { replaces: old.head.id } });
    expect(readMemory(program).files.find((file) => file.slug === "deploy-days")!.head).toMatchObject({ status: "replaced", by: next.head.id, version: 2 });
    dropMemory(program, next.head.id, "we deploy any day");
    expect(readMemory(program).files.find((file) => file.slug === "deploy-days-2")!.head).toMatchObject({ status: "dropped", why: "we deploy any day" });
    expect(index(program)).not.toContain("memory/");
    expect(code(() => replaceMemory(program, "deploy-days", { text: "x" }))).toBe("memoryClosed");
    expect(checkMemory(program)).toEqual([]);
  });

  it("refuses one that is too long or incomplete, and writes nothing", () => {
    const program = project();
    expect(code(() => addMemory(program, words({ text: "x".repeat(5000) })))).toBe("tooLong");
    expect(code(() => addMemory(program, words({ type: "note" })))).toBe("usage");
    expect(code(() => addMemory(program, words({ summary: " " })))).toBe("usage");
    expect(fs.existsSync(path.join(program, "memory"))).toBe(false);
  });

  it("finds what the index and the files do not agree on", () => {
    const program = project(`- [Gone](memory/gone.md): x\n${"y".repeat(9000)}`);
    const file = addMemory(program, words());
    fs.copyFileSync(path.join(program, "memory/deploy-days.md"), path.join(program, "memory/copy.md"));
    fs.writeFileSync(path.join(program, "memory/bad.md"), "no head");
    fs.writeFileSync(path.join(program, "memory/long.md"), memoryText({ ...file.head, id: "k-long" }, "z".repeat(5000)));
    expect(checkMemory(program).map(({ problem, name }) => `${problem} ${name}`).sort()).toEqual([
      "deadLink gone", "fileOverCap long", "indexOverCap MEMORY.md", "notInIndex copy", "notInIndex long", "sameID deploy-days", "unreadable bad",
    ]);
  });

  it("loses nothing when several agents write at once", async () => {
    const program = project();
    const cli = path.resolve("dist/cli.js");
    const env = { ...process.env, AGENTS_NO_AUTO_SETUP: "1" };
    const run = (n: number) => new Promise<string>((resolve) => execFile(process.execPath, [cli, "memory", "add", `Subject ${n}`, "--type", "trap", "--summary", `When ${n}`, "--text", "It bites.", "--program", program, "--json"], { env }, (_error, stdout) => resolve(stdout)));
    const said = await Promise.all(Array.from({ length: 8 }, (_, n) => run(n)));
    for (const line of said) expect(JSON.parse(line)).toMatchObject({ ok: true });
    expect(readMemory(program).files).toHaveLength(8);
    expect(checkMemory(program)).toEqual([]);
  }, 60_000);
});
