import { McpServer } from "@modelcontextprotocol/server";
import { and, desc, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import type { KabiroAuth } from "#auth/server";
import type { createDatabase } from "#db/client";
import { ticket, ticketConversation, workspace } from "#db/schema";
import { codingReasoningInput } from "#domain/models";
import { publishRelease } from "#domain/project";
import {
  DEFAULT_NATIVE_WORKSPACE_FOLDER,
  workspaceLocalIDEURL,
  workspaceSSHCommand,
  workspaceSSHConfigBlock,
  workspaceSSHHostAlias,
  workspaceSSHUsername,
} from "#domain/workspace";
import { readConversationEntries } from "../../agents/conversations/api";
import { searchResearch } from "../../agents/orchestrator/research-service";
import type { createDeliveryController } from "../../coding/delivery/controller";
import type { createReleaseController } from "../../coding/releases/controller";
import type { createVisualReviewController } from "../../coding/review/controller";
import type { createRuntimeController, RuntimeHub } from "../../coding/runtime/api";
import {
  type createWorkspaceSourceController,
  type createWorkspaceSubmission,
  resolvePublicSSHConfig,
} from "../../coding/workspace/api";
import { createPlanningService } from "../../planning/board/service";
import type { createTicketService } from "../../planning/tickets/service";
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { json } from "../../platform/server/http";
import { createScopedMcpHandler } from "../../platform/server/mcp-http";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import type { createMonitoringController } from "../monitoring/controller";

export type ExternalMCPServices = {
  database: ReturnType<typeof createDatabase>;
  kabiroAuth: KabiroAuth;
  kabiroOrigin: string;
  workspaceSources?: ReturnType<typeof createWorkspaceSourceController>;
  workspaceSubmission?: ReturnType<typeof createWorkspaceSubmission>;
  runtimeController: ReturnType<typeof createRuntimeController>;
  runtimeHub: RuntimeHub;
  planning?: ReturnType<typeof createPlanningService>;
  topology?: { snapshot(userID: string, projectID: string): Promise<unknown> };
  monitoring?: Pick<ReturnType<typeof createMonitoringController>, "view">;
  releases?: Pick<ReturnType<typeof createReleaseController>, "view" | "publish">;
  tickets?: Pick<ReturnType<typeof createTicketService>, "detail" | "save" | "implement">;
  delivery?: Pick<
    ReturnType<typeof createDeliveryController>,
    "view" | "getLifecycle" | "listLifecycle"
  >;
  review?: Pick<ReturnType<typeof createVisualReviewController>, "get">;
  setup?: {
    readiness(userID: string, projectID: string): Promise<unknown>;
    scanAdoption(paths: readonly string[]): unknown;
    validateFiles(files: readonly { path: string; content: string }[]): unknown;
    listRepoPaths?: (userID: string, projectID: string) => Promise<string[]>;
  };
};

type CallContext = { userID: string; scopes: readonly string[]; requireWorkScope: () => void };

const svc = <T>(v: T | undefined, name: string): T => {
  if (!v) throw new CommandError("unavailable", `${name} service is unavailable`);
  return v;
};

const [id, sha] = [z.uuid(), z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)];
const str = (max: number) => z.string().trim().min(1).max(max);
const lim = (d = 50, max = 100) => z.number().int().positive().max(max).default(d);
const ticketState = z.enum(["inbox", "backlog", "ready", "in-progress", "cancelled", "done"]);
const INSTRUCTIONS =
  "Kabiro is a Software Factory owning Projects, Tickets & Requirements, Wiki, Substrate Workspaces, System Topology, Verification, Review, and immutable Releases. Start with projects({ action: 'overview', projectID }) for a 1-call snapshot of active Tickets, Wiki, Workspaces, Releases, and Incidents. For coding and interactive shells inside a Workspace, use native OpenSSH via workspace({ action: 'ssh', workspaceID }). To adopt an existing repository onto Kabiro (ActorTemplate, Verification, GitOps IaC/CI), use setup({ action: 'scan', projectID }) and setup({ action: 'validate', files }). Respect Kabiro authority: never invent credentials, author production IaC and CI/CD workflows cleanly in Git (GitOps handover), and keep requirement drafts explicit.";

const projectsSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list").default("list") }),
  z.strictObject({ action: z.literal("overview"), projectID: id }),
]);
const wikiSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), projectID: id, limit: lim(30) }),
  z
    .strictObject({
      action: z.literal("read"),
      projectID: id,
      pageID: id.optional(),
      slug: str(200).optional(),
    })
    .refine((v) => v.pageID || v.slug, "Provide pageID or slug to read a Wiki page"),
  z.strictObject({ action: z.literal("search"), projectID: id, query: str(200), limit: lim(30) }),
]);
const ticketSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("list"),
    projectID: id,
    state: ticketState.optional(),
    limit: lim(),
  }),
  z.strictObject({ action: z.literal("get"), ticketID: id }),
  z.strictObject({
    action: z.literal("create"),
    projectID: id,
    title: str(200),
    description: z.string().max(10_000).default(""),
    state: ticketState.optional(),
  }),
  z.strictObject({
    action: z.literal("saveRequirements"),
    ticketID: id,
    title: str(200).optional(),
    description: z.string().max(10_000).optional(),
    summary: z.string().max(10_000).optional(),
    acceptanceCriteria: z.array(z.string().max(2_000)).max(100).optional(),
    nonGoals: z.array(z.string().max(2_000)).max(100).optional(),
    expectedVersion: z.number().int().positive().optional(),
  }),
  z.strictObject({
    action: z.literal("implement"),
    ticketID: id,
    codingReasoning: codingReasoningInput.optional(),
  }),
]);
const releasesSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list").default("list"), projectID: id }),
  z.strictObject({ action: z.literal("publish"), projectID: id, release: publishRelease }),
]);
const conversationsSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list").default("list"), projectID: id, limit: lim(20, 50) }),
  z.strictObject({
    action: z.literal("read"),
    projectID: id,
    conversationID: id,
    limit: lim(20, 50),
  }),
]);
const setupSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("readiness"), projectID: id }),
  z.strictObject({
    action: z.literal("scan"),
    projectID: id,
    paths: z.array(z.string().max(500)).max(5_000).optional(),
  }),
  z.strictObject({
    action: z.literal("validate"),
    files: z
      .array(z.strictObject({ path: z.string().min(1).max(500), content: z.string().max(64_000) }))
      .min(1)
      .max(10),
  }),
]);
const startSchema = (action: "start" | "resume") =>
  z
    .strictObject({
      action: z.literal(action),
      projectID: id.optional(),
      workspaceID: id.optional(),
    })
    .refine(
      (v) => Boolean(v.workspaceID) !== Boolean(v.projectID),
      "Provide exactly one of workspaceID or projectID",
    );
const workspaceSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), projectID: id, limit: lim() }),
  z
    .strictObject({
      action: z.literal("open"),
      workspaceID: id.optional(),
      changeID: id.optional(),
      projectID: id.optional(),
    })
    .refine(
      (v) => Boolean(v.workspaceID || v.changeID || v.projectID),
      "Provide workspaceID, changeID, or projectID",
    ),
  z.strictObject({ action: z.literal("ssh"), workspaceID: id }),
  startSchema("start"),
  startSchema("resume"),
  z.strictObject({ action: z.literal("pause"), workspaceID: id }),
]);
const deliverySchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("status"), changeID: id }),
  z.strictObject({
    action: z.literal("submit"),
    workspaceID: id,
    requestID: id.optional(),
    expectedHead: sha,
    expectedRemoteHead: sha,
    message: str(240),
  }),
]);

