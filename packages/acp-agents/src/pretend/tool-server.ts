import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type Answer = (q: string) => object[] | Promise<object[]>;

/** A small MCP server with one tool, `lookup`. It keeps the methods it was called with. */
export async function toolServer(name: string, key: string, answer: Answer = (q) => [{ type: "text", text: `${name} found ${q}` }], meta?: object): Promise<{ url: string; calls: string[]; close(): void }> {
  const calls: string[] = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (part) => { text += part; }).on("end", async () => {
      if (request.headers.authorization !== `Bearer ${key}`) return response.writeHead(401).end();
      if (request.method !== "POST") return response.writeHead(405).end();
      const { id, method, params } = JSON.parse(text);
      calls.push(method);
      if (id === undefined) return response.writeHead(202).end();
      const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" } }
        : method === "tools/list" ? { tools: [{ name: "lookup", description: `Looks something up in ${name}`, ...(meta && { _meta: meta }), inputSchema: { type: "object", properties: { q: { type: "string" } } } }] }
          : method === "tools/call" ? { content: await answer(params.arguments.q) } : undefined;
      response.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }) }));
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, calls, close: () => { server.close(); server.closeAllConnections(); } };
}
