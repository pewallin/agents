import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isOwnRecord } from "./coordinator-record.js";
import { AcpLaunchSettingsApplier } from "./acp-launch-settings.js";

const home = realpathSync(mkdtempSync(join(tmpdir(), "own-record-")));
const program = join(home, "programs", "shop");
const other = join(home, "programs", "other");
const skill = join(home, "skills", "agents-coordinator");
for (const folder of [program, other, skill]) mkdirSync(folder, { recursive: true });
writeFileSync(join(program, "MEMORY.md"), "");
writeFileSync(join(other, "MEMORY.md"), "");
symlinkSync(other, join(program, "elsewhere"));
const call = (kind: string, path: string, more: object = {}) => ({ kind, locations: [{ path }], ...more });

describe("a coordinator's own record", () => {
  it("is read and written without a question", () => {
    expect(isOwnRecord(call("read", join(program, "MEMORY.md")), program)).toBe(true);
    expect(isOwnRecord(call("edit", join(program, "MEMORY.md")), program)).toBe(true);
    // A file that is not there yet, and one named only in the input.
    expect(isOwnRecord(call("edit", join(program, "notes", "new.md")), program)).toBe(true);
    expect(isOwnRecord({ kind: "read", rawInput: { file_path: join(program, "messages", "1.md") } }, program)).toBe(true);
  });

  it("is only that folder, whatever way a path takes to it", () => {
    expect(isOwnRecord(call("read", join(other, "MEMORY.md")), program)).toBe(false);
    expect(isOwnRecord(call("read", `${program}/../other/MEMORY.md`), program)).toBe(false);
    expect(isOwnRecord(call("edit", join(program, "elsewhere", "MEMORY.md")), program)).toBe(false);
    expect(isOwnRecord(call("read", `${program}-2/MEMORY.md`), program)).toBe(false);
    expect(isOwnRecord(call("read", "MEMORY.md"), program)).toBe(false);
    // One path in the record does not carry another that is not.
    expect(isOwnRecord({ kind: "edit", locations: [{ path: join(program, "MEMORY.md") }], content: [{ type: "diff", path: "/etc/hosts" }] }, program)).toBe(false);
    expect(isOwnRecord({ kind: "read", locations: [{ path: join(program, "MEMORY.md") }], rawInput: { file_path: "/etc/hosts" } }, program)).toBe(false);
  });

  it("is read by a command that only prints it", () => {
    const run = (command: unknown) => isOwnRecord({ kind: "execute", rawInput: { command, description: "Read the message" } }, program, [skill]);
    const memory = join(program, "MEMORY.md");
    expect(run(`cat ${memory}`)).toBe(true);
    expect(run(`cat ${memory}; echo; echo ---; ls -la ${program}/`)).toBe(true);
    expect(run(`cat "${memory}" 2>/dev/null && head -n 20 '${join(skill, "coordinator.md")}' | wc -l`)).toBe(true);
    expect(run(`cat ${memory}\ntail -5 ${memory}`)).toBe(true);
    expect(run(`cd ${program} && cat MEMORY.md; echo ----; ls -la . messages`)).toBe(true);
    // Anywhere else, or anything else.
    for (const command of [
      `cd ${other} && cat MEMORY.md`, `cd ${program}/none; cat MEMORY.md`, `cd ${program} && cat ../other/MEMORY.md`, `cd ${program} | cat MEMORY.md`,
      `cd ${program} && cat elsewhere/MEMORY.md`, `cd ${program} && cd / && cat etc/hosts`, `cd && cat MEMORY.md`, `cd ${program} ${other} && cat MEMORY.md`,
      `cat ${memory}; cd / && cat ${memory}`, `cd ${program} || cat MEMORY.md`, `cd ${program} && sh MEMORY.md`, `cd ${program} && cat -- MEMORY.md`,
    ]) expect(run(command), command).toBe(false);
    for (const command of [
      `cat ${join(other, "MEMORY.md")}`, `cat ${memory} ${join(other, "MEMORY.md")}`, `cat ${program}/../other/MEMORY.md`,
      `cat ${join(program, "elsewhere", "MEMORY.md")}`, `cat MEMORY.md`, "ls", "echo hi", "",
      `cat ${memory} > /tmp/x`, `cat ${memory} 2>/dev/null > /tmp/x`, `cat ${memory} >/dev/nullx`, `cat $(echo ${memory})`, "cat `x`", `cat ${program}/*`, `cat ${memory} & rm x`,
      `cat ${memory}; rm -rf ${program}`, `cat ${memory} | sh`, `cat "${memory}"x`, `cat ${memory}'/../..'`, `cat "${memory}`, `cat ${memory} \\\n/etc/hosts`,
      `tail -f ${memory}`, `cat - ${memory}`, `FOO=1 cat ${memory}`, `cat ${memory}\nrm x`, `cat ${memory} <(x)`, `head --bytes=1 ${memory}`,
    ]) expect(run(command), command).toBe(false);
    expect(run(["cat", memory])).toBe(false);
    // program.json may be read, also so.
    expect(run(`cat ${join(program, "program.json")}`)).toBe(true);
  });

  it("never lets another command, or a call that names no file, through", () => {
    expect(isOwnRecord(call("execute", join(program, "MEMORY.md")), program)).toBe(false);
    expect(isOwnRecord(call("read", join(program, "MEMORY.md"), { rawInput: { command: "cat x" } }), program)).toBe(false);
    expect(isOwnRecord(call("edit", join(program, "MEMORY.md"), { rawInput: { command: `rm ${join(program, "MEMORY.md")}` } }), program)).toBe(false);
    expect(isOwnRecord(call("delete", join(program, "MEMORY.md")), program)).toBe(false);
    expect(isOwnRecord({ kind: "read" }, program)).toBe(false);
    expect(isOwnRecord({ kind: "read", locations: [] }, program)).toBe(false);
    expect(isOwnRecord(call("read", join(program, "MEMORY.md")), undefined)).toBe(false);
    expect(isOwnRecord(null, program)).toBe(false);
  });

  it("leaves program.json to the person, and the app's own pages to be read only", () => {
    expect(isOwnRecord(call("edit", join(program, "program.json")), program)).toBe(false);
    expect(isOwnRecord(call("read", join(program, "program.json")), program)).toBe(true);
    expect(isOwnRecord(call("read", join(skill, "coordinator.md")), program, [skill])).toBe(true);
    expect(isOwnRecord(call("edit", join(skill, "coordinator.md")), program, [skill])).toBe(false);
  });

  it("is answered by the host, once, and nothing else is", () => {
    const sent: string[] = [];
    const applier = new AcpLaunchSettingsApplier(
      { allows: (toolCall) => isOwnRecord(toolCall, program) }, (line) => sent.push(line),
    );
    const ask = (toolCall: object, options = [{ optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }]) =>
      applier.agentLine(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/request_permission", params: { sessionId: "s", toolCall, options } }));
    expect(ask(call("read", join(program, "MEMORY.md")))).toBe(true);
    expect(JSON.parse(sent[0])).toEqual({ jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "selected", optionId: "once" } } });
    expect(ask(call("read", join(other, "MEMORY.md")))).toBe(false);
    // Never an answer that would hold for later calls.
    expect(ask(call("read", join(program, "MEMORY.md")), [{ optionId: "always", kind: "allow_always" }])).toBe(false);
    expect(sent).toHaveLength(1);
  });
});
