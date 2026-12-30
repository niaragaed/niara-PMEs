import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

type Reply = { status?: number; headers?: Record<string, string>; body: unknown };
export type ReceivedRequest = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };

/** A JSON server on 127.0.0.1 that lives as long as the test. */
export async function localServer(t: TestContext, answer: (request: ReceivedRequest) => Reply) {
  const requests: ReceivedRequest[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
    requests.push(request);
    const reply = answer(request);
    res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

/** Answers JSON-RPC calls, single or batched, from a table of methods. */
export function jsonRpc(methods: Record<string, unknown>) {
  const one = ({ id, method }: { id: unknown; method: string }) => {
    const answer = methods[method];
    if (answer instanceof Error) return { jsonrpc: "2.0", id, error: { code: -32005, message: answer.message } };
    if (answer === undefined) return { jsonrpc: "2.0", id, error: { code: -32601, message: `no mock for ${method}` } };
    return { jsonrpc: "2.0", id, result: answer };
  };
  return ({ body }: ReceivedRequest): Reply => {
    const call = JSON.parse(body);
    return { body: Array.isArray(call) ? call.map(one) : one(call) };
  };
}
