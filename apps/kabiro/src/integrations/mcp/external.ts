import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import type { implementationInput } from "#domain/change";
import type { publishRelease } from "#domain/project";
import type { ProjectAgentCreate, ProjectAgentUpdate } from "#domain/project-agents";
import type { TicketDocumentInput } from "#domain/requirement";
import type { createRuntimeController, RuntimeHub } from "../../coding/runtime/api";
import {
  type createWorkspaceCommands,
  createWorkspaceLifecycle,
  type createWorkspaceSourceController,
  type createWorkspaceSubmission,
} from "../../coding/workspace/api";
import type { createChangeWriterController } from "../../coding/writer/api";
import type { createProjectService } from "../../planning/projects/service";
import type { createIdentityConfiguration } from "../../platform/access/api";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { registerFactoryTools } from "./external-factory";
import { registerWorkspaceControlTools } from "./external-workspaces";

export type ExternalMCPStudioPort = {
  snapshot(userID: string, projectID: string): Promise<unknown>;
  createAgent(userID: string, projectID: string, input: ProjectAgentCreate): Promise<unknown>;
  updateAgent(
    userID: string,
    projectID: string,
    agentID: string,
    input: ProjectAgentUpdate,
  ): Promise<unknown>;
  syncFromRepo(userID: string, projectID: string, agentID: string): Promise<unknown>;
  publishToRepo(
    userID: string,
    projectID: string,
    agentID: string,
    mastraRoot?: string,
  ): Promise<unknown>;
};

export type ExternalMCPTopologyPort = {
  snapshot(userID: string, projectID: string): Promise<unknown>;
};

export type ExternalMCPDeployTargetsPort = {
  list(userID: string, projectID: string): Promise<unknown>;
  scaffoldInfra(userID: string, projectID: string, targetID: string): Promise<unknown>;
  plan(userID: string, projectID: string, targetID: string, releaseID?: string): Promise<unknown>;
  reconcile(userID: string, projectID: string, promotionID: string): Promise<unknown>;
  approveAndApply(
    userID: string,
    projectID: string,
    promotionID: string,
    expectedPlanHash: string,
  ): Promise<unknown>;
};

export type ExternalMCPReleasesPort = {
  view(userID: string, projectID: string): Promise<unknown>;
  publish(
    userID: string,
    projectID: string,
    input: z.input<typeof publishRelease>,
  ): Promise<unknown>;
};

export type ExternalMCPTicketsPort = {
  save(userID: string, ticketID: string, input: TicketDocumentInput): Promise<unknown>;
  implement(
    userID: string,
    ticketID: string,
    input: z.output<typeof implementationInput>,
  ): Promise<unknown>;
};

export type ExternalMCPSetupPort = {
  readiness(userID: string, projectID: string): Promise<unknown>;
  scanAdoption(paths: readonly string[]): unknown;
  validateFiles(files: readonly { path: string; content: string }[]): unknown;
  listRepoPaths?: (userID: string, projectID: string) => Promise<string[]>;
};

export type ExternalMCPServices = {
  database: ReturnType<typeof createDatabase>;
  kabiroAuth: ReturnType<typeof createIdentityConfiguration>;
  kabiroOrigin: string;
  workspaceSources?: ReturnType<typeof createWorkspaceSourceController>;
  workspaceCommands?: ReturnType<typeof createWorkspaceCommands>;
  workspaceSubmission?: ReturnType<typeof createWorkspaceSubmission>;
  writers?: Pick<ReturnType<typeof createChangeWriterController>, "view" | "takeOver"> &
    Partial<Pick<ReturnType<typeof createChangeWriterController>, "release">>;
  runtimeController: ReturnType<typeof createRuntimeController>;
  runtimeHub: RuntimeHub;
  projects: ReturnType<typeof createProjectService>;
  studio?: ExternalMCPStudioPort;
  topology?: ExternalMCPTopologyPort;
  deployTargets?: ExternalMCPDeployTargetsPort;
  releases?: ExternalMCPReleasesPort;
  tickets?: ExternalMCPTicketsPort;
  setup?: ExternalMCPSetupPort;
};

type ExternalMCPActor = Awaited<ReturnType<ExternalMCPServices["kabiroAuth"]["mcpSession"]>>;

export type ExternalCallContext = {
  userID: string;
  scopes: readonly string[];
  requireWorkScope: () => void;
};

type RegisterExternalTool = <T extends z.ZodObject>(
  name: string,
  description: string,
  schema: T,
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean },
  execute: (value: z.output<T>, call: ExternalCallContext) => Promise<unknown>,
) => void;

