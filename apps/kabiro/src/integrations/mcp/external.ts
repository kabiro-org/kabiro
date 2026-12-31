import { McpServer } from "@modelcontextprotocol/server";
import { and, desc, eq, isNotNull, isNull, or } from "drizzle-orm";
import { z } from "zod";
import type { KabiroAuth } from "#auth/server";
import type { createDatabase } from "#db/client";
import { knowledgePage, ticket, ticketConversation, workspace } from "#db/schema";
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
import type { createWorkspaceSourceController } from "../../coding/workspace/source-controller";
import { resolvePublicSSHConfig } from "../../coding/workspace/ssh-gateway";
import type { createWorkspaceSubmission } from "../../coding/workspace/submission";
import { createPlanningService } from "../../planning/board/service";
import { createKnowledgePageIn, editKnowledgeIn } from "../../planning/knowledge/page-operations";
import type { createTicketService } from "../../planning/tickets/service";
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { json } from "../../platform/server/http";
import { createScopedMcpHandler } from "../../platform/server/mcp-http";
import { reportFailure } from "../../platform/server/failure-log";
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
  delivery?: Pick<ReturnType<typeof createDeliveryController>, "view" | "getLifecycle">;
  review?: Pick<ReturnType<typeof createVisualReviewController>, "get">;
  setup?: {
    scanAdoption(paths: readonly string[]): unknown;
    validateFiles(files: readonly { path: string; content: string }[]): unknown;
    listRepoPaths?: (userID: string, projectID: string) => Promise<string[]>;
    buildWorkspaceWorkImage?: (
      userID: string,
      projectID: string,
      input: { workspaceID?: string | undefined; dockerfilePath?: string | undefined },
      signal?: AbortSignal,
    ) => Promise<unknown>;
    webSearch?: (query: string, numResults?: number, userID?: string) => Promise<unknown>;
    resolveImageDigest?: (imageRef: string, userID?: string) => Promise<unknown>;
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
const act = <A extends string, S extends z.ZodRawShape>(action: A, shape: S) =>
  z.strictObject({ action: z.literal(action), ...shape });

const INSTRUCTIONS =
  "Kabiro is a Software Factory owning Projects, Tickets & Requirements, Wiki, Substrate Workspaces, System Topology, Verification, Review, and immutable Releases. Start with projects({ action: 'overview', projectID }) for a 1-call snapshot of active Tickets, Wiki, Workspaces, Releases, and Incidents. For coding and interactive shells inside a Workspace, use native OpenSSH via workspace({ action: 'ssh', workspaceID }). To adopt an existing repository onto Kabiro (ActorTemplate, Verification, GitOps IaC/CI), use setup({ action: 'scan', projectID }) and setup({ action: 'validate', files }). Respect Kabiro authority: never invent credentials, author production IaC and CI/CD workflows cleanly in Git (GitOps handover), and keep requirement drafts explicit.";

const startSchema = (action: "start" | "resume") =>
  act(action, { projectID: id.optional(), workspaceID: id.optional() }).refine(
    (v) => Boolean(v.workspaceID) !== Boolean(v.projectID),
    "Provide exactly one of workspaceID or projectID",
  );

const schemas = {
  projects: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("list").default("list") }),
    act("overview", { projectID: id }),
  ]),
  wiki: z.discriminatedUnion("action", [
    act("list", { projectID: id, limit: lim(30) }),
    act("read", { projectID: id, pageID: id.optional(), slug: str(200).optional() }).refine(
      (v) => v.pageID || v.slug,
      "Provide pageID or slug to read a Wiki page",
    ),
    act("search", { projectID: id, query: str(200), limit: lim(30) }),
    act("create", {
      projectID: id,
      title: str(200),
      body: z.string().max(120_000).default(""),
      parentID: id.nullable().optional(),
    }),
    act("update", {
      pageID: id,
      expectedVersion: z.number().int().positive(),
      title: str(200),
      body: z.string().max(120_000),
    }),
  ]),
  ticket: z.discriminatedUnion("action", [
    act("list", { projectID: id, state: ticketState.optional(), limit: lim() }),
    act("get", { ticketID: id }),
    act("create", {
      projectID: id,
      title: str(200),
      description: z.string().max(10_000).default(""),
      state: ticketState.optional(),
    }),
    act("saveRequirements", {
      ticketID: id,
      title: str(200).optional(),
      description: z.string().max(10_000).optional(),
      summary: z.string().max(10_000).optional(),
      acceptanceCriteria: z.array(z.string().max(2_000)).max(100).optional(),
      nonGoals: z.array(z.string().max(2_000)).max(100).optional(),
      expectedVersion: z.number().int().positive().optional(),
    }),
    act("implement", { ticketID: id, codingReasoning: codingReasoningInput.optional() }),
  ]),
  system: z.strictObject({
    action: z.enum(["topology", "incidents"]).default("topology"),
    projectID: id,
  }),
  releases: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("list").default("list"), projectID: id }),
    act("publish", { projectID: id, release: publishRelease }),
  ]),
  conversations: z.discriminatedUnion("action", [
    z.strictObject({
      action: z.literal("list").default("list"),
      projectID: id,
      limit: lim(20, 50),
    }),
    act("read", { projectID: id, conversationID: id, limit: lim(20, 50) }),
  ]),
  setup: z.discriminatedUnion("action", [
    act("scan", { projectID: id, paths: z.array(z.string().max(500)).max(5_000).optional() }),
    act("validate", {
      files: z
        .array(
          z.strictObject({ path: z.string().min(1).max(500), content: z.string().max(64_000) }),
        )
        .min(1)
        .max(10),
    }),
    act("build_work_image", {
      projectID: id,
      workspaceID: id.optional(),
      dockerfilePath: z.string().trim().min(1).max(240).optional(),
    }),
    act("web_search", {
      projectID: id.optional(),
      query: z.string().trim().min(1).max(300),
      numResults: z.number().int().min(1).max(8).optional(),
    }),
    act("resolve_image_digest", {
      projectID: id.optional(),
      imageRef: z.string().trim().min(1).max(240),
    }),
  ]),
  workspace: z.discriminatedUnion("action", [
    act("list", { projectID: id, limit: lim() }),
    act("open", {
      workspaceID: id.optional(),
      changeID: id.optional(),
      projectID: id.optional(),
    }).refine(
      (v) => Boolean(v.workspaceID || v.changeID || v.projectID),
      "Provide workspaceID, changeID, or projectID",
    ),
    act("ssh", { workspaceID: id }),
    startSchema("start"),
    startSchema("resume"),
    act("pause", { workspaceID: id }),
  ]),
  delivery: z.discriminatedUnion("action", [
    act("status", { changeID: id }),
    act("submit", {
      workspaceID: id,
      requestID: id.optional(),
      expectedHead: sha,
      expectedRemoteHead: sha,
      message: str(240),
    }),
  ]),
};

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
  if (status === "UNAUTHORIZED" || status === 401) {
    return { code: "forbidden", message: "MCP authentication expired or revoked" };
  }
  reportFailure("MCP tool execution failed")(cause);
  return {
    code: "unavailable",
    message:
      "Kabiro could not confirm this operation. Observe its existing identity; do not replay it.",
  };
}

