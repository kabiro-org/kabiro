import { McpServer } from "@modelcontextprotocol/server";
import { and, desc, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import type { KabiroAuth } from "#auth/server";
import type { createDatabase } from "#db/client";
import { reviewFeedback, ticket, ticketConversation, ticketRevision, workspace } from "#db/schema";
import { implementationInput } from "#domain/change";
import { publishRelease, type ReleaseSettingsView } from "#domain/project";
import type { TicketDocumentInput } from "#domain/requirement";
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
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { json } from "../../platform/server/http";
import { createScopedMcpHandler } from "../../platform/server/mcp-http";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { readLatestChangeChecks } from "./sources";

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
  monitoring?: {
    view(
      projectID: string,
      userID: string,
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

type CallContext = { userID: string; scopes: readonly string[]; requireWorkScope: () => void };
type DateLike = Date | string | number | null | undefined;

const iso = (v: DateLike): string | null =>
  v == null
    ? null
    : v instanceof Date
      ? v.toISOString()
      : typeof v === "number"
        ? new Date(v).toISOString()
        : v;
const req = <T>(v: T | null | undefined, msg: string): T => {
  if (v == null || v === "") throw new CommandError("invalid", msg);
  return v;
};
const svc = <T>(v: T | undefined, name: string): T => {
  if (!v) throw new CommandError("unavailable", `${name} service is unavailable`);
  return v;
};
const withAt = <T extends { createdAt: DateLike }>(r: T) => ({ ...r, createdAt: iso(r.createdAt) });
const started = () => or(isNotNull(ticket.branchName), isNotNull(ticket.deliveryState));

const [id, sha] = [z.uuid(), /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/];
const idOpt = id.optional();
const str = (max: number) => z.string().trim().min(1).max(max).optional();
const lim = (def = 50, max = 100) => z.number().int().positive().max(max).default(def);
const [RO, RW] = [{ readOnlyHint: true }, { readOnlyHint: false }] as const;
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
  expectedDocumentId: id.nullable().optional(),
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
  const { database, kabiroAuth, kabiroOrigin, runtimeController, runtimeHub } = services;
  const lifecycle = createWorkspaceLifecycle(database, runtimeController);
  const planning = services.planning ?? createPlanningService(database);
  const db = () => database.db;
  const member = (u: string, p: string) => projectAccessIn(db(), u, p);
  const dev = (u: string, p: string) => projectDevelopmentAuthorityIn(db(), u, p);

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
    services.monitoring
      ? (await services.monitoring.view(p, u)).incidents
          .slice(0, limit)
          .map((i) => ({ ...i, lastSeenAt: iso(i.lastSeenAt) }))
      : [];

  async function loadTicketRow(ticketID: string, onlyStarted = false) {
    const [row] = await db()
      .select({
        id: ticket.id,
        projectId: ticket.projectId,
        title: ticket.title,
        description: ticket.description,
        state: ticket.state,
        version: ticket.version,
        branchName: ticket.branchName,
        baseSha: ticket.baseSha,
        headSha: ticket.headSha,
        prNumber: ticket.prNumber,
        prUrl: ticket.prUrl,
        mergeSha: ticket.mergeSha,
        deliveryState: ticket.deliveryState,
        deliveryError: ticket.deliveryError,
        deliveredAt: ticket.deliveredAt,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
      })
      .from(ticket)
      .where(and(eq(ticket.id, ticketID), onlyStarted ? started() : isNull(ticket.trashedAt)))
      .limit(1);
    if (!row)
      throw new CommandError("not-found", onlyStarted ? "Change not found" : "Ticket not found");
    return row;
  }

  async function getTicketDetail(userID: string, ticketID: string) {
    const row = await loadTicketRow(ticketID);
    const { develop } = await member(userID, row.projectId);
    const hasImpl = row.branchName !== null || row.deliveryState !== null;
    const [revs, [ws]] = await Promise.all([
      db()
        .select({
          id: ticketRevision.id,
          kind: ticketRevision.kind,
          ordinal: ticketRevision.ordinal,
          canonicalContent: ticketRevision.canonicalContent,
          createdAt: ticketRevision.createdAt,
        })
        .from(ticketRevision)
        .where(eq(ticketRevision.ticketId, ticketID))
        .orderBy(desc(ticketRevision.ordinal))
        .limit(20),
      develop && hasImpl
        ? db()
            .select({ id: workspace.id })
            .from(workspace)
            .where(and(eq(workspace.ticketId, ticketID), eq(workspace.kind, "ticket")))
            .limit(1)
        : Promise.resolve([]),
    ]);
    const reqRevs = revs.filter((r) => r.kind === "requirement");
    const design = develop ? revs.find((r) => r.kind === "technical_design") : null;
    const fmt = ({ kind: _, ...r }: (typeof revs)[number]) => withAt(r);
    return {
      ticket: {
        ticketID: row.id,
        projectID: row.projectId,
        title: row.title,
        description: row.description,
        state: row.state,
        version: row.version,
        latestDocumentID: reqRevs[0]?.id ?? null,
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
      },
      requirements: reqRevs.slice(0, 5).map(fmt),
      technicalDesign: design ? fmt(design) : null,
      changes:
        develop && hasImpl
          ? [
              withAt({
                changeID: row.id,
                state: row.deliveryState ?? "building",
                branchName: row.branchName,
                workspaceID: ws?.id ?? null,
                createdAt: row.createdAt,
              }),
            ]
          : [],
    };
  }

  async function saveTicketRequirements(
    userID: string,
    ticketID: string,
    input: z.output<typeof ticketSchema>,
  ) {
    const cur = await getTicketDetail(userID, ticketID);
    const hasReq = [input.summary, input.acceptanceCriteria, input.nonGoals].some(
      (v) => v !== undefined,
    );
    return svc(services.tickets, "Ticket write").save(userID, ticketID, {
      commandId: input.commandId ?? crypto.randomUUID(),
      expectedVersion: input.expectedVersion ?? cur.ticket.version,
      expectedDocumentId:
        input.expectedDocumentId === undefined
          ? cur.ticket.latestDocumentID
          : input.expectedDocumentId,
      requirementRevisionId:
        input.requirementRevisionId === undefined
          ? (cur.requirements[0]?.id ?? null)
          : input.requirementRevisionId,
      title: input.title ?? cur.ticket.title,
      description: input.description ?? cur.ticket.description,
      requirement: hasReq
        ? {
            summary: input.summary ?? "",
            acceptanceCriteria: input.acceptanceCriteria ?? [],
            nonGoals: input.nonGoals ?? [],
          }
        : null,
    });
  }

  async function handleTicket(input: z.output<typeof ticketSchema>, call: CallContext) {
    if (input.action === "list")
      return {
        tickets: (
          await listTickets(
            call.userID,
            req(input.projectID, "projectID is required"),
            input.limit,
            input.state,
          )
        ).map((t) => ({
          ticketID: t.id,
          title: t.title,
          state: t.state,
          version: t.version,
          updatedAt: iso(t.updatedAt),
        })),
      };
    if (input.action === "get")
      return getTicketDetail(call.userID, req(input.ticketID, "ticketID is required"));
    call.requireWorkScope();
    if (input.action === "create") {
      const msg = "projectID and title are required to create a Ticket";
      const c = await planning.createTicket(call.userID, {
        id: crypto.randomUUID(),
        projectId: req(input.projectID, msg),
        title: req(input.title, msg),
        description: input.description ?? "",
        state: input.state === "ready" ? "ready" : "inbox",
      });
      return {
        ticket: {
          ticketID: c.id,
          projectID: c.projectId,
          title: c.title,
          description: c.description,
          state: c.state,
        },
      };
    }
    const ticketID = req(input.ticketID, "ticketID is required");
    if (input.action === "saveRequirements")
      return saveTicketRequirements(call.userID, ticketID, input);
    return svc(services.tickets, "Ticket write").implement(call.userID, ticketID, {
      commandId: input.commandId ?? crypto.randomUUID(),
      revisionId: req(
        input.requirementRevisionId,
        "requirementRevisionId is required to start implementation",
      ),
      ...(input.technicalDesignRevisionId && {
        technicalDesignRevisionId: input.technicalDesignRevisionId,
      }),
      ...(input.codingReasoning && { codingReasoning: input.codingReasoning }),
    });
  }

  async function readWorkspace(input: z.output<typeof workspaceSchema>, userID: string) {
    if (input.action === "list") {
      const pid = req(input.projectID, "projectID is required");
      await dev(userID, pid);
      const rows = await db()
        .select({
          changeID: ticket.id,
          ticketID: ticket.id,
          title: ticket.title,
          state: ticket.deliveryState,
          workspaceID: workspace.id,
        })
        .from(ticket)
        .leftJoin(workspace, and(eq(workspace.ticketId, ticket.id), eq(workspace.kind, "ticket")))
        .where(and(eq(ticket.projectId, pid), isNull(ticket.trashedAt), started()))
        .orderBy(desc(ticket.updatedAt))
        .limit(input.limit);
      return {
        workspaces: rows.map((r) => ({
          ...r,
          state: r.state ?? "building",
          prepared: Boolean(r.workspaceID),
        })),
      };
    }
    if (input.action === "open") {
      const src = svc(services.workspaceSources, "Workspace source");
      const opened = input.workspaceID
        ? await src.ensure(input.workspaceID, userID)
        : input.changeID
          ? await src.ensureChange(input.changeID, userID)
          : input.projectID
            ? await src.ensurePersonal(input.projectID, userID)
            : null;
      if (!opened) throw new CommandError("invalid", "Provide workspaceID, changeID, or projectID");
      const previews = runtimeHub.ready(opened.workspaceID)
        ? runtimeHub.appChannels(opened.workspaceID).map((name) => ({
            name,
            url: appRuntimeOrigin(kabiroOrigin, opened.workspaceID, name),
          }))
        : [];
      return { ...opened, previews };
    }
    const workspaceID = req(input.workspaceID, "workspaceID is required");
    const access = await db().transaction((tx) => workspaceAuthorityIn(tx, workspaceID, userID));
    const ssh = resolvePublicSSHConfig(kabiroOrigin);
    const coords = {
      host: ssh.host,
      port: ssh.port,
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
        (["vscode", "cursor", "zed"] as const).map((i) => [i, workspaceLocalIDEURL(i, coords)]),
      ),
    };
  }

  async function handleWorkspace(input: z.output<typeof workspaceSchema>, call: CallContext) {
    if (input.action === "list" || input.action === "open" || input.action === "ssh")
      return readWorkspace(input, call.userID);
    call.requireWorkScope();
    if (input.action.startsWith("exec")) {
      const cmds = svc(services.workspaceCommands, "Workspace command execution");
      if (input.action === "execRead")
        return cmds.read(call.userID, {
          commandID: req(input.commandID, "commandID is required"),
          stdout: input.stdoutOffset ?? 0,
          stderr: input.stderrOffset ?? 0,
        });
      if (input.action === "execCancel")
        return cmds.cancel(call.userID, req(input.commandID, "commandID is required"));
      const msg = "workspaceID and command are required for exec";
      return cmds.start(call.userID, {
        requestID: input.requestID ?? crypto.randomUUID(),
        workspaceID: req(input.workspaceID, msg),
        command: req(input.command, msg),
        ...(input.cwd && { cwd: input.cwd }),
        env: {},
      });
    }
    const requestID = input.requestID ?? crypto.randomUUID();
    if (input.action === "pause")
      return lifecycle.pause(call.userID, {
        workspaceID: req(input.workspaceID, "workspaceID is required"),
        requestID,
      });
    if (Boolean(input.workspaceID) === Boolean(input.projectID))
      throw new CommandError("invalid", "Provide exactly one of workspaceID or projectID");
    return lifecycle.start(
      call.userID,
      input.workspaceID
        ? { workspaceID: input.workspaceID, requestID }
        : { projectID: input.projectID as string, requestID },
    );
  }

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
        annotations: { readOnlyHint: boolean },
        run: (args: z.output<T>) => Promise<unknown>,
      ) =>
        server.registerTool(
          name,
          { description, inputSchema: inputSchema as z.ZodObject, annotations },
          async (args) => {
            try {
              return {
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify((await run(args as z.output<T>)) ?? null),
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
        z.strictObject({ action: z.enum(["list", "overview"]).default("list"), projectID: idOpt }),
        RO,
        async ({ action, projectID }) => {
          const listed = await planning.listProjects(call.userID);
          if (action === "list") return { projects: listed.projects };
          const pid = req(projectID, "projectID is required for overview");
          const auth = await member(call.userID, pid);
          const p = listed.projects.find((x) => x.id === pid);
          if (!p) throw new CommandError("not-found", "Project not found");
          const [tickets, wikiPages, workspaces, relView, openIncidents] = await Promise.all([
            listTickets(call.userID, pid, 20),
            listWiki(call.userID, pid, 30),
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
                      eq(workspace.projectId, pid),
                      inArray(workspace.kind, ["personal", "ticket", "staging"]),
                      or(ne(workspace.kind, "personal"), eq(workspace.ownerUserId, call.userID)),
                    ),
                  )
                  .limit(20)
              : [],
            services.releases?.view(call.userID, pid).catch(() => null),
            listIncidents(call.userID, pid, 10),
          ]);
          return {
            project: {
              id: p.id,
              slug: p.slug,
              name: p.name,
              defaultBranch: p.defaultBranch,
              repositoryUrl: p.repositoryUrl,
            },
            role: { developer: auth.develop, manager: auth.manage },
            tickets: tickets.map((t) => ({
              ticketID: t.id,
              title: t.title,
              state: t.state,
              updatedAt: iso(t.updatedAt),
            })),
            wikiPages: wikiPages.map((w) => ({ pageID: w.id, slug: w.slug, title: w.title })),
            workspaces,
            releases: (relView?.releases ?? []).slice(0, 5).map((r) => ({
              id: r.id,
              version: r.version,
              state: r.state,
              commitSha: r.commitSHA,
              publishedAt: iso(r.publishedAt),
            })),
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
        RO,
        async (input) => {
          if (input.action === "list")
            return {
              pages: (await listWiki(call.userID, input.projectID, input.limit)).map((p) => ({
                pageID: p.id,
                slug: p.slug,
                title: p.title,
                updatedAt: iso(p.updatedAt),
              })),
            };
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
            return {
              page: {
                pageID: page.id,
                slug: page.slug,
                title: page.title,
                version: page.version,
                body: page.currentRevision?.body ?? "",
                updatedAt: iso(page.updatedAt),
              },
            };
          }
          const [hits, outline] = await Promise.all([
            searchResearch(
              database,
              input.projectID,
              call.userID,
              req(input.query, "query is required for wiki search"),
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
              updatedAt: iso(byId.get(h.id)?.updatedAt),
            })),
          };
        },
      );
      reg(
        "ticket",
        "List, inspect, create, update requirements on, or approve and start implementation for Project Tickets.",
        ticketSchema,
        RW,
        (input) => handleTicket(input, call),
      );
      reg(
        "system",
        "Inspect live System Studio topology or open production incidents.",
        z.strictObject({
          action: z.enum(["topology", "incidents"]).default("topology"),
          projectID: id,
        }),
        RO,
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
        RW,
        async ({ action, projectID, release }) => {
          const releases = svc(services.releases, "Releases");
          if (action === "list") return releases.view(call.userID, projectID);
          call.requireWorkScope();
          return releases.publish(
            call.userID,
            projectID,
            req(release, "release payload is required"),
          );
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
        RO,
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
              conversations: (
                await base.where(visible).orderBy(desc(ticketConversation.updatedAt)).limit(limit)
              ).map((r) => ({ ...r, updatedAt: iso(r.updatedAt) })),
            };
          const [conv] = await base
            .where(
              and(
                eq(ticketConversation.id, req(conversationID, "conversationID is required")),
                visible,
              ),
            )
            .limit(1);
          if (!conv) throw new CommandError("not-found", "Conversation not found");
          const { updatedAt: _, ...meta } = conv;
          const entries = (await readConversationEntries(database, conv.conversationID))
            .filter((e) => develop || e.payload?.["visibility"] !== "developer")
            .slice(-limit)
            .map(({ id: eid, ordinal, actor, kind, body, createdAt, payload }) => ({
              id: eid,
              ordinal,
              actor,
              kind,
              body,
              createdAt,
              visibility: payload?.["visibility"] === "developer" ? "developer" : "all",
            }));
          return { conversation: meta, entries };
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
        RO,
        async (input) => {
          const setup = svc(services.setup, "Setup");
          if (input.action === "validate") {
            if (!input.files?.length)
              throw new CommandError("invalid", "Provide files to validate");
            return setup.validateFiles(input.files);
          }
          const pid = req(input.projectID, "projectID is required");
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
        RW,
        (input) => handleWorkspace(input, call),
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
        RW,
        async (input) => {
          if (input.action === "submit") {
            call.requireWorkScope();
            const msg =
              "workspaceID, expectedHead, expectedRemoteHead, and message are required for submit";
            return svc(services.workspaceSubmission, "Workspace submission").submit(
              call.userID,
              workspaceSubmissionInput.parse({
                workspaceID: req(input.workspaceID, msg),
                requestID: input.requestID ?? crypto.randomUUID(),
                expectedHead: req(input.expectedHead, msg),
                expectedRemoteHead: req(input.expectedRemoteHead, msg),
                message: req(input.message, msg),
              }),
            );
          }
          const row = await loadTicketRow(
            req(input.changeID, "changeID is required for status"),
            true,
          );
          await member(call.userID, row.projectId);
          const [{ latestVerification, latestReview }, openThreads] = await Promise.all([
            readLatestChangeChecks(db(), row.id),
            db()
              .select({
                id: reviewFeedback.id,
                annotation: reviewFeedback.annotation,
                state: reviewFeedback.state,
                createdAt: reviewFeedback.createdAt,
              })
              .from(reviewFeedback)
              .where(and(eq(reviewFeedback.ticketId, row.id), ne(reviewFeedback.state, "resolved")))
              .orderBy(desc(reviewFeedback.createdAt))
              .limit(20),
          ]);
          const done = <T extends { completedAt: Date | null }>(c: T | null) =>
            c ? { ...c, completedAt: iso(c.completedAt) } : null;
          return {
            change: withAt({
              id: row.id,
              projectId: row.projectId,
              branchName: row.branchName,
              baseSha: row.baseSha,
              headSha: row.headSha,
              createdAt: row.createdAt,
              ticketId: row.id,
              state: row.deliveryState ?? "building",
              commitError: row.deliveryError,
            }),
            latestCommit: row.headSha
              ? {
                  id: row.id,
                  source: "agent",
                  state: row.deliveryError ? "failed" : "succeeded",
                  commitSha: row.headSha,
                }
              : null,
            verification: done(latestVerification),
            review: done(latestReview),
            openReviewThreads: openThreads.map(withAt),
            deliveryApproval: row.deliveredAt
              ? {
                  id: row.id,
                  commitSha: row.mergeSha ?? row.headSha,
                  approvedAt: iso(row.deliveredAt),
                }
              : null,
            pullRequest:
              row.prNumber != null || row.prUrl != null
                ? { number: row.prNumber ?? null, url: row.prUrl ?? null }
                : null,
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