export type ExternalToolContext = {
  services: ExternalMCPServices;
  request: Request;
  tool: RegisterExternalTool;
};

const KABIRO_MCP_INSTRUCTIONS = [
  "Kabiro is a Software Factory owning Projects, Tickets & Requirements, Wiki, Substrate Workspaces, Agents Studio, System Topology, Deploy Targets, Verification, Review, and immutable Releases.",
  "Start with projects({ action: 'overview', projectID }) for a 1-call snapshot of active Tickets, Wiki, Workspaces, Agents, Deploy Targets, Releases, and Incidents.",
  "For coding and interactive shells inside a Workspace, use native OpenSSH via workspace({ action: 'ssh', workspaceID }) — or workspace({ action: 'exec' | 'execRead' | 'execCancel' }) for headless commands.",
  "To adopt an existing repository onto Kabiro (ActorTemplate, Verification, Pulumi IaC, Agents Studio), use setup({ action: 'scan', projectID }) and setup({ action: 'validate', files }).",
  "Respect Kabiro authority: never invent credentials, production deploy promotions always require human approval in Kabiro UI, and keep requirement drafts explicit.",
].join(" ");

function formatToolError(cause: unknown): { code: string; message: string } {
  if (cause instanceof CommandError) {
    return { code: cause.code, message: cause.message };
  }
  if (cause instanceof z.ZodError) {
    const issue = cause.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    return { code: "invalid", message: `${path}${issue?.message ?? "Invalid input"}` };
  }
  if (
    cause &&
    typeof cause === "object" &&
    "status" in cause &&
    ((cause as { status?: unknown }).status === "UNAUTHORIZED" ||
      (cause as { status?: unknown }).status === 401)
  ) {
    return { code: "forbidden", message: "MCP authentication expired or revoked" };
  }
  return {
    code: "unavailable",
    message:
      "Kabiro could not confirm this operation. Observe its existing identity; do not replay it.",
  };
}

/** Consolidated user-authenticated Factory MCP surface backed directly by Kabiro's domain services. */
export function createExternalKabiroMCP(services: ExternalMCPServices) {
  const { database, kabiroAuth, kabiroOrigin, runtimeController } = services;
  const lifecycle = createWorkspaceLifecycle(database, runtimeController);

  return async (request: Request): Promise<Response> => {
    if (request.headers.has("origin") && request.headers.get("origin") !== kabiroOrigin)
      return json({ error: "MCP browser origin is not allowed" }, 403);
    let initialActor: ExternalMCPActor;
    try {
      initialActor = await kabiroAuth.mcpSession(request);
    } catch {
      return json({ error: "Kabiro MCP authentication required" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${kabiroOrigin}/.well-known/oauth-protected-resource/api/mcp"`,
        "cache-control": "no-store",
      });
    }
    const handler = createMcpHandler(
      () => {
        const server = new McpServer(
          { name: "kabiro", version: "2.0.0" },
          { instructions: KABIRO_MCP_INSTRUCTIONS },
        );
        const tool: RegisterExternalTool = <T extends z.ZodObject>(
          name: string,
          description: string,
          schema: T,
          annotations: { readOnlyHint: boolean; destructiveHint?: boolean },
          execute: (value: z.output<T>, call: ExternalCallContext) => Promise<unknown>,
        ) => {
          server.registerTool(
            name,
            {
              description,
              inputSchema: schema.shape,
              annotations,
            },
            async (args) => {
              try {
                const verified = await kabiroAuth.mcpSession(request);
                if (verified.userID !== initialActor.userID) {
                  throw new CommandError("forbidden", "MCP authority changed");
                }
                const call: ExternalCallContext = {
                  userID: verified.userID,
                  scopes: verified.scopes,
                  requireWorkScope() {
                    if (!verified.scopes.includes("kabiro:work")) {
                      throw new CommandError(
                        "forbidden",
                        "This action requires Kabiro development scope (kabiro:work)",
                      );
                    }
                  },
                };
                const result = await execute(schema.parse(args), call);
                return {
                  content: [{ type: "text" as const, text: JSON.stringify(result ?? null) }],
                };
              } catch (cause) {
                return {
                  isError: true,
                  content: [
                    {
                      type: "text" as const,
                      text: JSON.stringify({ error: formatToolError(cause) }),
                    },
                  ],
                };
              }
            },
          );
        };
        const context: ExternalToolContext = { services, request, tool };
        registerFactoryTools(context);
        registerWorkspaceControlTools(context, lifecycle);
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