const unwrapDefault = (field: z.ZodType): z.ZodType =>
  field instanceof z.ZodDefault ? unwrapDefault(field.unwrap() as z.ZodType) : field;

const literalAction = (field: unknown): string | undefined => {
  const inner = field instanceof z.ZodType ? unwrapDefault(field) : field;
  return inner instanceof z.ZodLiteral && typeof inner.value === "string" ? inner.value : undefined;
};

function flattenMcpSchema(schema: z.ZodType): z.ZodObject<z.ZodRawShape> {
  if (schema instanceof z.ZodObject) return schema as z.ZodObject<z.ZodRawShape>;
  if (!(schema instanceof z.ZodDiscriminatedUnion)) return z.looseObject({});
  const actions: string[] = [];
  const shape: Record<string, z.ZodType> = {};
  for (const option of schema.options as readonly z.ZodType[]) {
    if (!(option instanceof z.ZodObject)) continue;
    for (const [k, field] of Object.entries(option.shape as Record<string, z.ZodType>)) {
      if (k === "action") {
        const name = literalAction(field);
        if (name) actions.push(name);
      } else if (!(k in shape)) shape[k] = unwrapDefault(field).optional();
    }
  }
  if (actions.length) shape["action"] = z.enum(actions as [string, ...string[]]).optional();
  return z.looseObject(shape);
}