function formatToolError(cause: unknown): { code: string; message: string } {
  if (cause instanceof CommandError) return { code: cause.code, message: cause.message };
  if (cause instanceof z.ZodError) {
    const i = cause.issues[0];
    return {
      code: "invalid",
      message: `${i?.path?.length ? `${i.path.join(".")}: ` : ""}${i?.message ?? "Invalid input"}`,
    };
  }
  const status = cause && typeof cause === "object" && "status" in cause ? cause.status : undefined;
  return status === "UNAUTHORIZED" || status === 401
    ? { code: "forbidden", message: "MCP authentication expired or revoked" }
    : {
        code: "unavailable",
        message:
          "Kabiro could not confirm this operation. Observe its existing identity; do not replay it.",
      };
}

/** Consolidated user-authenticated Factory MCP surface backed directly by Kabiro's domain services. */
export function createExternalKabiroMCP(services: ExternalMCPServices) {
  const { database, kabiroAuth, kabiroOrigin, runtimeController, runtimeHub } = services;
  const planning = services.planning ?? createPlanningService(database);
  const db = () => database.db;
  const member = (u: string, p: string) => projectAccessIn(db(), u, p);
  const dev = (u: string, p: string) => projectDevelopmentAuthorityIn(db(), u, p);
  const ticketsSvc = () => svc(services.tickets, "Ticket");

  const listTickets = async (u: string, p: string, limit: number, state?: string) => {
    const b = await planning.getProjectBoard(u, p, { activeLimit: limit, historyLimit: limit });
    return [...b.activeTickets, ...b.historyTickets]
      .filter((r) => !state || r.state === state)
      .toSorted((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
      .slice(0, limit);
  };
  const listWiki = async (u: string, p: string, limit: number) =>
    (await planning.listKnowledgeOutline(u, p)).pages
      .toSorted((a, b) => a.title.localeCompare(b.title))
      .slice(0, limit);
  const listIncidents = async (u: string, p: string, limit: number) =>
    services.monitoring ? (await services.monitoring.view(p, u)).incidents.slice(0, limit) : [];
  const loadActiveTicket = async (u: string, tid: string) => {
    const d = await ticketsSvc().detail(u, tid);
    if (d.ticket.trashedAt) throw new CommandError("not-found", "Ticket not found");
    return d;
  };

  const saveTicketReqs = async (
    i: Extract<z.output<typeof ticketSchema>, { action: "saveRequirements" }>,
    c: CallContext,
  ) => {
    const cur = await loadActiveTicket(c.userID, i.ticketID);
    const hasReq =
      i.summary !== undefined || i.acceptanceCriteria !== undefined || i.nonGoals !== undefined;
    return ticketsSvc().save(c.userID, i.ticketID, {
      expectedVersion: i.expectedVersion ?? cur.ticket.version,
      title: i.title ?? cur.ticket.title,
      description: i.description ?? cur.ticket.description,
      requirement: hasReq
        ? {
            summary: i.summary ?? "",
            acceptanceCriteria: i.acceptanceCriteria ?? [],
            nonGoals: i.nonGoals ?? [],
          }
        : null,
    });
  };

  async function runTicket(i: z.output<typeof ticketSchema>, c: CallContext) {
    if (i.action === "list")
      return { tickets: await listTickets(c.userID, i.projectID, i.limit, i.state) };
    if (i.action === "get") {
      const [d, life] = await Promise.all([
        loadActiveTicket(c.userID, i.ticketID),
        services.delivery?.getLifecycle(i.ticketID) ?? null,
      ]);
      const develop = life ? (await member(c.userID, d.ticket.projectId)).develop : false;
      return {
        ticket: {
          ...d.ticket,
          ticketID: d.ticket.id,
          projectID: d.ticket.projectId,
        },
        requirement: d.requirement,
        technicalDesign: d.technicalDesign,
        changes:
          develop && life
            ? [
                {
                  changeID: life.id,
                  state: life.deliveryState ?? "building",
                  branchName: life.branchName,
                },
              ]
            : [],
      };
    }
    c.requireWorkScope();
    if (i.action === "create") {
      const created = await planning.createTicket(c.userID, {
        id: crypto.randomUUID(),
        projectId: i.projectID,
        title: i.title,
        description: i.description,
        state: i.state === "ready" ? "ready" : "inbox",
      });
      return { ticket: { ...created, ticketID: created.id, projectID: created.projectId } };
    }
    if (i.action === "saveRequirements") return saveTicketReqs(i, c);
    return ticketsSvc().implement(c.userID, i.ticketID, {
      ...(i.codingReasoning && { codingReasoning: i.codingReasoning }),
    });
  }

  async function runWorkspace(i: z.output<typeof workspaceSchema>, c: CallContext) {
    if (i.action === "list") {
      await dev(c.userID, i.projectID);
      return {
        workspaces: (await svc(services.delivery, "Delivery").listLifecycle(i.projectID)).slice(
          0,
          i.limit,
        ),
      };
    }
    if (i.action === "open") {
      const src = svc(services.workspaceSources, "Workspace source");
      const opened = i.workspaceID
        ? await src.ensure(i.workspaceID, c.userID)
        : i.changeID
          ? await src.ensureChange(i.changeID, c.userID)
          : await src.ensurePersonal(i.projectID as string, c.userID);
      return {
        ...opened,
        previews: runtimeHub.ready(opened.workspaceID)
          ? runtimeHub.appChannels(opened.workspaceID).map((name) => ({
              name,
              url: appRuntimeOrigin(kabiroOrigin, opened.workspaceID, name),
            }))
          : [],
      };
    }
    if (i.action === "ssh") {
      const access = await db().transaction((tx) =>
        workspaceAuthorityIn(tx, i.workspaceID, c.userID),
      );
      const ssh = resolvePublicSSHConfig(kabiroOrigin);
      const coords = {
        ...ssh,
        workspaceID: i.workspaceID,
        remoteFolder: DEFAULT_NATIVE_WORKSPACE_FOLDER,
      };
      return {
        workspaceID: i.workspaceID,
        kind: access.kind,
        canConnect: true,
        sshEnabled: ssh.enabled,
        sshHost: ssh.host,
        sshPort: ssh.port,
        sshUser: workspaceSSHUsername(i.workspaceID),
        workspaceFolder: DEFAULT_NATIVE_WORKSPACE_FOLDER,
        sshHostAlias: workspaceSSHHostAlias(i.workspaceID),
        sshCommand: workspaceSSHCommand(coords),
        sshConfigSnippet: workspaceSSHConfigBlock(coords),
        ideUrls: Object.fromEntries(
          (["vscode", "cursor", "zed"] as const).map((k) => [k, workspaceLocalIDEURL(k, coords)]),
        ),
      };
    }
    c.requireWorkScope();
    if (i.action === "pause") return runtimeController.pauseWorkspace(c.userID, i.workspaceID);
    return runtimeController.startWorkspace(
      c.userID,
      i.workspaceID ? { workspaceID: i.workspaceID } : { projectID: i.projectID as string },
    );
  }

  const handleMcp = createScopedMcpHandler<CallContext>(
    (call) => {
      if (!call) throw new Error("Missing external MCP call context");
      const server = new McpServer(
        { name: "kabiro", version: "2.0.0" },
        { instructions: INSTRUCTIONS },
      );
      const reg = <T extends z.ZodType>(
        name: string,
        description: string,
        schema: T,
        readOnlyHint: boolean,
        run: (args: z.output<T>) => Promise<unknown>,
      ) =>
        server.registerTool(
          name,
          { description, inputSchema: z.looseObject({}), annotations: { readOnlyHint } },
          async (raw) => {
            try {
              return {
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify((await run(schema.parse(raw ?? {}))) ?? null),
                  },
                ],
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

      reg(
        "projects",
        "List accessible Kabiro Projects or get a 1-call Project overview without starting compute or inference.",
        projectsSchema,
        true,
        async (input) => {
          const listed = await planning.listProjects(call.userID);
          if (input.action === "list") return { projects: listed.projects };
          const [auth, project] = [
            await member(call.userID, input.projectID),
            listed.projects.find((x) => x.id === input.projectID),
          ];
          if (!project) throw new CommandError("not-found", "Project not found");
          const [tickets, wikiPages, workspaces, relView, openIncidents] = await Promise.all([
            listTickets(call.userID, input.projectID, 20),
            listWiki(call.userID, input.projectID, 30),
            auth.develop
              ? db()
                  .select({
                    workspaceID: workspace.id,
                    kind: workspace.kind,
                    changeID: workspace.ticketId,
                  })
                  .from(workspace)
                  .where(
                    and(
                      eq(workspace.projectId, input.projectID),
                      inArray(workspace.kind, ["personal", "ticket", "staging"]),
                      or(ne(workspace.kind, "personal"), eq(workspace.ownerUserId, call.userID)),
                    ),
                  )
                  .limit(20)
              : [],
            services.releases?.view(call.userID, input.projectID).catch(() => null),
            listIncidents(call.userID, input.projectID, 10),
          ]);
          return {
            project,
            role: { developer: auth.develop, manager: auth.manage },
            tickets,
            wikiPages,
            workspaces,
            releases: (relView?.releases ?? []).slice(0, 5),
            openIncidents,
          };
        },
      );
      reg(
        "wiki",
        "Browse, read, or search Project Wiki pages. Read-only; never wakes compute.",
        wikiSchema,
        true,
        async (input) => {
          if (input.action === "list")
            return { pages: await listWiki(call.userID, input.projectID, input.limit) };
          if (input.action === "read") {
            const pid =
              input.pageID ??
              (await planning.listKnowledgeOutline(call.userID, input.projectID)).pages.find(
                (p) => p.slug === input.slug,
              )?.id;
            const page = pid
              ? await planning.getKnowledgePage(call.userID, input.projectID, pid)
              : null;
            if (!page) throw new CommandError("not-found", "Wiki page not found");
            return { page: { ...page, pageID: page.id } };
          }
          const [hits, outline] = await Promise.all([
            searchResearch(database, input.projectID, call.userID, input.query, "knowledge"),
            planning.listKnowledgeOutline(call.userID, input.projectID),
          ]);
          const byId = new Map(outline.pages.map((p) => [p.id, p]));
          return {
            results: hits.slice(0, Math.min(input.limit, 25)).map((h) => ({
              pageID: h.id,
              slug: byId.get(h.id)?.slug ?? "",
              title: h.label,
              snippet: h.excerpt,
              updatedAt: byId.get(h.id)?.updatedAt ?? null,
            })),
          };
        },
      );
      reg(
        "ticket",
        "List, inspect, create, update requirements on, or approve and start implementation for Project Tickets.",
        ticketSchema,
        false,
        (i) => runTicket(i, call),
      );
      reg(
        "system",
        "Inspect live System Studio topology or open production incidents.",
        z.strictObject({
          action: z.enum(["topology", "incidents"]).default("topology"),
          projectID: id,
        }),
        true,
        async ({ action, projectID }) => {
          await member(call.userID, projectID);
          return action === "topology"
            ? svc(services.topology, "System Topology").snapshot(call.userID, projectID)
            : { incidents: await listIncidents(call.userID, projectID, 25) };
        },
      );
      reg(
        "releases",
        "List or publish immutable Project Release artifacts.",
        releasesSchema,
        false,
        async (input) => {
          const releases = svc(services.releases, "Releases");
          if (input.action === "list") return releases.view(call.userID, input.projectID);
          call.requireWorkScope();
          return releases.publish(call.userID, input.projectID, input.release);
        },
      );
      reg(
        "conversations",
        "Read accessible Kabiro Web Orchestrator threads.",
        conversationsSchema,
        true,
        async (input) => {
          const { develop } = await member(call.userID, input.projectID);
          const visible = and(
            eq(ticketConversation.projectId, input.projectID),
            or(
              isNotNull(ticketConversation.ticketId),
              eq(ticketConversation.createdBy, call.userID),
            ),
            or(isNull(ticketConversation.ticketId), isNull(ticket.trashedAt)),
          );
          const base = db()
            .select({
              conversationID: ticketConversation.id,
              ticketID: ticketConversation.ticketId,
              title: ticketConversation.title,
              settledAt: ticketConversation.settledAt,
              mode: ticketConversation.mode,
              updatedAt: ticketConversation.updatedAt,
            })
            .from(ticketConversation)
            .leftJoin(ticket, eq(ticket.id, ticketConversation.ticketId));
          if (input.action === "list")
            return {
              conversations: await base
                .where(visible)
                .orderBy(desc(ticketConversation.updatedAt))
                .limit(input.limit),
            };
          const [conv] = await base
            .where(and(eq(ticketConversation.id, input.conversationID), visible))
            .limit(1);
          if (!conv) throw new CommandError("not-found", "Conversation not found");
          return {
            conversation: conv,
            entries: (await readConversationEntries(database, conv.conversationID))
              .filter((e) => develop || e.payload?.["visibility"] !== "developer")
              .slice(-input.limit),
          };
        },
      );
      reg(
        "setup",
        "Scan repository paths for adoption, validate .kabiro/* files, or inspect Project setup readiness.",
        setupSchema,
        true,
        async (input) => {
          const setup = svc(services.setup, "Setup");
          if (input.action === "validate") return setup.validateFiles(input.files);
          if (input.action === "readiness") {
            await member(call.userID, input.projectID);
            return setup.readiness(call.userID, input.projectID);
          }
          await dev(call.userID, input.projectID);
          const paths = input.paths?.length
            ? input.paths
            : ((await setup.listRepoPaths?.(call.userID, input.projectID)) ?? []);
          return {
            projectID: input.projectID,
            scannedPathCount: paths.length,
            adoption: setup.scanAdoption(paths),
          };
        },
      );
      reg(
        "workspace",
        "Manage Substrate Workspaces (list, open, start/resume, pause, or SSH coordinates).",
        workspaceSchema,
        false,
        (i) => runWorkspace(i, call),
      );
      reg(
        "delivery",
        "Inspect Verification, Review findings, and Delivery approvals for a Change, or submit a saved Workspace checkout.",
        deliverySchema,
        false,
        async (input) => {
          if (input.action === "submit") {
            call.requireWorkScope();
            return svc(services.workspaceSubmission, "Workspace submission").submit(call.userID, {
              workspaceID: input.workspaceID,
              requestID: input.requestID ?? crypto.randomUUID(),
              expectedHead: input.expectedHead,
              expectedRemoteHead: input.expectedRemoteHead,
              message: input.message,
            });
          }
          const delivery = svc(services.delivery, "Delivery");
          const [view, life, reviewView] = await Promise.all([
            delivery.view(call.userID, input.changeID),
            delivery.getLifecycle(input.changeID),
            services.review?.get(call.userID, input.changeID).catch(() => null),
          ]);
          return {
            change: life,
            delivery: view,
            openReviewThreads: (reviewView?.feedback ?? [])
              .filter((f) => f.state !== "resolved")
              .slice(0, 20),
          };
        },
      );
      return server;
    },
    { maxRequestBodySize: 256 << 10 },
  );

  return async (request: Request): Promise<Response> => {
    if (request.headers.has("origin") && request.headers.get("origin") !== kabiroOrigin)
      return json({ error: "MCP browser origin is not allowed" }, 403);
    let actor: Awaited<ReturnType<ExternalMCPServices["kabiroAuth"]["mcpSession"]>>;
    try {
      actor = await kabiroAuth.mcpSession(request);
    } catch {
      return json({ error: "Kabiro MCP authentication required" }, 401, {
        "www-authenticate": 'Bearer realm="kabiro-mcp"',
        "cache-control": "no-store",
      });
    }
    return handleMcp(request, {
      userID: actor.userID,
      scopes: actor.scopes,
      requireWorkScope() {
        if (!actor.scopes.includes("kabiro:work"))
          throw new CommandError(
            "forbidden",
            "This action requires Kabiro development scope (kabiro:work)",
          );
      },
    });
  };
}
