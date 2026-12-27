// A pretend agent that speaks ACP on stdio and does as it is told, so an app's tests spend no quota:
//   say <text>   answers it word by word        ask          asks for permission, says the answer
//   wait         works until cancelled/steered  sign-out     fails as an agent that is signed out
//   used-up      fails as one out of quota      crash        ends the process
//   recall       says what the session was told before
// FAKE_AGENT_SESSIONS (a folder) keeps sessions over a restart, as a real agent does.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";

const folder = process.env.FAKE_AGENT_SESSIONS || "/nonexistent";
const sessions = new Map<string, { told: string[]; model: string; stop?: (why: string) => void; steered?: string }>();
const waiting = new Map<number, (result: any) => void>();
let nextId = 1;

const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId: string, body: object) => send({ method: "session/update", params: { sessionId, update: body } });
const say = (sessionId: string, text: string) => {
  for (const word of text.split(/(?<= )/)) update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: word }, _meta: { fake: true } });
};
const options = (model: string) => [{ id: "model", category: "model", type: "select", currentValue: model, options: [{ value: "small" }, { value: "large" }] }];
class Failure extends Error {
  readonly code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

async function prompt(sessionId: string, text: string): Promise<object> {
  const session = sessions.get(sessionId);
  if (!session) throw new Failure(-32002, `Session ${sessionId} not found`);
  const [word, ...rest] = text.split(" ");
  const before = [...session.told];
  session.told.push(text);
  if (existsSync(folder)) writeFileSync(join(folder, sessionId), JSON.stringify(session.told));
  if (word === "sign-out") throw new Failure(-32000, "Authentication required");
  if (word === "used-up") throw new Failure(-32003, "You have hit your usage limit.");
  if (word === "crash") process.exit(3);
  if (word === "say") say(sessionId, rest.join(" "));
  if (word === "recall") say(sessionId, before.join(" | "));
  if (word === "ask") {
    const id = nextId++;
    send({ id, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "1", title: "Do it" }, options: [{ optionId: "yes", kind: "allow_once", name: "Yes" }] } });
    const { outcome } = await new Promise<any>((resolve) => waiting.set(id, resolve));
    say(sessionId, outcome.optionId ?? outcome.outcome);
  }
  if (word === "wait") {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "w", title: "Waiting", status: "in_progress", rawInput: {} });
    const why = await new Promise<string>((resolve) => { session.stop = resolve; });
    if (why === "cancelled") return { stopReason: "cancelled" };
    say(sessionId, session.steered ?? "");
  }
  return { stopReason: "end_turn" };
}

async function handle(method: string, params: any): Promise<unknown> {
  const session = sessions.get(params?.sessionId);
  switch (method) {
    case "initialize": return { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0.0" }, agentCapabilities: {}, _meta: { steering: { supported: true } } };
    case "session/new":
    case "session/resume": {
      const id = params.sessionId ?? randomUUID();
      const file = join(folder, id);
      if (params.sessionId && !existsSync(file)) throw new Failure(-32002, `Session ${id} not found`);
      const asked = params.configOptions?.find((entry: any) => entry.configId === "model")?.value;
      const model = ["small", "large"].includes(asked) ? asked : "small";
      sessions.set(id, { told: params.sessionId ? JSON.parse(readFileSync(file, "utf8")) : [], model });
      return { sessionId: id, configOptions: options(model) };
    }
    case "session/prompt": return prompt(params.sessionId, params.prompt.map((block: any) => block.text ?? "").join(""));
    case "_session/steering":
      if (!session?.stop) return { outcome: "promptRequired", reason: "noRunningTurn" };
      session.steered = params.prompt[0].text;
      session.stop("steered");
      return { outcome: "injected" };
    case "session/set_config_option": session!.model = params.value; return { configOptions: options(params.value) };
    case "session/close": sessions.delete(params.sessionId); return {};
    default: throw new Failure(-32601, `Method not found: ${method}`);
  }
}

if (process.argv[2] === "--version") {
  console.log("1.0.0 (fake)");
} else {
  if (process.env.FAKE_AGENT_SESSIONS) mkdirSync(folder, { recursive: true });
  createInterface({ input: process.stdin }).on("line", async (line) => {
    const message = JSON.parse(line);
    if (message.method === undefined) return waiting.get(message.id)?.(message.result);
    if (message.method === "session/cancel") return sessions.get(message.params.sessionId)?.stop?.("cancelled");
    try {
      send({ id: message.id, result: await handle(message.method, message.params) });
    } catch (error) {
      send({ id: message.id, error: { code: error instanceof Failure ? error.code : -32603, message: (error as Error).message } });
    }
  }).on("close", () => process.exit(0));
}
