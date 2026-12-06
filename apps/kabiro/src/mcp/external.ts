import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { CommandError } from "../command-error";
import { json } from "../http";
import { createWorkspaceLifecycle } from "../workspace/api";
import { registerCommandTools } from "./external-commands";
import { registerDocumentTools } from "./external-documents";
import { registerFactoryTools } from "./external-factory";
import { registerFileTools } from "./external-files";
import type {
  ExternalMCPActor,
  ExternalMCPServices,
  RegisterExternalTool,
} from "./external-schemas";
import { registerWorkspaceTools } from "./external-workspaces";

/** The existing Kabiro MCP gains a user-authenticated transport, not a second execution service. */
export function createExternalKabiroMCP(services: ExternalMCPServices) {
  const { database, kabiroAuth, kabiroOrigin, runtimeController } = services;
  const lifecycle = createWorkspaceLifecycle(database, runtimeController);

  return async (request: Request): Promise<Response> => {
    if (request.headers.has("origin") && request.headers.get("origin") !== kabiroOrigin)
      return json({ error: "MCP browser origin is not allowed" }, 403);
    let actor: ExternalMCPActor;
    try {
      actor = await kabiroAuth.mcpSession(request);
    } catch {
      return json({ error: "Kabiro MCP authentication required" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${kabiroOrigin}/.well-known/oauth-protected-resource/api/mcp"`,
        "cache-control": "no-store",
      });
    }
    const handler = createMcpHandler(
      () => {
        const server = new McpServer({ name: "kabiro", version: "1.0.0" });
        const tool: RegisterExternalTool = <T extends z.ZodObject>(
          name: string,
          description: string,
          schema: T,
          write: boolean,
          execute: (value: z.output<T>) => Promise<unknown>,
        ) => {
          if (write && !actor.scopes.includes("kabiro:work")) return;
          server.registerTool(
            name,
            {
              description,
              inputSchema: schema.shape,
              annotations: { readOnlyHint: !write },
            },
            async (args) => {
              try {
                const verified = await kabiroAuth.mcpSession(request);
                if (
                  verified.userID !== actor.userID ||
                  (write && !verified.scopes.includes("kabiro:work"))
                )
                  throw new CommandError("forbidden", "MCP authority changed");
                const result = await execute(schema.parse(args));
                return {
                  content: [{ type: "text" as const, text: JSON.stringify(result ?? null) }],
                };
              } catch (cause) {
                return {
                  isError: true,
                  content: [
                    {
                      type: "text" as const,
                      text: JSON.stringify({
                        error:
                          cause instanceof CommandError
                            ? { code: cause.code, message: cause.message }
                            : {
                                code: "unavailable",
                                message:
                                  "Kabiro could not confirm this operation. Observe its existing identity; do not replay it.",
                              },
                      }),
                    },
                  ],
                };
              }
            },
          );
        };
        const context = { services, actor, request, tool };
        registerWorkspaceTools(context, lifecycle);
        registerFactoryTools(context);
        registerDocumentTools(context);
        registerCommandTools(context);
        registerFileTools(context);
        return server;
      },
      { responseMode: "json", maxRequestBodySize: 256 << 10 },
    );
    try {
      const response = await handler.fetch(request);
      return new Response(response.body ? await response.arrayBuffer() : null, {
        status: response.status,
        headers: response.headers,
      });
    } finally {
      await handler.close();
    }
  };
}
