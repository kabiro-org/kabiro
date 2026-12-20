import { and, desc, eq, isNotNull, isNull, ne, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import {
  change,
  developmentWorkspace,
  reviewFeedback,
  runtimeAttempt,
  ticket,
  ticketConversation,
  ticketRevision,
} from "#db/schema";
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
import {
  type createWorkspaceLifecycle,
  resolvePublicSSHConfig,
  workspaceSubmissionInput,
} from "../../coding/workspace/api";
import { createPlanningService } from "../../planning/board/service";
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import type { ExternalToolContext } from "./external";
import { readLatestChangeChecks } from "./sources";

const iso = (v: Date | string | number | null | undefined): string | null =>
  v == null
    ? null
    : typeof v === "number"
      ? new Date(v).toISOString()
      : v instanceof Date
        ? v.toISOString()
        : v;

function requireArg<T>(value: T | null | undefined, message: string): T {
  if (value == null || value === "") throw new CommandError("invalid", message);
  return value;
}

function requireService<T>(service: T | undefined, name: string): T {
  if (!service) throw new CommandError("unavailable", `${name} service is unavailable`);
  return service;
}

const shaRegex = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const ticketToolInput = z.strictObject({
  action: z.enum(["list", "get", "create", "saveRequirements", "implement"]),
  projectID: z.uuid().optional(),
  ticketID: z.uuid().optional(),
  state: z.enum(["inbox", "backlog", "ready", "in-progress", "cancelled", "done"]).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(10_000).optional(),
  summary: z.string().max(10_000).optional(),
  acceptanceCriteria: z.array(z.string().max(2_000)).max(100).optional(),
  nonGoals: z.array(z.string().max(2_000)).max(100).optional(),
  expectedVersion: z.number().int().positive().optional(),
  expectedDocumentId: z.uuid().nullable().optional(),
  requirementRevisionId: z.uuid().nullable().optional(),
  technicalDesignRevisionId: z.uuid().optional(),
  codingReasoning: implementationInput.shape.codingReasoning,
  commandId: z.uuid().optional(),
  limit: z.number().int().positive().max(100).default(50),
});
const workspaceToolInput = z.strictObject({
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
  projectID: z.uuid().optional(),
  changeID: z.uuid().optional(),
  workspaceID: z.uuid().optional(),
  requestID: z.uuid().optional(),
  commandID: z.uuid().optional(),
  command: z.string().min(1).max(8_000).optional(),
  cwd: z.string().max(1_024).optional(),
  stdoutOffset: z.number().int().nonnegative().optional(),
  stderrOffset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(100).default(50),
});

export function registerExternalTools(
  { services, tool }: ExternalToolContext,
  lifecycle: ReturnType<typeof createWorkspaceLifecycle>,
) {
  const { database, kabiroOrigin, runtimeHub } = services;
  const planning = services.planning ?? createPlanningService(database);
  const db = () => database.db;
  const requireMember = (userID: string, projectID: string) =>
    projectAccessIn(database.db, userID, projectID);
  const requireDev = (userID: string, projectID: string) =>
    projectDevelopmentAuthorityIn(database.db, userID, projectID);

  const listProjectTickets = async (
    userID: string,
    projectID: string,
    limit: number,
    state?: z.output<typeof ticketToolInput>["state"],
  ) => {
    const board = await planning.getProjectBoard(userID, projectID, {
      activeLimit: limit,
      historyLimit: limit,
    });
    return [...board.activeTickets, ...board.historyTickets]
      .filter((r) => !state || r.state === state)
      .toSorted((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
      .slice(0, limit);
  };
  const listWikiOutline = async (userID: string, projectID: string, limit: number) =>
    (await planning.listKnowledgeOutline(userID, projectID)).pages
      .toSorted((a, b) => a.title.localeCompare(b.title))
      .slice(0, limit);
  const listIncidents = async (userID: string, projectID: string, limit: number) =>
    services.monitoring
      ? (await services.monitoring.view(projectID, userID)).incidents
          .slice(0, limit)
          .map((i) => ({ ...i, lastSeenAt: iso(i.lastSeenAt) }))
      : [];

  async function getTicketDetail(userID: string, ticketID: string) {
    const conn = db();
    const [row] = await conn
      .select({
        id: ticket.id,
        projectId: ticket.projectId,
        title: ticket.title,
        description: ticket.description,
        state: ticket.state,
        version: ticket.version,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
      })
      .from(ticket)
      .where(and(eq(ticket.id, ticketID), isNull(ticket.trashedAt)))
      .limit(1);
    if (!row) throw new CommandError("not-found", "Ticket not found");
    const { develop } = await requireMember(userID, row.projectId);
    const [allRevisions, changes] = await Promise.all([
      conn
        .select({
          id: ticketRevision.id,
          kind: ticketRevision.kind,
          ordinal: ticketRevision.ordinal,
          canonicalContent: ticketRevision.canonicalContent,
          createdAt: ticketRevision.createdAt,
        })
        .from(ticketRevision)
        .where(eq(ticketRevision.ticketId, row.id))
        .orderBy(desc(ticketRevision.ordinal))
        .limit(20),
      develop
        ? conn
            .select({
              changeID: change.id,
              state: change.state,
              branchName: change.branchName,
              workspaceID: developmentWorkspace.id,
              createdAt: change.createdAt,
            })
            .from(change)
            .leftJoin(developmentWorkspace, eq(developmentWorkspace.changeId, change.id))
            .where(eq(change.ticketId, row.id))
            .orderBy(desc(change.createdAt))
            .limit(5)
        : [],
    ]);
    const latestDoc = allRevisions.find((r) => r.kind === "requirement" || r.kind === "document");
    const latestDesign = develop ? allRevisions.find((r) => r.kind === "technical_design") : null;
    return {
      ticket: {
        ticketID: row.id,
        projectID: row.projectId,
        title: row.title,
        description: row.description,
        state: row.state,
        version: row.version,
        latestDocumentID: latestDoc?.id ?? null,
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
      },
      requirements: allRevisions
        .filter((r) => r.kind === "requirement")
        .slice(0, 5)
        .map(({ kind: _k, ...r }) => ({ ...r, createdAt: iso(r.createdAt) })),
      technicalDesign: latestDesign
        ? {
            id: latestDesign.id,
            ordinal: latestDesign.ordinal,
            canonicalContent: latestDesign.canonicalContent,
            createdAt: iso(latestDesign.createdAt),
          }
        : null,
      changes: changes.map((c) => ({ ...c, createdAt: iso(c.createdAt) })),
    };
  }

  tool(
    "projects",
    "List accessible Kabiro Projects or get a 1-call Project overview (Tickets, Wiki index, Workspaces, Releases, open Incidents) without starting compute or inference.",
    z.strictObject({
      action: z.enum(["list", "overview"]).default("list"),
      projectID: z.uuid().optional(),
    }),
    { readOnlyHint: true },
    async (input, call) => {
      if (input.action === "list")
        return { projects: (await planning.listProjects(call.userID)).projects };
      const projectID = requireArg(input.projectID, "projectID is required for overview");
      const authority = await requireMember(call.userID, projectID);
      const [listed, tickets, wikiPages, workspaces, relView, openIncidents] = await Promise.all([
        planning.listProjects(call.userID),
        listProjectTickets(call.userID, projectID, 20),
        listWikiOutline(call.userID, projectID, 30),
        authority.develop
          ? db()
              .select({
                workspaceID: developmentWorkspace.id,
                kind: developmentWorkspace.kind,
                changeID: developmentWorkspace.changeId,
              })
              .from(developmentWorkspace)
              .where(
                and(
                  eq(developmentWorkspace.projectId, projectID),
                  or(
                    ne(developmentWorkspace.kind, "personal"),
                    eq(developmentWorkspace.ownerUserId, call.userID),
                  ),
                ),
              )
              .limit(20)
          : [],
        services.releases?.view(call.userID, projectID).catch(() => null),
        listIncidents(call.userID, projectID, 10),
      ]);
      const proj = listed.projects.find((p) => p.id === projectID);
      if (!proj) throw new CommandError("not-found", "Project not found");
      return {
        project: {
          id: proj.id,
          slug: proj.slug,
          name: proj.name,
          defaultBranch: proj.defaultBranch,
          repositoryUrl: proj.repositoryUrl,
        },
        role: { developer: authority.develop, manager: authority.manage },
        tickets: tickets.map((r) => ({
          ticketID: r.id,
          title: r.title,
          state: r.state,
          updatedAt: iso(r.updatedAt),
        })),
        wikiPages: wikiPages.map((r) => ({ pageID: r.id, slug: r.slug, title: r.title })),
        workspaces,
        releases: (relView?.releases ?? []).slice(0, 5).map((r) => ({
          id: r.id,
          version: r.version,
          commitSha: r.commitSHA,
          state: r.state,
          publishedAt: iso(r.publishedAt),
        })),
        openIncidents,
      };
    },
  );

  tool(
    "wiki",
    "Browse, read, or search Project Wiki pages (architecture, decisions, runbooks). Read-only; never wakes compute.",
    z.strictObject({
      action: z.enum(["list", "read", "search"]),
      projectID: z.uuid(),
      pageID: z.uuid().optional(),
      slug: z.string().trim().min(1).max(200).optional(),
      query: z.string().trim().min(1).max(200).optional(),
      limit: z.number().int().positive().max(100).default(30),
    }),
    { readOnlyHint: true },
    async (input, call) => {
      if (input.action === "list")
        return {
          pages: (await listWikiOutline(call.userID, input.projectID, input.limit)).map((r) => ({
            pageID: r.id,
            slug: r.slug,
            title: r.title,
            updatedAt: iso(r.updatedAt),
          })),
        };
      if (input.action === "read") {
        if (!input.pageID && !input.slug)
          throw new CommandError("invalid", "Provide pageID or slug to read a Wiki page");
        const targetId =
          input.pageID ??
          (await planning.listKnowledgeOutline(call.userID, input.projectID)).pages.find(
            (p) => p.slug === input.slug,
          )?.id;
        const page = targetId
          ? await planning.getKnowledgePage(call.userID, input.projectID, targetId)
          : null;
        if (!page) throw new CommandError("not-found", "Wiki page not found");
        return {
          page: {
            pageID: page.id,
            slug: page.slug,
            title: page.title,
            body: page.currentRevision?.body ?? "",
            version: page.version,
            updatedAt: iso(page.updatedAt),
          },
        };
      }
      const [hits, outline] = await Promise.all([
        searchResearch(
          database,
          input.projectID,
          call.userID,
          requireArg(input.query, "query is required for wiki search"),
          "knowledge",
        ),
        planning.listKnowledgeOutline(call.userID, input.projectID),
      ]);
      const byId = new Map(outline.pages.map((p) => [p.id, p]));
      return {
        results: hits.slice(0, Math.min(input.limit, 25)).map((hit) => {
          const meta = byId.get(hit.id);
          return {
            pageID: hit.id,
            slug: meta?.slug ?? "",
            title: hit.label,
            snippet: hit.excerpt,
            updatedAt: iso(meta?.updatedAt),
          };
        }),
      };
    },
  );

  async function saveTicketRequirements(
    input: z.output<typeof ticketToolInput>,
    userID: string,
    ticketID: string,
    ticketsSvc: NonNullable<typeof services.tickets>,
  ) {
    const current = await getTicketDetail(userID, ticketID);
    const hasReq =
      input.summary !== undefined ||
      input.acceptanceCriteria !== undefined ||
      input.nonGoals !== undefined;
    return ticketsSvc.save(userID, ticketID, {
      commandId: input.commandId ?? crypto.randomUUID(),
      expectedVersion: input.expectedVersion ?? current.ticket.version,
      expectedDocumentId:
        input.expectedDocumentId !== undefined
          ? input.expectedDocumentId
          : current.ticket.latestDocumentID,
      requirementRevisionId:
        input.requirementRevisionId !== undefined
          ? input.requirementRevisionId
          : (current.requirements[0]?.id ?? null),
      title: input.title ?? current.ticket.title,
      description: input.description ?? current.ticket.description,
      requirement: hasReq
        ? {
            summary: input.summary ?? "",
            acceptanceCriteria: input.acceptanceCriteria ?? [],
            nonGoals: input.nonGoals ?? [],
          }
        : null,
    });
  }

  tool(
    "ticket",
    "List, inspect, create, update requirements on, or approve and start implementation for Project Tickets.",
    ticketToolInput,
    { readOnlyHint: false },
    async (input, call) => {
      if (input.action === "list")
        return {
          tickets: (
            await listProjectTickets(
              call.userID,
              requireArg(input.projectID, "projectID is required"),
              input.limit,
              input.state,
            )
          ).map((r) => ({
            ticketID: r.id,
            title: r.title,
            state: r.state,
            version: r.version,
            updatedAt: iso(r.updatedAt),
          })),
        };
      if (input.action === "get")
        return getTicketDetail(call.userID, requireArg(input.ticketID, "ticketID is required"));
      call.requireWorkScope();
      if (input.action === "create") {
        if (!input.projectID || !input.title)
          throw new CommandError("invalid", "projectID and title are required to create a Ticket");
        const created = await planning.createTicket(call.userID, {
          id: crypto.randomUUID(),
          projectId: input.projectID,
          title: input.title,
          description: input.description ?? "",
          state: input.state === "ready" ? "ready" : "inbox",
        });
        return {
          ticket: {
            ticketID: created.id,
            projectID: created.projectId,
            title: created.title,
            description: created.description,
            state: created.state,
          },
        };
      }
      const ticketID = requireArg(input.ticketID, "ticketID is required");
      const ticketsSvc = requireService(services.tickets, "Ticket write");
      if (input.action === "saveRequirements")
        return saveTicketRequirements(input, call.userID, ticketID, ticketsSvc);
      return ticketsSvc.implement(call.userID, ticketID, {
        commandId: input.commandId ?? crypto.randomUUID(),
        revisionId: requireArg(
          input.requirementRevisionId,
          "requirementRevisionId (UUID of the saved requirement revision) is required to start implementation",
        ),
        ...(input.technicalDesignRevisionId
          ? { technicalDesignRevisionId: input.technicalDesignRevisionId }
          : {}),
        ...(input.codingReasoning ? { codingReasoning: input.codingReasoning } : {}),
      });
    },
  );

  tool(
    "system",
    "Inspect live System Studio topology (services, OTLP edges, releases, targets) or open production incidents.",
    z.strictObject({
      action: z.enum(["topology", "incidents"]).default("topology"),
      projectID: z.uuid(),
    }),
    { readOnlyHint: true },
    async (input, call) => {
      await requireMember(call.userID, input.projectID);
      return input.action === "topology"
        ? requireService(services.topology, "System Topology").snapshot(
            call.userID,
            input.projectID,
          )
        : { incidents: await listIncidents(call.userID, input.projectID, 25) };
    },
  );

  tool(
    "releases",
    "List or publish immutable Project Release artifacts.",
    z.strictObject({
      action: z.enum(["list", "publish"]).default("list"),
      projectID: z.uuid(),
      release: publishRelease.optional(),
    }),
    { readOnlyHint: false },
    async (input, call) => {
      const releases = requireService(services.releases, "Releases");
      if (input.action === "list") return releases.view(call.userID, input.projectID);
      call.requireWorkScope();
      return releases.publish(
        call.userID,
        input.projectID,
        requireArg(input.release, "release payload is required"),
      );
    },
  );

  tool(
    "conversations",
    "Read accessible Kabiro Web Orchestrator threads (shared Ticket threads and your own private Project threads) to continue work discussed in the browser.",
    z.strictObject({
      action: z.enum(["list", "read"]).default("list"),
      projectID: z.uuid(),
      conversationID: z.uuid().optional(),
      limit: z.number().int().positive().max(50).default(20),
    }),
    { readOnlyHint: true },
    async (input, call) => {
      const { develop } = await requireMember(call.userID, input.projectID);
      const visibilityScope = and(
        eq(ticketConversation.projectId, input.projectID),
        or(isNotNull(ticketConversation.ticketId), eq(ticketConversation.createdBy, call.userID)),
        or(isNull(ticketConversation.ticketId), isNull(ticket.trashedAt)),
      );
      if (input.action === "list") {
        const rows = await db()
          .select({
            conversationID: ticketConversation.id,
            ticketID: ticketConversation.ticketId,
            space: ticketConversation.space,
            mode: ticketConversation.mode,
            updatedAt: ticketConversation.updatedAt,
          })
          .from(ticketConversation)
          .leftJoin(ticket, eq(ticket.id, ticketConversation.ticketId))
          .where(visibilityScope)
          .orderBy(desc(ticketConversation.updatedAt))
          .limit(input.limit);
        return { conversations: rows.map((r) => ({ ...r, updatedAt: iso(r.updatedAt) })) };
      }
      const [conv] = await db()
        .select({
          conversationID: ticketConversation.id,
          ticketID: ticketConversation.ticketId,
          space: ticketConversation.space,
          mode: ticketConversation.mode,
        })
        .from(ticketConversation)
        .leftJoin(ticket, eq(ticket.id, ticketConversation.ticketId))
        .where(
          and(
            eq(
              ticketConversation.id,
              requireArg(input.conversationID, "conversationID is required to read messages"),
            ),
            visibilityScope,
          ),
        )
        .limit(1);
      if (!conv) throw new CommandError("not-found", "Conversation not found");
      const entries = (await readConversationEntries(database, conv.conversationID))
        .filter((e) => develop || e.payload?.["visibility"] !== "developer")
        .slice(-input.limit)
        .map((e) => ({
          id: e.id,
          ordinal: e.ordinal,
          actor: e.actor,
          kind: e.kind,
          body: e.body,
          visibility: e.payload?.["visibility"] === "developer" ? "developer" : "all",
          createdAt: e.createdAt,
        }));
      return { conversation: conv, entries };
    },
  );

  tool(
    "setup",
    "Adopt an existing repository onto Kabiro Factory: scan repository paths for runtimes/CI/IaC/env, validate .kabiro/* & verification files against live schemas, or inspect Project setup readiness.",
    z.strictObject({
      action: z.enum(["scan", "validate", "readiness"]),
      projectID: z.uuid().optional(),
      paths: z.array(z.string().max(500)).max(5_000).optional(),
      files: z
        .array(
          z.strictObject({ path: z.string().min(1).max(500), content: z.string().max(64_000) }),
        )
        .max(10)
        .optional(),
    }),
    { readOnlyHint: true },
    async (input, call) => {
      const setup = requireService(services.setup, "Setup");
      if (input.action === "validate") {
        if (!input.files?.length) throw new CommandError("invalid", "Provide files to validate");
        return setup.validateFiles(input.files);
      }
      const projectID = requireArg(input.projectID, "projectID is required");
      if (input.action === "readiness") {
        await requireMember(call.userID, projectID);
        return setup.readiness(call.userID, projectID);
      }
      await requireDev(call.userID, projectID);
      const paths = input.paths?.length
        ? input.paths
        : setup.listRepoPaths
          ? await setup.listRepoPaths(call.userID, projectID)
          : [];
      return { projectID, scannedPathCount: paths.length, adoption: setup.scanAdoption(paths) };
    },
  );

  async function openWorkspace(userID: string, input: z.output<typeof workspaceToolInput>) {
    const sources = requireService(services.workspaceSources, "Workspace source");
    const opened = input.workspaceID
      ? await sources.ensure(input.workspaceID, userID)
      : input.changeID
        ? await sources.ensureChange(input.changeID, userID)
        : input.projectID
          ? await sources.ensurePersonal(input.projectID, userID)
          : null;
    if (!opened) throw new CommandError("invalid", "Provide workspaceID, changeID, or projectID");
    const [attempt] = await db()
      .select({ id: runtimeAttempt.id })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.workspaceId, opened.workspaceID))
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1);
    const previews =
      attempt?.id && runtimeHub.ready(attempt.id)
        ? runtimeHub
            .appChannels(attempt.id)
            .map((name) => ({ name, url: appRuntimeOrigin(kabiroOrigin, attempt.id, name) }))
        : [];
    return { ...opened, previews };
  }

  function runWorkspaceExec(userID: string, input: z.output<typeof workspaceToolInput>) {
    const commands = requireService(services.workspaceCommands, "Workspace command execution");
    if (input.action === "execRead")
      return commands.read(userID, {
        commandID: requireArg(input.commandID, "commandID is required for execRead"),
        stdout: input.stdoutOffset ?? 0,
        stderr: input.stderrOffset ?? 0,
      });
    if (input.action === "execCancel")
      return commands.cancel(
        userID,
        requireArg(input.commandID, "commandID is required for execCancel"),
      );
    if (!input.workspaceID || !input.command)
      throw new CommandError("invalid", "workspaceID and command are required for exec");
    return commands.start(userID, {
      requestID: input.requestID ?? crypto.randomUUID(),
      workspaceID: input.workspaceID,
      command: input.command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      env: {},
    });
  }

  tool(
    "workspace",
    "Manage Substrate Workspaces (list, open, start/resume, pause, get native OpenSSH coordinates, or run/read/cancel bounded headless commands).",
    workspaceToolInput,
    { readOnlyHint: false },
    async (input, call) => {
      if (input.action === "list") {
        const projectID = requireArg(input.projectID, "projectID is required");
        await requireDev(call.userID, projectID);
        const rows = await db()
          .select({
            changeID: change.id,
            ticketID: ticket.id,
            title: ticket.title,
            state: change.state,
            workspaceID: developmentWorkspace.id,
          })
          .from(change)
          .innerJoin(ticket, eq(ticket.id, change.ticketId))
          .leftJoin(developmentWorkspace, eq(developmentWorkspace.changeId, change.id))
          .where(
            and(
              eq(change.projectId, projectID),
              isNull(change.cancelRequestedAt),
              isNull(ticket.trashedAt),
            ),
          )
          .orderBy(desc(change.createdAt))
          .limit(input.limit);
        return { workspaces: rows.map((r) => ({ ...r, prepared: Boolean(r.workspaceID) })) };
      }
      if (input.action === "open") return openWorkspace(call.userID, input);
      if (input.action === "ssh") {
        const workspaceID = requireArg(input.workspaceID, "workspaceID is required");
        const access = await database.db.transaction((tx) =>
          workspaceAuthorityIn(tx, workspaceID, call.userID),
        );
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
          ideUrls: {
            vscode: workspaceLocalIDEURL("vscode", coords),
            cursor: workspaceLocalIDEURL("cursor", coords),
            zed: workspaceLocalIDEURL("zed", coords),
          },
        };
      }
      call.requireWorkScope();
      if (input.action.startsWith("exec")) return runWorkspaceExec(call.userID, input);
      const requestID = input.requestID ?? crypto.randomUUID();
      if (input.action === "pause")
        return lifecycle.pause(call.userID, {
          workspaceID: requireArg(input.workspaceID, "workspaceID is required"),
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
    },
  );

  tool(
    "delivery",
    "Inspect exact-commit Verification, Review findings, and Delivery approvals for a Change, or submit a saved Workspace checkout.",
    z.strictObject({
      action: z.enum(["status", "submit"]),
      changeID: z.uuid().optional(),
      workspaceID: z.uuid().optional(),
      requestID: z.uuid().optional(),
      expectedHead: z.string().regex(shaRegex).optional(),
      expectedRemoteHead: z.string().regex(shaRegex).optional(),
      message: z.string().trim().min(1).max(240).optional(),
    }),
    { readOnlyHint: false },
    async (input, call) => {
      if (input.action === "submit") {
        call.requireWorkScope();
        const submission = requireService(services.workspaceSubmission, "Workspace submission");
        return submission.submit(
          call.userID,
          workspaceSubmissionInput.parse({
            workspaceID: requireArg(
              input.workspaceID,
              "workspaceID, expectedHead, expectedRemoteHead, and message are required for submit",
            ),
            requestID: input.requestID ?? crypto.randomUUID(),
            expectedHead: requireArg(
              input.expectedHead,
              "workspaceID, expectedHead, expectedRemoteHead, and message are required for submit",
            ),
            expectedRemoteHead: requireArg(
              input.expectedRemoteHead,
              "workspaceID, expectedHead, expectedRemoteHead, and message are required for submit",
            ),
            message: requireArg(
              input.message,
              "workspaceID, expectedHead, expectedRemoteHead, and message are required for submit",
            ),
          }),
        );
      }
      const conn = db();
      const [row] = await conn
        .select({
          id: change.id,
          projectId: change.projectId,
          ticketId: change.ticketId,
          state: change.state,
          branchName: change.branchName,
          baseSha: change.baseSha,
          headSha: change.headSha,
          integrationBaseSha: change.integrationBaseSha,
          commitError: change.failure,
          commitSource: query<string | null>`${change.meta}->>'commitSource'`,
          createdAt: change.createdAt,
          deliveryApproval: change.deliveryApproval,
          pullRequest: query<{
            number?: number | null;
            url?: string | null;
          } | null>`${change.meta}->'pullRequest'`,
        })
        .from(change)
        .where(eq(change.id, requireArg(input.changeID, "changeID is required for status")))
        .limit(1);
      if (!row) throw new CommandError("not-found", "Change not found");
      await requireMember(call.userID, row.projectId);
      const [{ latestVerification, latestReview }, openThreads] = await Promise.all([
        readLatestChangeChecks(conn, row.id),
        conn
          .select({
            id: reviewFeedback.id,
            annotation: reviewFeedback.annotation,
            state: reviewFeedback.state,
            createdAt: reviewFeedback.createdAt,
          })
          .from(reviewFeedback)
          .where(and(eq(reviewFeedback.changeId, row.id), ne(reviewFeedback.state, "resolved")))
          .orderBy(desc(reviewFeedback.createdAt))
          .limit(20),
      ]);
      const { deliveryApproval, pullRequest, commitSource, ...changeRow } = row;
      return {
        change: { ...changeRow, createdAt: iso(changeRow.createdAt) },
        latestCommit: row.headSha
          ? {
              id: row.id,
              source: commitSource ?? "agent",
              state: row.commitError ? "failed" : "succeeded",
              commitSha: row.headSha,
            }
          : null,
        verification: latestVerification
          ? { ...latestVerification, completedAt: iso(latestVerification.completedAt) }
          : null,
        review: latestReview
          ? { ...latestReview, completedAt: iso(latestReview.completedAt) }
          : null,
        openReviewThreads: openThreads.map((t) => ({ ...t, createdAt: iso(t.createdAt) })),
        deliveryApproval: deliveryApproval
          ? {
              id: deliveryApproval.id,
              commitSha: deliveryApproval.commitSha,
              approvedAt: iso(deliveryApproval.approvedAt),
            }
          : null,
        pullRequest:
          pullRequest && (pullRequest.number != null || pullRequest.url != null)
            ? { number: pullRequest.number ?? null, url: pullRequest.url ?? null }
            : null,
      };
    },
  );
}
