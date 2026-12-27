// A pretend model on this computer, for the real agents: it takes what Claude Code sends Anthropic and
// what Codex sends OpenAI, keeps each request, and answers from a script. It shows which tools an
// installed agent really offers its model, and spends no quota.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ProofStep as Step } from "../types.ts";

export interface PretendModel {
  url: string;
  requests: any[];
  /** Its next answers; with none left it says "Done." */
  next(...steps: Step[]): void;
  /** Forgets the answers that are left. */
  reset(): void;
  /** The next request is never answered. */
  hang(): void;
  close(): void;
}

export async function pretendModel(): Promise<PretendModel> {
  const requests: any[] = [];
  const steps: Array<Step | "hang"> = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (part) => { text += part; }).on("end", () => {
      // Codex tries a WebSocket first and takes this as "use HTTP".
      if (request.method === "GET") return response.writeHead(426).end();
      const body = JSON.parse(text || "{}");
      const path = new URL(request.url!, "http://localhost").pathname;
      const forClaude = path.endsWith("/messages");
      if (!forClaude && !path.endsWith("/responses")) return response.writeHead(404).end("{}");
      // Both agents also ask for a title: that is not the conversation.
      const title = forClaude ? !body.tools?.length : JSON.stringify(body.input).includes("very short title");
      if (!title) requests.push(body);
      const planned = title ? { text: "A title" } : steps.shift() ?? { text: "Done." };
      const step = planned === "hang" ? undefined : planned;
      if (step === undefined) return; // Never answers.
      if ("status" in step) return response.writeHead(step.status, { "content-type": "application/json" }).end(JSON.stringify(step.error));
      stream(response, forClaude ? anthropic(step, body.model) : openai(step));
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    next: (...more) => { steps.push(...more); },
    reset: () => { steps.length = 0; },
    hang: () => { steps.push("hang"); },
    close: () => { server.close(); server.closeAllConnections(); },
  };
}

function stream(response: ServerResponse, events: Array<{ type: string }>): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
}

let count = 0;
const words = (text: string) => text.split(/(?<= )/);

function anthropic(step: Exclude<Step, { status: number }>, model: string): Array<{ type: string }> {
  if ("script" in step || "search" in step) throw new Error("Claude Code has no such tool");
  const input = "input" in step ? JSON.stringify(step.input) : "";
  const block = "found" in step
    ? [
      { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: `srvtoolu_${++count}`, name: "web_search", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"it"}' } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "web_search_tool_result", tool_use_id: `srvtoolu_${count}`, content: step.found.map((each) => ({ type: "web_search_result", encrypted_content: "x", page_age: null, ...each })) } },
    ]
    : "text" in step
    ? [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ...words(step.text).map((text) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })),
    ]
    : [
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${++count}`, name: step.tool, input: {} } },
      ...(input.match(/.{1,12}/gs) ?? []).map((partial_json) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } })),
    ];
  return [
    { type: "message_start", message: { id: `msg_${++count}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    ...block,
    { type: "content_block_stop", index: "found" in step ? 1 : 0 },
    { type: "message_delta", delta: { stop_reason: "tool" in step ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ] as Array<{ type: string }>;
}

function openai(step: Exclude<Step, { status: number }>): Array<{ type: string }> {
  const id = `${++count}`;
  const response = { id: `resp_${id}` };
  const item = "search" in step
    ? { type: "tool_search_call", call_id: `call_${id}`, status: "completed", execution: "client", arguments: { query: step.search, limit: 50 } }
    : "found" in step
    ? { type: "web_search_call", id: `ws_${id}`, status: "completed", action: { type: "search", query: "it", sources: step.found.map(({ url }) => ({ type: "url", url })) } }
    : "text" in step
    ? { type: "message", id: `msg_${id}`, role: "assistant", content: [{ type: "output_text", text: step.text }] }
    : "script" in step
      ? { type: "custom_tool_call", id: `ctc_${id}`, call_id: `call_${id}`, ...(!step.tool && { namespace: "functions" }), name: step.tool ?? "exec", input: step.script }
      : { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: step.tool, ...(step.namespace && { namespace: step.namespace }), arguments: JSON.stringify(step.input) };
  return [
    { type: "response.created", response },
    { type: "response.output_item.added", output_index: 0, item: "text" in step ? { ...item, content: [] } : item },
    ...("text" in step ? words(step.text).map((delta) => ({ type: "response.output_text.delta", item_id: `msg_${id}`, output_index: 0, content_index: 0, delta })) : []),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...response, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
  ] as Array<{ type: string }>;
}
