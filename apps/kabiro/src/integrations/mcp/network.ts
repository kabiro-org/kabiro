import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { FetchLike } from "@modelcontextprotocol/client";
import { mcpEndpoint, publicMCPAddress } from "#domain/conversation/mcp-library";
import { readBoundedRequestBody } from "../../platform/server/http";

export { publicMCPAddress };

export const secureMCPFetch: FetchLike = async (input, init) => {
  const request = new Request(input instanceof URL ? input.href : input, init);
  const url = new URL(mcpEndpoint.parse(request.url));
  if (url.port && url.port !== "443") throw new Error("MCP endpoints must use HTTPS port 443");
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((address) => !publicMCPAddress(address.address)))
    throw new Error("MCP endpoints cannot access private, local or reserved networks");
  const pinned = addresses.find((address) => address.family === 4) ?? addresses[0];
  if (!pinned) throw new Error("MCP endpoint has no public address");
  let body: Buffer | undefined;
  if (request.body) {
    const bounded = await readBoundedRequestBody(request, { maxBytes: 262_144, timeoutMs: 30_000 });
    if (!bounded.ok) {
      if (bounded.reason === "too-large") throw new Error("MCP request is too large");
      if (bounded.reason === "timeout") throw new Error("MCP request body timed out");
    } else {
      body = Buffer.from(bounded.bytes);
    }
  }
  return new Promise<Response>((resolve, reject) => {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
    const outgoing = httpsRequest(
      url,
      {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        agent: false,
        family: pinned.family,
        signal,
        lookup: (_host, _options, callback) => callback(null, pinned.address, pinned.family),
      },
      (incoming) => {
        const status = incoming.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          incoming.destroy();
          reject(new Error("MCP redirects are not allowed"));
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers))
          if (value !== undefined)
            headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        let bytes = 0;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            incoming.on("data", (chunk: Buffer) => {
              bytes += chunk.length;
              if (bytes > 2_097_152) {
                incoming.destroy(new Error("MCP response is too large"));
                return;
              }
              controller.enqueue(new Uint8Array(chunk));
            });
            incoming.on("end", () => controller.close());
            incoming.on("error", (error) => controller.error(error));
          },
          cancel() {
            incoming.destroy();
          },
        });
        resolve(
          new Response([204, 205, 304].includes(status) ? null : stream, { status, headers }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });
};
