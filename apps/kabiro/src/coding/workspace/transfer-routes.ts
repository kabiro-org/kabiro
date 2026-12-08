import { z } from "zod";
import type { createIdentityConfiguration } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import { json, readBoundedRequestBody } from "../../platform/server/http";
import type { createWorkspaceContainerFiles } from "./container-files";

const TRANSFER_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

async function readBoundedTransferChunk(request: Request) {
  const result = await readBoundedRequestBody(request, { maxBytes: 256 << 10 });
  if (!result.ok) {
    if (result.reason === "too-large")
      throw new CommandError("invalid", "Upload chunk exceeds 256 KiB");
    throw new CommandError("invalid", "Upload chunk body is required");
  }
  return Buffer.from(result.bytes);
}

async function handleTransferDownload(
  files: ReturnType<typeof createWorkspaceContainerFiles>,
  userID: string,
  id: string,
  offset: number,
  url: URL,
) {
  const limit = z.coerce
    .number()
    .int()
    .positive()
    .max(256 << 10)
    .parse(url.searchParams.get("limit") ?? 256 << 10);
  const result = await files.download(userID, id, offset, limit);
  return new Response(result.content, {
    headers: {
      ...TRANSFER_HEADERS,
      "content-type": "application/octet-stream",
      "content-length": String(result.content.length),
      "content-disposition": "attachment",
      "x-kabiro-offset": String(result.offset),
      "x-kabiro-next-offset": String(result.nextOffset),
      "x-kabiro-complete": String(result.complete),
      "x-kabiro-file-bytes": String(result.bytes),
      "x-kabiro-sha256": result.sha256 ?? "",
    },
  });
}

function mapTransferErrorResponse(cause: unknown) {
  if (cause instanceof z.ZodError)
    return json({ error: "File transfer arguments are invalid" }, 400, TRANSFER_HEADERS);
  return json(
    {
      error:
        cause instanceof CommandError
          ? cause.message
          : "File transfer outcome is unconfirmed. Observe the existing transfer ID before continuing.",
    },
    cause instanceof CommandError ? cause.status : 503,
    TRANSFER_HEADERS,
  );
}

export function createWorkspaceTransferRoutes(options: {
  identity: Pick<ReturnType<typeof createIdentityConfiguration>, "mcpSession">;
  files: ReturnType<typeof createWorkspaceContainerFiles>;
  origin: string;
}) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const id = url.pathname.match(/^\/api\/workspace-transfers\/([0-9a-f-]{36})$/)?.[1];
    if (!id) return json({ error: "File transfer not found" }, 404, TRANSFER_HEADERS);
    if (request.headers.has("origin") && request.headers.get("origin") !== options.origin)
      return json({ error: "File transfer origin is not allowed" }, 403, TRANSFER_HEADERS);
    let actor: Awaited<ReturnType<typeof options.identity.mcpSession>>;
    try {
      actor = await options.identity.mcpSession(request);
    } catch {
      return json({ error: "Kabiro MCP authentication required" }, 401, {
        ...TRANSFER_HEADERS,
        "www-authenticate": `Bearer resource_metadata="${options.origin}/.well-known/oauth-protected-resource/api/mcp"`,
      });
    }
    if (!actor.scopes.includes("kabiro:work"))
      return json({ error: "Kabiro development scope required" }, 403, TRANSFER_HEADERS);
    try {
      const offset = z.coerce
        .number()
        .int()
        .nonnegative()
        .max(128 << 20)
        .parse(url.searchParams.get("offset") ?? 0);
      if (request.method === "PUT") {
        const chunk = await readBoundedTransferChunk(request);
        return json(
          await options.files.upload(actor.userID, id, offset, chunk),
          200,
          TRANSFER_HEADERS,
        );
      }
      if (request.method === "GET") {
        return await handleTransferDownload(options.files, actor.userID, id, offset, url);
      }
      return json({ error: "Use GET for download chunks or PUT for upload chunks" }, 405, {
        ...TRANSFER_HEADERS,
        allow: "GET, PUT",
      });
    } catch (cause) {
      return mapTransferErrorResponse(cause);
    }
  };
}
