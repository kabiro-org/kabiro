import { McpServer } from "@modelcontextprotocol/server";
import { and, desc, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import type { KabiroAuth } from "#auth/server";
import type { createDatabase } from "#db/client";
import { ticket, ticketConversation, workspace } from "#db/schema";
import { implementationInput } from "#domain/change";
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
  type createWorkspaceCommands,
  createWorkspaceLifecycle,
  type createWorkspaceSourceController,
  type createWorkspaceSubmission,
  resolvePublicSSHConfig,
  workspaceSubmissionInput,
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
  workspaceCommands?: ReturnType<typeof createWorkspaceCommands>;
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

const req = <T>(v: T | null | undefined, msg: string): T => {
  if (v == null || v === "") throw new CommandError("invalid", msg);
  return v;
};
const reqField = <T>(v: T | null | undefined, field: string) => req(v, `${field} is required`);
const def = <T>(v: T | undefined, fallback: T) => (v === undefined ? fallback : v);
const svc = <T>(v: T | undefined, name: string): T => {
  if (!v) throw new CommandError("unavailable", `${name} service is unavailable`);
  return v;
};

const [id, sha] = [z.uuid(), /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/];
const idOpt = id.optional();
const str = (max: number) => z.string().trim().min(1).max(max).optional();
const lim = (d = 50, max = 100) => z.number().int().positive().max(max).default(d);
const WS_READ = new Set(["list", "open", "ssh"]);
const INSTRUCTIONS =
  "Kabiro is a Software Factory owning Projects, Tickets & Requirements, Wiki, Substrate Workspaces, System Topology, Verification, Review, and immutable Releases. Start with projects({ action: 'overview', projectID }) for a 1-call snapshot of active Tickets, Wiki, Workspaces, Releases, and Incidents. For coding and interactive shells inside a Workspace, use native OpenSSH via workspace({ action: 'ssh', workspaceID }) — or workspace({ action: 'exec' | 'execRead' | 'execCancel' }) for headless commands. To adopt an existing repository onto Kabiro (ActorTemplate, Verification, GitOps IaC/CI), use setup({ action: 'scan', projectID }) and setup({ action: 'validate', files }). Respect Kabiro authority: never invent credentials, author production IaC and CI/CD workflows cleanly in Git (GitOps handover), and keep requirement drafts explicit.";

const ticketSchema = z.strictObject({
  action: z.enum(["list", "get", "create", "saveRequirements", "implement"]),
  projectID: idOpt,
  ticketID: idOpt,
  state: z.enum(["inbox", "backlog", "ready", "in-progress", "cancelled", "done"]).optional(),
  title: str(200),
  description: z.string().max(10_000).optional(),
  summary: z.string().max(10_000).optional(),
  acceptanceCriteria: z.array(z.string().max(2_000)).max(100).optional(),
  nonGoals: z.array(z.string().max(2_000)).max(100).optional(),
  expectedVersion: z.number().int().positive().optional(),
  requirementRevisionId: id.nullable().optional(),
  technicalDesignRevisionId: idOpt,
  codingReasoning: implementationInput.shape.codingReasoning,
  commandId: idOpt,
  limit: lim(),
});
const workspaceSchema = z.strictObject({
  action: z.enum([
    "list",
    "open",
    "start",
    "pause",
    "resume",
    "ssh",
    "exec",
    "execRead",
    "execCancel",
  ]),
  projectID: idOpt,
  changeID: idOpt,
  workspaceID: idOpt,
  requestID: idOpt,
  commandID: idOpt,
  command: z.string().min(1).max(8_000).optional(),
  cwd: z.string().max(1_024).optional(),
  stdoutOffset: z.number().int().nonnegative().optional(),
  stderrOffset: z.number().int().nonnegative().optional(),
  limit: lim(),
});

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
  const lifecycle = createWorkspaceLifecycle(database, runtimeController);
  const planning = services.planning ?? createPlanningService(database);
  const db = () => database.db;
  const member = (u: string, p: string) => projectAccessIn(db(), u, p);
  const dev = (u: string, p: string) => projectDevelopmentAuthorityIn(db(), u, p);
  const ticketsSvc = () => svc(services.tickets, "Ticket");
  const cmdsSvc = () => svc(services.workspaceCommands, "Workspace command execution");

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

  type TicketIn = z.output<typeof ticketSchema>;
  type WsIn = z.output<typeof workspaceSchema>;
  const ticketActions: Record<
    TicketIn["action"],
    (i: TicketIn, c: CallContext) => Promise<unknown>
  > = {
    list: async (i, c) => ({
      tickets: await listTickets(c.userID, reqField(i.projectID, "projectID"), i.limit, i.state),
    }),
    get: async (i, c) => {
      const tid = reqField(i.ticketID, "ticketID");
      const [d, life] = await Promise.all([
        loadActiveTicket(c.userID, tid),
        services.delivery?.getLifecycle(tid) ?? null,
      ]);
      const develop = life ? (await member(c.userID, d.ticket.projectId)).develop : false;
      return {
        ticket: {
          ...d.ticket,
          ticketID: d.ticket.id,
          projectID: d.ticket.projectId,
          latestDocumentID: d.documentRevisions[0]?.id ?? null,
        },
        requirements: d.documentRevisions.slice(0, 5),
        technicalDesign: d.technicalDesigns?.[0] ?? null,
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
    },
    create: async (i, c) => {
      const msg = "projectID and title are required to create a Ticket";
      const created = await planning.createTicket(c.userID, {
        id: crypto.randomUUID(),
        projectId: req(i.projectID, msg),
        title: req(i.title, msg),
        description: i.description ?? "",
        state: i.state === "ready" ? "ready" : "inbox",
      });
      return { ticket: { ...created, ticketID: created.id, projectID: created.projectId } };
    },
    saveRequirements: async (i, c) => {
      const tid = reqField(i.ticketID, "ticketID");
      const cur = await loadActiveTicket(c.userID, tid);
      const latestId = cur.documentRevisions[0]?.id ?? null;
      return ticketsSvc().save(c.userID, tid, {
        commandId: i.commandId ?? crypto.randomUUID(),
        expectedVersion: i.expectedVersion ?? cur.ticket.version,
        requirementRevisionId: def(i.requirementRevisionId, latestId),
        title: i.title ?? cur.ticket.title,
        description: i.description ?? cur.ticket.description,
        requirement:
          i.summary !== undefined || i.acceptanceCriteria !== undefined || i.nonGoals !== undefined
            ? {
                summary: i.summary ?? "",
                acceptanceCriteria: i.acceptanceCriteria ?? [],
                nonGoals: i.nonGoals ?? [],
              }
            : null,
      });
    },
    implement: (i, c) =>
      ticketsSvc().implement(c.userID, reqField(i.ticketID, "ticketID"), {
        commandId: i.commandId ?? crypto.randomUUID(),
        revisionId: reqField(i.requirementRevisionId, "requirementRevisionId"),
        ...(i.technicalDesignRevisionId && {
          technicalDesignRevisionId: i.technicalDesignRevisionId,
        }),
        ...(i.codingReasoning && { codingReasoning: i.codingReasoning }),
      }),
  };

  const startWorkspace = (i: WsIn, c: CallContext) => {
    if (Boolean(i.workspaceID) === Boolean(i.projectID))
      throw new CommandError("invalid", "Provide exactly one of workspaceID or projectID");
    const requestID = i.requestID ?? crypto.randomUUID();
    return lifecycle.start(
      c.userID,
      i.workspaceID
        ? { workspaceID: i.workspaceID, requestID }
        : { projectID: i.projectID as string, requestID },
    );
  };

  const workspaceActions: Record<WsIn["action"], (i: WsIn, c: CallContext) => Promise<unknown>> = {
    list: async (i, c) => {
      const pid = reqField(i.projectID, "projectID");
      await dev(c.userID, pid);
      return {
        workspaces: (await svc(services.delivery, "Delivery").listLifecycle(pid)).slice(0, i.limit),
      };
    },
    open: async (i, c) => {
      const src = svc(services.workspaceSources, "Workspace source");
      const opened = i.workspaceID
        ? await src.ensure(i.workspaceID, c.userID)
        : i.changeID
          ? await src.ensureChange(i.changeID, c.userID)
          : i.projectID
            ? await src.ensurePersonal(i.projectID, c.userID)
            : null;
      if (!opened) throw new CommandError("invalid", "Provide workspaceID, changeID, or projectID");
      return {
        ...opened,
        previews: runtimeHub.ready(opened.workspaceID)
          ? runtimeHub.appChannels(opened.workspaceID).map((name) => ({
              name,
              url: appRuntimeOrigin(kabiroOrigin, opened.workspaceID, name),
            }))
          : [],
      };
    },
    ssh: async (i, c) => {
      const workspaceID = reqField(i.workspaceID, "workspaceID");
      const access = await db().transaction((tx) =>
        workspaceAuthorityIn(tx, workspaceID, c.userID),
      );
      const ssh = resolvePublicSSHConfig(kabiroOrigin);
      const coords = {
        ...ssh,
        workspaceID,
        remoteFolder: DEFAULT_NATIVE_WORKSPACE_FOLDER,
      };
      return {
        workspaceID,
        kind: access.kind,
        canConnect: true,
        sshEnabled: ssh.enabled,
        sshHost: ssh.host,
        sshPort: ssh.port,
        sshUser: workspaceSSHUsername(workspaceID),
        workspaceFolder: DEFAULT_NATIVE_WORKSPACE_FOLDER,
        sshHostAlias: workspaceSSHHostAlias(workspaceID),
        sshCommand: workspaceSSHCommand(coords),
        sshConfigSnippet: workspaceSSHConfigBlock(coords),
        ideUrls: Object.fromEntries(
          (["vscode", "cursor", "zed"] as const).map((k) => [k, workspaceLocalIDEURL(k, coords)]),
        ),
      };
    },
    start: startWorkspace,
    resume: startWorkspace,
    pause: (i, c) =>
      lifecycle.pause(c.userID, {
        workspaceID: reqField(i.workspaceID, "workspaceID"),
        requestID: i.requestID ?? crypto.randomUUID(),
      }),
    exec: (i, c) =>
      cmdsSvc().start(c.userID, {
        requestID: i.requestID ?? crypto.randomUUID(),
        workspaceID: reqField(i.workspaceID, "workspaceID"),
        command: reqField(i.command, "command"),
        ...(i.cwd && { cwd: i.cwd }),
        env: {},
      }),
    execRead: (i, c) =>
      cmdsSvc().read(c.userID, {
        commandID: reqField(i.commandID, "commandID"),
        stdout: i.stdoutOffset ?? 0,
        stderr: i.stderrOffset ?? 0,
      }),
    execCancel: (i, c) => cmdsSvc().cancel(c.userID, reqField(i.commandID, "commandID")),
  };

  const listProjectWorkspaces = (pid: string, userID: string) =>
    db()
      .select({ workspaceID: workspace.id, kind: workspace.kind, changeID: workspace.ticketId })
      .from(workspace)
      .where(
        and(
          eq(workspace.projectId, pid),
          inArray(workspace.kind, ["personal", "ticket", "staging"]),
          or(ne(workspace.kind, "personal"), eq(workspace.ownerUserId, userID)),
        ),
      )
      .limit(20);

  const handleMcp = createScopedMcpHandler<CallContext>(
    (call) => {
      if (!call) throw new Error("Missing external MCP call context");
      const server = new McpServer(
        { name: "kabiro", version: "2.0.0" },
        { instructions: INSTRUCTIONS },
      );
      const reg = <T extends z.ZodObject>(
        name: string,
        description: string,
        inputSchema: T,
        readOnlyHint: boolean,
        run: (args: z.output<T>) => Promise<unknown>,
      ) =>
        server.registerTool(
          name,
          { description, inputSchema: inputSchema as z.ZodObject, annotations: { readOnlyHint } },
          async (args) => {
            try {
              const text = JSON.stringify((await run(args as z.output<T>)) ?? null);
              return { content: [{ type: "text" as const, text }] };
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
        z.strictObject({ action: z.enum(["list", "overview"]).default("list"), projectID: idOpt }),
        true,
        async ({ action, projectID }) => {
          const listed = await planning.listProjects(call.userID);
          if (action === "list") return { projects: listed.projects };
          const pid = reqField(projectID, "projectID");
          const [auth, project] = [
            await member(call.userID, pid),
            listed.projects.find((x) => x.id === pid),
          ];
          if (!project) throw new CommandError("not-found", "Project not found");
          const [tickets, wikiPages, workspaces, relView, openIncidents] = await Promise.all([
            listTickets(call.userID, pid, 20),
            listWiki(call.userID, pid, 30),
            auth.develop ? listProjectWorkspaces(pid, call.userID) : [],
            services.releases?.view(call.userID, pid).catch(() => null),
            listIncidents(call.userID, pid, 10),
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
        z.strictObject({
          action: z.enum(["list", "read", "search"]),
          projectID: id,
          pageID: idOpt,
          slug: str(200),
          query: str(200),
          limit: lim(30),
        }),
        true,
        async (input) => {
          if (input.action === "list")
            return { pages: await listWiki(call.userID, input.projectID, input.limit) };
          if (input.action === "read") {
            if (!input.pageID && !input.slug)
              throw new CommandError("invalid", "Provide pageID or slug to read a Wiki page");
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
            searchResearch(
              database,
              input.projectID,
              call.userID,
              reqField(input.query, "query"),
              "knowledge",
            ),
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
        (i) => {
          if (i.action !== "list" && i.action !== "get") call.requireWorkScope();
          return ticketActions[i.action](i, call);
        },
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
        z.strictObject({
          action: z.enum(["list", "publish"]).default("list"),
          projectID: id,
          release: publishRelease.optional(),
        }),
        false,
        async ({ action, projectID, release }) => {
          const releases = svc(services.releases, "Releases");
          if (action === "list") return releases.view(call.userID, projectID);
          call.requireWorkScope();
          return releases.publish(call.userID, projectID, reqField(release, "release payload"));
        },
      );
      reg(
        "conversations",
        "Read accessible Kabiro Web Orchestrator threads.",
        z.strictObject({
          action: z.enum(["list", "read"]).default("list"),
          projectID: id,
          conversationID: idOpt,
          limit: lim(20, 50),
        }),
        true,
        async ({ action, projectID, conversationID, limit }) => {
          const { develop } = await member(call.userID, projectID);
          const visible = and(
            eq(ticketConversation.projectId, projectID),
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
              space: ticketConversation.space,
              mode: ticketConversation.mode,
              updatedAt: ticketConversation.updatedAt,
            })
            .from(ticketConversation)
            .leftJoin(ticket, eq(ticket.id, ticketConversation.ticketId));
          if (action === "list")
            return {
              conversations: await base
                .where(visible)
                .orderBy(desc(ticketConversation.updatedAt))
                .limit(limit),
            };
          const [conv] = await base
            .where(
              and(eq(ticketConversation.id, reqField(conversationID, "conversationID")), visible),
            )
            .limit(1);
          if (!conv) throw new CommandError("not-found", "Conversation not found");
          return {
            conversation: conv,
            entries: (await readConversationEntries(database, conv.conversationID))
              .filter((e) => develop || e.payload?.["visibility"] !== "developer")
              .slice(-limit),
          };
        },
      );
      reg(
        "setup",
        "Scan repository paths for adoption, validate .kabiro/* files, or inspect Project setup readiness.",
        z.strictObject({
          action: z.enum(["scan", "validate", "readiness"]),
          projectID: idOpt,
          paths: z.array(z.string().max(500)).max(5_000).optional(),
          files: z
            .array(
              z.strictObject({ path: z.string().min(1).max(500), content: z.string().max(64_000) }),
            )
            .max(10)
            .optional(),
        }),
        true,
        async (input) => {
          const setup = svc(services.setup, "Setup");
          if (input.action === "validate") {
            if (!input.files?.length)
              throw new CommandError("invalid", "Provide files to validate");
            return setup.validateFiles(input.files);
          }
          const pid = reqField(input.projectID, "projectID");
          if (input.action === "readiness") {
            await member(call.userID, pid);
            return setup.readiness(call.userID, pid);
          }
          await dev(call.userID, pid);
          const paths = input.paths?.length
            ? input.paths
            : ((await setup.listRepoPaths?.(call.userID, pid)) ?? []);
          return {
            projectID: pid,
            scannedPathCount: paths.length,
            adoption: setup.scanAdoption(paths),
          };
        },
      );
      reg(
        "workspace",
        "Manage Substrate Workspaces (list, open, start/resume, pause, SSH coordinates, or bounded headless commands).",
        workspaceSchema,
        false,
        (i) => {
          if (!WS_READ.has(i.action)) call.requireWorkScope();
          return workspaceActions[i.action](i, call);
        },
      );
      reg(
        "delivery",
        "Inspect Verification, Review findings, and Delivery approvals for a Change, or submit a saved Workspace checkout.",
        z.strictObject({
          action: z.enum(["status", "submit"]),
          changeID: idOpt,
          workspaceID: idOpt,
          requestID: idOpt,
          expectedHead: z.string().regex(sha).optional(),
          expectedRemoteHead: z.string().regex(sha).optional(),
          message: str(240),
        }),
        false,
        async (input) => {
          if (input.action === "submit") {
            call.requireWorkScope();
            return svc(services.workspaceSubmission, "Workspace submission").submit(
              call.userID,
              workspaceSubmissionInput.parse({
                workspaceID: reqField(input.workspaceID, "workspaceID"),
                requestID: input.requestID ?? crypto.randomUUID(),
                expectedHead: reqField(input.expectedHead, "expectedHead"),
                expectedRemoteHead: reqField(input.expectedRemoteHead, "expectedRemoteHead"),
                message: reqField(input.message, "message"),
              }),
            );
          }
          const changeID = reqField(input.changeID, "changeID");
          const delivery = svc(services.delivery, "Delivery");
          const [view, life, reviewView] = await Promise.all([
            delivery.view(call.userID, changeID),
            delivery.getLifecycle(changeID),
            services.review?.get(call.userID, changeID).catch(() => null),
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
