import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { verifyOverSocket } from "../app-control/user-act.js";
import { runAction, type CommandRunner } from "./actions.js";
import { ClientVouch, lines, vouchSocket } from "./vouch.js";

describe("a client that vouches for its user over the host's stdio", () => {
  it("is asked about each act and answers by the question's id", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const client = new ClientVouch((line) => asked.push(line));
    const first = client.verify("act-1");
    const second = client.verify("act-2");
    expect(asked).toEqual([{ type: "vouch", id: "1", act: "act-1" }, { type: "vouch", id: "2", act: "act-2" }]);
    client.take('{"vouch":"2","verified":true}');
    client.take('{"vouch":"1","verified":"yes"}');
    client.take("not a line");
    expect(await first).toBe(false);
    expect(await second).toBe(true);
  });

  it("has not vouched when no answer comes in time", async () => {
    expect(await new ClientVouch(() => {}, 10).verify("act-1")).toBe(false);
  });

  it("reads whole lines, whatever pieces they come in", () => {
    const taken: string[] = [];
    const take = lines((line) => taken.push(line));
    take('{"vouch":"1",');
    take(Buffer.from('"verified":true}\n{"vou'));
    take('ch":"2"}\n');
    expect(taken).toEqual(['{"vouch":"1","verified":true}', '{"vouch":"2"}']);
  });

  it("answers the action's command over a socket of its own, which is gone after", async () => {
    let socket = "";
    const run: CommandRunner = async (_args, options) => {
      socket = options.env.AGENTS_USER_ACT_SOCKET ?? "";
      expect(options.env.AGENTS_USER_ACT).toBeUndefined();
      expect(fs.statSync(path.dirname(socket)).mode & 0o777).toBe(0o700);
      const answer = await verifyOverSocket(socket, options.input?.trim() ?? "") as { verified?: boolean };
      const other = await verifyOverSocket(socket, "made-up") as { verified?: boolean };
      return { status: 0, stdout: JSON.stringify({ ok: true, result: { given: answer.verified, madeUp: other.verified } }) };
    };
    const vouch = async (act: string) => act === "act-1";
    expect(await runAction("/p", { action: "send", record: "a", text: "hi", act: "act-1" }, run, vouch)).toEqual({ given: true, madeUp: false });
    expect(fs.existsSync(path.dirname(socket))).toBe(false);
  });

  it("asks nobody for an action that carries no act", async () => {
    const run: CommandRunner = async (_args, options) => {
      expect(options.env.AGENTS_USER_ACT_SOCKET).toBe(process.env.AGENTS_USER_ACT_SOCKET);
      return { status: 1, stdout: '{"ok":false,"error":{"code":"userActRefused","message":"no"}}' };
    };
    await expect(runAction("/p", { action: "send", record: "a", text: "hi" }, run, async () => true)).rejects.toThrow("no");
  });

  it("says no to a question that is none", async () => {
    const socket = await vouchSocket(async () => true);
    expect(await verifyOverSocket(socket.path, "")).toEqual({ verified: false });
    socket.close();
  });
});
