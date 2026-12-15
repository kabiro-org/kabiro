import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import type { implementationInput } from "#domain/change";
import type { publishRelease, ReleaseSettingsView } from "#domain/project";
import type { ProjectAgentsStudioSnapshot, StudioScaffoldAgent } from "#domain/project-agents";
import type { TicketDocumentInput } from "#domain/requirement";
import type { createRuntimeController, RuntimeHub } from "../../coding/runtime/api";
import {
  type createWorkspaceCommands,
  createWorkspaceLifecycle,
  type createWorkspaceSourceController,
  type createWorkspaceSubmission,
} from "../../coding/workspace/api";
import type { createPlanningService } from "../../planning/board/service";
import type { createProjectService } from "../../planning/projects/service";
import type { createIdentityConfiguration } from "../../platform/access/api";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { registerFactoryTools } from "./external-factory";
import { registerWorkspaceControlTools } from "./external-workspaces";

export type ExternalMCPServices = {
  database: ReturnType<typeof createDatabase>;
  kabiroAuth: ReturnType<typeof createIdentityConfiguration>;
  kabiroOrigin: string;
  workspaceSources?: ReturnType<typeof createWorkspaceSourceController>;
  workspaceCommands?: ReturnType<typeof createWorkspaceCommands>;
  workspaceSubmission?: ReturnType<typeof createWorkspaceSubmission>;
  runtimeController: ReturnType<typeof createRuntimeController>;
  runtimeHub: RuntimeHub;
  projects: ReturnType<typeof createProjectService>;
  planning?: ReturnType<typeof createPlanningService>;
  studio?: {
    snapshot(
      userID: string,
      projectID: string,
      options?: { includeRepo?: boolean; includeRuns?: boolean },
    ): Promise<ProjectAgentsStudioSnapshot>;
    scaffoldAgent(userID: string, projectID: string, input: StudioScaffoldAgent): Promise<unknown>;
    saveInstructions(
      userID: string,
      projectID: string,
      agentSlug: string,
      instructions: string,
    ): Promise<unknown>;
    runEvals(
      userID: string,
      projectID: string,
      agentSlug: string,
      evalKey?: string,
    ): Promise<unknown>;
  };
  topology?: { snapshot(userID: string, projectID: string): Promise<unknown> };
  monitoring?: {
    get(
      userID: string,
      projectID: string,
    ): Promise<{
      incidents: Array<{
        id: string;
        title: string;
        state: string;
        ticketId: string | null;
        lastSeenAt: string;
      }>;
    }>;
  };
  releases?: {
    view(userID: string, projectID: string): Promise<ReleaseSettingsView>;
    publish(
      userID: string,
      projectID: string,
      input: z.input<typeof publishRelease>,
    ): Promise<unknown>;
  };
  tickets?: {
    save(userID: string, ticketID: string, input: TicketDocumentInput): Promise<unknown>;
    implement(
      userID: string,
      ticketID: string,
      input: z.output<typeof implementationInput>,
    ): Promise<unknown>;
  };
  setup?: {
    readiness(userID: string, projectID: string): Promise<unknown>;
    scanAdoption(paths: readonly string[]): unknown;
    validateFiles(files: readonly { path: string; content: string }[]): unknown;
    listRepoPaths?: (userID: string, projectID: string) => Promise<string[]>;
  };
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
  tool: RegisterExternalTool;
};

const KABIRO_MCP_INSTRUCTIONS = [
  "Kabiro is a Software Factory owning Projects, Tickets & Requirements, Wiki, Substrate Workspaces, Agents Studio, System Topology, Verification, Review, and immutable Releases.",
  "Start with projects({ action: 'overview', projectID }) for a 1-call snapshot of active Tickets, Wiki, Workspaces, Agents, Releases, and Incidents.",
  "For coding and interactive shells inside a Workspace, use native OpenSSH via workspace({ action: 'ssh', workspaceID }) — or workspace({ action: 'exec' | 'execRead' | 'execCancel' }) for headless commands.",
  "To adopt an existing repository onto Kabiro (ActorTemplate, Verification, GitOps IaC/CI, Agents Studio), use setup({ action: 'scan', projectID }) and setup({ action: 'validate', files }).",
  "Respect Kabiro authority: never invent credentials, author production IaC and CI/CD workflows cleanly in Git (GitOps handover), and keep requirement drafts explicit.",
].join(" ");

function formatToolError(cause: unknown): { code: string; message: string } {
  if (cause instanceof CommandError) return { code: cause.code, message: cause.message };
  if (cause instanceof z.ZodError) {
    const issue = cause.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    return { code: "invalid", message: `${path}${issue?.message ?? "Invalid input"}` };
  }
  const status = cause && typeof cause === "object" && "status" in cause ? cause.status : undefined;
  if (status === "UNAUTHORIZED" || status === 401)
    return { code: "forbidden", message: "MCP authentication expired or revoked" };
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
  const callStore = new AsyncLocalStorage<ExternalCallContext>();
  const registeredTools: Array<{
    name: string;
    description: string;
    schema: z.ZodObject;
    annotations: { readOnlyHint: boolean; destructiveHint?: boolean };
    execute: (value: unknown, call: ExternalCallContext) => Promise<unknown>;
  }> = [];
  const collectTool: RegisterExternalTool = (name, description, schema, annotations, execute) => {
    registeredTools.push({
      name,
      description,
      schema,
      annotations,
      execute: (value, call) => execute(value as z.output<typeof schema>, call),
    });
  };
  const context: ExternalToolContext = { services, tool: collectTool };
  registerFactoryTools(context);
  registerWorkspaceControlTools(context, lifecycle);

  const handler = createMcpHandler(
    () => {
      const call = callStore.getStore();
      if (!call) throw new Error("Missing external MCP call context");
      const server = new McpServer(
        { name: "kabiro", version: "2.0.0" },
        { instructions: KABIRO_MCP_INSTRUCTIONS },
      );
      for (const entry of registeredTools) {
        server.registerTool(
          entry.name,
          {
            description: entry.description,
            inputSchema: entry.schema.shape,
            annotations: entry.annotations,
          },
          async (args) => {
            try {
              const result = await entry.execute(entry.schema.parse(args), call);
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
      }
      return server;
    },
    { responseMode: "json", maxRequestBodySize: 256 << 10 },
  );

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
    const call: ExternalCallContext = {
      userID: actor.userID,
      scopes: actor.scopes,
      requireWorkScope() {
        if (!actor.scopes.includes("kabiro:work"))
          throw new CommandError(
            "forbidden",
            "This action requires Kabiro development scope (kabiro:work)",
          );
      },
    };
    const response = await callStore.run(call, () => handler.fetch(request));
    return new Response(response.body ? await response.arrayBuffer() : null, {
      status: response.status,
      headers: response.headers,
    });
  };
}