/** Consolidated user-authenticated Factory MCP surface backed directly by Kabiro's domain services. */
export function createExternalKabiroMCP(
  services: ExternalMCPServices,
  runtimeActor?: {
    userID: string;
    scopes: readonly string[];
    projectID?: string;
    workspaceID?: string;
  },
) {
  const { database, kabiroAuth, kabiroOrigin, runtimeController, runtimeHub } = services;
  const planning = services.planning ?? createPlanningService(database);
  const db = () => database.db;
  const member = (u: string, p: string) => projectAccessIn(db(), u, p);
  const dev = (u: string, p: string) => projectDevelopmentAuthorityIn(db(), u, p);
  const ticketsSvc = () => svc(services.tickets, "Ticket");
  async function assertRuntimeBoundary(args: unknown) {
    if (!runtimeActor?.projectID || !args || typeof args !== "object") return;
    const input = args as Record<string, unknown>;
    if (input["projectID"] && input["projectID"] !== runtimeActor.projectID)
      throw new CommandError("forbidden", "This MCP connection is scoped to the admitted Project.");
    const targets = [
      [input["ticketID"] ?? input["changeID"], ticket, ticket.id, ticket.projectId],
      [
        input["pageID"] ?? input["parentID"],
        knowledgePage,
        knowledgePage.id,
        knowledgePage.projectId,
      ],
      [input["workspaceID"], workspace, workspace.id, workspace.projectId],
    ] as const;
    for (const [id, table, column, projectColumn] of targets) {
      if (typeof id !== "string") continue;
      const [row] = await database.db
        .select({ projectID: projectColumn })
        .from(table)
        .where(eq(column, id));
      if (row?.projectID !== runtimeActor.projectID)
        throw new CommandError("forbidden", "This item is outside the admitted Project.");
    }
    if (input["workspaceID"] && input["workspaceID"] !== runtimeActor.workspaceID)
      throw new CommandError("forbidden", "Use the admitted Workspace for Coding actions.");
  }

  const listTickets = async (u: string, p: string, limit: number, state?: string) => {
    const b = await planning.getProjectBoard(u, p, { activeLimit: limit, historyLimit: limit });
    return [...b.activeTickets, ...b.historyTickets]
      .filter((r) => !state || r.state === state)
      .toSorted((a, x) => Number(x.updatedAt) - Number(a.updatedAt))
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

  async function saveTicketRequirements(
    i: Extract<z.output<typeof schemas.ticket>, { action: "saveRequirements" }>,
    userID: string,
  ) {
    const cur = await loadActiveTicket(userID, i.ticketID);
    const hasReq =
      i.summary !== undefined || i.acceptanceCriteria !== undefined || i.nonGoals !== undefined;
    return ticketsSvc().save(userID, i.ticketID, {
      expectedVersion: i.expectedVersion ?? cur.ticket.version,
      title: i.title ?? cur.ticket.title,
      description: i.description ?? cur.ticket.description,
      requirement: hasReq
        ? {
            summary: i.summary ?? cur.requirement?.summary ?? "",
            acceptanceCriteria: i.acceptanceCriteria ?? cur.requirement?.acceptanceCriteria ?? [],
            nonGoals: i.nonGoals ?? cur.requirement?.nonGoals ?? [],
          }
        : null,
    });
  }

  async function runProjects(input: z.output<typeof schemas.projects>, call: CallContext) {
    const listed = await planning.listProjects(call.userID);
    if (input.action === "list")
      return {
        projects: listed.projects.filter(
          (p) => !runtimeActor?.projectID || p.id === runtimeActor.projectID,
        ),
      };
    const [auth, project] = [
      await member(call.userID, input.projectID),
      listed.projects.find((x) => x.id === input.projectID),
    ];
    if (!project) throw new CommandError("not-found", "Project not found");
    const [tickets, wikiPages, workspaces, relView, openIncidents] = await Promise.all([
      listTickets(call.userID, input.projectID, 20),
      listWiki(call.userID, input.projectID, 30),
      auth.develop
        ? runtimeController
            .list(input.projectID, call.userID, undefined, { trustedProjectAccess: true })
            .then((list) => list.slice(0, 20))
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
  }

  async function runWiki(input: z.output<typeof schemas.wiki>, call: CallContext) {
    if (input.action === "list")
      return { pages: await listWiki(call.userID, input.projectID, input.limit) };
    if (input.action === "read") {
      const pid =
        input.pageID ??
        (await planning.listKnowledgeOutline(call.userID, input.projectID)).pages.find(
          (p) => p.slug === input.slug,
        )?.id;
      const page = pid ? await planning.getKnowledgePage(call.userID, input.projectID, pid) : null;
      if (!page) throw new CommandError("not-found", "Wiki page not found");
      return { page: { ...page, pageID: page.id } };
    }
    if (input.action === "create") {
      call.requireWorkScope();
      const page = await database.db.transaction((tx) =>
        createKnowledgePageIn(
          tx,
          {
            projectId: input.projectID,
            title: input.title,
            body: input.body,
            ...(input.parentID !== undefined ? { parentId: input.parentID } : {}),
          },
          call.userID,
        ),
      );
      return { page: { ...page, pageID: page.id } };
    }
    if (input.action === "update") {
      call.requireWorkScope();
      const page = await database.db.transaction((tx) =>
        editKnowledgeIn(
          tx,
          input.pageID,
          { expectedVersion: input.expectedVersion, title: input.title, body: input.body },
          call.userID,
        ),
      );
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
  }

  async function runTicket(i: z.output<typeof schemas.ticket>, c: CallContext) {
    if (i.action === "list")
      return { tickets: await listTickets(c.userID, i.projectID, i.limit, i.state) };
    if (i.action === "get") {
      const [d, life] = await Promise.all([
        loadActiveTicket(c.userID, i.ticketID),
        services.delivery?.getLifecycle(i.ticketID) ?? null,
      ]);
      const develop = life ? (await member(c.userID, d.ticket.projectId)).develop : false;
      return {
        ticket: { ...d.ticket, ticketID: d.ticket.id, projectID: d.ticket.projectId },
        requirement: d.requirement,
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
    if (i.action === "saveRequirements") return saveTicketRequirements(i, c.userID);
    if (runtimeActor)
      throw new CommandError(
        "forbidden",
        "Workspace runtimes cannot start Ticket implementation over MCP.",
      );
    return ticketsSvc().implement(c.userID, i.ticketID, {
      ...(i.codingReasoning && { codingReasoning: i.codingReasoning }),
    });
  }

  async function runConversations(
    input: z.output<typeof schemas.conversations>,
    call: CallContext,
  ) {
    const { develop } = await member(call.userID, input.projectID);
    const visible = and(
      eq(ticketConversation.projectId, input.projectID),
      or(isNotNull(ticketConversation.ticketId), eq(ticketConversation.createdBy, call.userID)),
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
  }

  async function assertAdmittedWorkspace(i: z.output<typeof schemas.workspace>) {
    if (runtimeActor?.workspaceID && i.action !== "list") {
      const admitted = runtimeActor.workspaceID;
      if (i.workspaceID !== admitted) {
        // A Project-only target means a Personal Workspace, never the admitted Ticket workspace.
        const [target] =
          i.action === "open" && i.changeID
            ? await db()
                .select({ id: workspace.id })
                .from(workspace)
                .where(and(eq(workspace.id, admitted), eq(workspace.ticketId, i.changeID)))
            : [];
        if (!target || i.workspaceID)
          throw new CommandError("forbidden", "Use the admitted Workspace for Coding actions.");
      }
    }
  }

  async function runWorkspace(i: z.output<typeof schemas.workspace>, c: CallContext) {
    await assertAdmittedWorkspace(i);
    if (i.action === "list") {
      await dev(c.userID, i.projectID);
      return {
        workspaces: (
          await runtimeController.list(i.projectID, c.userID, undefined, {
            trustedProjectAccess: true,
          })
        ).slice(0, i.limit),
      };
    }
    if (i.action === "open") {
      const src = svc(services.workspaceSources, "Workspace source");
      const opened = i.workspaceID
        ? await src.ensure(i.workspaceID, c.userID)
        : i.changeID
          ? await src.ensureChange(i.changeID, c.userID)
          : await src.ensurePersonal(i.projectID as string, c.userID);
      const environmentDrift = await runtimeController
        .detectEnvironmentDrift?.(opened.workspaceID)
        .catch(() => null);
      return {
        ...opened,
        ...(environmentDrift?.drifted ? { environmentDrift } : {}),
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

  const requireSetupProjectID = (inputProjectID: string | undefined, action: string) => {
    const targetProjectID = runtimeActor?.projectID ?? inputProjectID;
    if (!targetProjectID) throw new CommandError("invalid", `projectID is required for ${action}.`);
    return targetProjectID;
  };

  async function runSetup(input: z.output<typeof schemas.setup>, call: CallContext) {
    const setup = svc(services.setup, "Setup");
    if (input.action === "validate") return setup.validateFiles(input.files);
    if (input.action === "web_search") {
      if (!setup.webSearch)
        throw new CommandError("unavailable", "Built-in web search is not enabled.");
      await member(call.userID, requireSetupProjectID(input.projectID, "web_search"));
      return setup.webSearch(input.query, input.numResults, call.userID);
    }
    if (input.action === "resolve_image_digest") {
      if (!setup.resolveImageDigest)
        throw new CommandError("unavailable", "OCI image digest lookup is not configured.");
      await dev(call.userID, requireSetupProjectID(input.projectID, "resolve_image_digest"));
      return setup.resolveImageDigest(input.imageRef, call.userID);
    }
    await dev(call.userID, input.projectID);
    if (input.action === "build_work_image") {
      call.requireWorkScope();
      if (!setup.buildWorkspaceWorkImage)
        throw new CommandError("unavailable", "Work-image building is not configured.");
      return setup.buildWorkspaceWorkImage(call.userID, input.projectID, {
        workspaceID: runtimeActor?.workspaceID ?? input.workspaceID,
        dockerfilePath: input.dockerfilePath,
      });
    }
    const paths = input.paths?.length
      ? input.paths
      : ((await setup.listRepoPaths?.(call.userID, input.projectID)) ?? []);
    return {
      projectID: input.projectID,
      scannedPathCount: paths.length,
      adoption: setup.scanAdoption(paths),
    };
  }

  async function runDelivery(input: z.output<typeof schemas.delivery>, call: CallContext) {
    if (input.action === "submit") {
      call.requireWorkScope();
      if (runtimeActor)
        throw new CommandError(
          "forbidden",
          "Workspace runtimes cannot invoke Delivery submission over MCP.",
        );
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
      services.review?.get(input.changeID, call.userID).catch(() => null),
    ]);
    return {
      change: life,
      delivery: view,
      openReviewThreads: (reviewView?.feedback ?? [])
        .filter((f) => f.state !== "resolved")
        .slice(0, 20),
    };
  }

  const handleMcp = createScopedMcpHandler<CallContext>(
    (call) => {
      if (!call) throw new Error("Missing external MCP call context");
      const server = new McpServer(
        { name: "kabiro", version: "2.0.0" },
        { instructions: INSTRUCTIONS },
      );
      const reg = <O>(
        name: string,
        description: string,
        schema: z.ZodType<O>,
        readOnlyHint: boolean,
        run: (args: O) => Promise<unknown>,
      ) =>
        server.registerTool(
          name,
          { description, inputSchema: flattenMcpSchema(schema), annotations: { readOnlyHint } },
          async (raw) => {
            try {
              const args = schema.parse(raw ?? {});
              await assertRuntimeBoundary(args);
              return {
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify((await run(args)) ?? null),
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
        schemas.projects,
        true,
        (i) => runProjects(i, call),
      );
      reg(
        "wiki",
        "Browse, read, search, create, or update Project Wiki pages. Never wakes compute.",
        schemas.wiki,
        false,
        (i) => runWiki(i, call),
      );
      reg(
        "ticket",
        "List, inspect, create, update requirements on, or approve and start implementation for Project Tickets.",
        schemas.ticket,
        false,
        (i) => runTicket(i, call),
      );
      reg(
        "system",
        "Inspect live System Studio topology or open production incidents.",
        schemas.system,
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
        schemas.releases,
        false,
        async (input) => {
          const releases = svc(services.releases, "Releases");
          if (input.action === "list") return releases.view(call.userID, input.projectID);
          call.requireWorkScope();
          if (runtimeActor)
            throw new CommandError(
              "forbidden",
              "Workspace runtimes cannot publish immutable Releases over MCP.",
            );
          return releases.publish(call.userID, input.projectID, input.release);
        },
      );
      reg(
        "conversations",
        "Read accessible Kabiro Web Orchestrator threads.",
        schemas.conversations,
        true,
        (i) => runConversations(i, call),
      );
      reg(
        "setup",
        "Scan repository paths for adoption, validate .kabiro/* files, or inspect Project setup readiness.",
        schemas.setup,
        true,
        (i) => runSetup(i, call),
      );
      reg(
        "workspace",
        "Manage Substrate Workspaces (list, open, start/resume, pause, or SSH coordinates).",
        schemas.workspace,
        false,
        (i) => runWorkspace(i, call),
      );
      reg(
        "delivery",
        "Inspect Verification, Review findings, and Delivery approvals for a Change, or submit a saved Workspace checkout.",
        schemas.delivery,
        false,
        (i) => runDelivery(i, call),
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
      actor = runtimeActor
        ? { userID: runtimeActor.userID, scopes: [...runtimeActor.scopes] }
        : await kabiroAuth.mcpSession(request);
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
