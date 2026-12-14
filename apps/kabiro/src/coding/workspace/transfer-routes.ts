import { z } from "zod";
import type { createIdentityConfiguration } from "../../platform/access/api";
import { json, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import {
  CHUNK_BYTES,
  chunkLimitSchema,
  type createWorkspaceContainerFiles,
  offsetSchema,
} from "./container-files";

const TRANSFER_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const queryOffset = z.coerce.number().pipe(offsetSchema);
const queryLimit = z.coerce.number().pipe(chunkLimitSchema);

async function handleTransferMethod(
  files: ReturnType<typeof createWorkspaceContainerFiles>,
  request: Request,
  userID: string,
  id: string,
  url: URL,
) {
  const offset = queryOffset.parse(url.searchParams.get("offset") ?? 0);
  if (request.method === "PUT") {
    const body = await readBoundedRequestBody(request, { maxBytes: CHUNK_BYTES });
    if (!body.ok)
      throw new CommandError(
        "invalid",
        body.reason === "too-large"
          ? "Upload chunk exceeds 1 MiB"
          : "Upload chunk body is required",
      );
    return json(
      await files.upload(userID, id, offset, Buffer.from(body.bytes)),
      200,
      TRANSFER_HEADERS,
    );
  }
  if (request.method === "GET") {
    const limit = queryLimit.parse(url.searchParams.get("limit") ?? CHUNK_BYTES);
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
  return json({ error: "Use GET for download chunks or PUT for upload chunks" }, 405, {
    ...TRANSFER_HEADERS,
    allow: "GET, PUT",
  });
}

function transferErrorResponse(cause: unknown) {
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
      return await handleTransferMethod(options.files, request, actor.userID, id, url);
    } catch (cause) {
      return transferErrorResponse(cause);
    }
  };
}
