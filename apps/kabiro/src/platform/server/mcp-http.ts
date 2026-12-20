import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import { json } from "./http";

export function createScopedMcpHandler<T>(
  buildServer: (scope: T | undefined) => McpServer,
  options: { maxRequestBodySize: number; unwrapSseToJson?: boolean },
) {
  const store = new AsyncLocalStorage<T>();
  const handler = createMcpHandler(() => buildServer(store.getStore()), {
    responseMode: "json",
    maxRequestBodySize: options.maxRequestBodySize,
  });

  return async (request: Request, scope: T): Promise<Response> => {
    let mcpRequest = request;
    let wantsSSE = false;
    if (options.unwrapSseToJson) {
      const headers = new Headers(request.headers);
      wantsSSE = headers.get("accept")?.includes("text/event-stream") ?? false;
      if (!wantsSSE) headers.set("accept", "application/json, text/event-stream");
      mcpRequest = new Request(request.url, {
        method: request.method,
        headers,
        body: request.body,
        signal: request.signal,
      });
    }
    const response = await store.run(scope, () => handler.fetch(mcpRequest));
    if (
      options.unwrapSseToJson &&
      !wantsSSE &&
      response.headers.get("content-type")?.startsWith("text/event-stream")
    ) {
      const text = await response.text();
      const dataLine = text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5)
        .trim();
      return dataLine
        ? json(JSON.parse(dataLine), response.status)
        : new Response(text, { status: response.status, headers: response.headers });
    }
    return new Response(response.body ? await response.arrayBuffer() : null, {
      status: response.status,
      headers: response.headers,
    });
  };
}
