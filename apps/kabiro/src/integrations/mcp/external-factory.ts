import { and, desc, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { reviewFeedback, ticket, ticketConversation, ticketRevision, workspace } from "#db/schema";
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
const withCompleted = <T extends { completedAt: Date | null }>(c: T | null) =>
  c ? { ...c, completedAt: iso(c.completedAt) } : null;

const id = z.uuid();
const idOpt = id.optional();
const str = (max: number) => z.string().trim().min(1).max(max).optional();
const lim = (def = 50, max = 100) => z.number().int().positive().max(max).default(def);
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const started = () => or(isNotNull(ticket.branchName), isNotNull(ticket.deliveryState));
const [RO, RW] = [{ readOnlyHint: true }, { readOnlyHint: false }] as const;

const schemas = {
  projects: z.strictObject({
    action: z.enum(["list", "overview"]).default("list"),
    projectID: idOpt,
  }),
  wiki: z.strictObject({
    action: z.enum(["list", "read", "search"]),
    projectID: id,
    pageID: idOpt,
    slug: str(200),
    query: str(200),
    limit: lim(30),
  }),
  ticket: z.strictObject({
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
  }),
  system: z.strictObject({
    action: z.enum(["topology", "incidents"]).default("topology"),
    projectID: id,
  }),
  releases: z.strictObject({
    action: z.enum(["list", "publish"]).default("list"),
    projectID: id,
    release: publishRelease.optional(),
  }),
  conversations: z.strictObject({
    action: z.enum(["list", "read"]).default("list"),
    projectID: id,
    conversationID: idOpt,
    limit: lim(20, 50),
  }),
  setup: z.strictObject({
    action: z.enum(["scan", "validate", "readiness"]),
    projectID: idOpt,
    paths: z.array(z.string().max(500)).max(5_000).optional(),
    files: z
      .array(z.strictObject({ path: z.string().min(1).max(500), content: z.string().max(64_000) }))
      .max(10)
      .optional(),
  }),
  workspace: z.strictObject({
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
  }),
  delivery: z.strictObject({
    action: z.enum(["status", "submit"]),
    changeID: idOpt,
    workspaceID: idOpt,
    requestID: idOpt,
    expectedHead: z.string().regex(sha).optional(),
    expectedRemoteHead: z.string().regex(sha).optional(),
    message: str(240),
  }),
};

export function registerExternalTools(
  { services, tool }: ExternalToolContext,
  lifecycle: ReturnType<typeof createWorkspaceLifecycle>,
) {
  const { database, kabiroOrigin, runtimeHub } = services;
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
        branchName: ticket.branchName,
        deliveryState: ticket.deliveryState,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
      })
      .from(ticket)
      .where(and(eq(ticket.id, ticketID), isNull(ticket.trashedAt)))
      .limit(1);
    if (!row) throw new CommandError("not-found", "Ticket not found");
    const { develop } = await member(userID, row.projectId);
    const hasImpl = row.branchName !== null || row.deliveryState !== null;
    const [revs, [ws]] = await Promise.all([
      conn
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
        ? conn
            .select({ id: workspace.id })
            .from(workspace)
            .where(and(eq(workspace.ticketId, ticketID), eq(workspace.kind, "ticket")))
            .limit(1)
        : Promise.resolve([]),
    ]);
    const latestDoc = revs.find((r) => r.kind === "requirement" || r.kind === "document");
    const design = develop ? revs.find((r) => r.kind === "technical_design") : null;
    const fmtRev = ({ id: rid, ordinal, canonicalContent, createdAt }: (typeof revs)[number]) =>
      withAt({ id: rid, ordinal, canonicalContent, createdAt });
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
      requirements: revs
        .filter((r) => r.kind === "requirement")
        .slice(0, 5)
        .map(fmtRev),
      technicalDesign: design ? fmtRev(design) : null,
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

  tool(
    "projects",
    "List accessible Kabiro Projects or get a 1-call Project overview without starting compute or inference.",
    schemas.projects,
    RO,
    async ({ action, projectID }, { userID }) => {
      const listed = await planning.listProjects(userID);
      if (action === "list") return { projects: listed.projects };
      const pid = req(projectID, "projectID is required for overview");
      const auth = await member(userID, pid);
      const p = listed.projects.find((x) => x.id === pid);
      if (!p) throw new CommandError("not-found", "Project not found");
      const [tickets, wikiPages, workspaces, relView, openIncidents] = await Promise.all([
        listTickets(userID, pid, 20),
        listWiki(userID, pid, 30),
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
                  or(ne(workspace.kind, "personal"), eq(workspace.ownerUserId, userID)),
                ),
              )
              .limit(20)
          : [],
        services.releases?.view(userID, pid).catch(() => null),
        listIncidents(userID, pid, 10),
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

  tool(
    "wiki",
    "Browse, read, or search Project Wiki pages. Read-only; never wakes compute.",
    schemas.wiki,
    RO,
    async (input, { userID }) => {
      if (input.action === "list")
        return {
          pages: (await listWiki(userID, input.projectID, input.limit)).map((p) => ({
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
          (await planning.listKnowledgeOutline(userID, input.projectID)).pages.find(
            (p) => p.slug === input.slug,
          )?.id;
        const page = pid ? await planning.getKnowledgePage(userID, input.projectID, pid) : null;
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
          userID,
          req(input.query, "query is required for wiki search"),
          "knowledge",
        ),
        planning.listKnowledgeOutline(userID, input.projectID),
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

  async function saveTicketRequirements(userID: string, input: z.output<typeof schemas.ticket>) {
    const ticketID = req(input.ticketID, "ticketID is required");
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

  tool(
    "ticket",
    "List, inspect, create, update requirements on, or approve and start implementation for Project Tickets.",
    schemas.ticket,
    RW,
    async (input, call) => {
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
      if (input.action === "saveRequirements") return saveTicketRequirements(call.userID, input);
      return svc(services.tickets, "Ticket write").implement(
        call.userID,
        req(input.ticketID, "ticketID is required"),
        {
          commandId: input.commandId ?? crypto.randomUUID(),
          revisionId: req(
            input.requirementRevisionId,
            "requirementRevisionId is required to start implementation",
          ),
          ...(input.technicalDesignRevisionId && {
            technicalDesignRevisionId: input.technicalDesignRevisionId,
          }),
          ...(input.codingReasoning && { codingReasoning: input.codingReasoning }),
        },
      );
    },
  );

  tool(
    "system",
    "Inspect live System Studio topology or open production incidents.",
    schemas.system,
    RO,
    async ({ action, projectID }, { userID }) => {
      await member(userID, projectID);
      return action === "topology"
        ? svc(services.topology, "System Topology").snapshot(userID, projectID)
        : { incidents: await listIncidents(userID, projectID, 25) };
    },
  );

  tool(
    "releases",
    "List or publish immutable Project Release artifacts.",
    schemas.releases,
    RW,
    async ({ action, projectID, release }, call) => {
      const releases = svc(services.releases, "Releases");
      if (action === "list") return releases.view(call.userID, projectID);
      call.requireWorkScope();
      return releases.publish(call.userID, projectID, req(release, "release payload is required"));
    },
  );

  tool(
    "conversations",
    "Read accessible Kabiro Web Orchestrator threads.",
    schemas.conversations,
    RO,
    async ({ action, projectID, conversationID, limit }, { userID }) => {
      const { develop } = await member(userID, projectID);
      const visible = and(
        eq(ticketConversation.projectId, projectID),
        or(isNotNull(ticketConversation.ticketId), eq(ticketConversation.createdBy, userID)),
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
      if (action === "list") {
        const rows = await base
          .where(visible)
          .orderBy(desc(ticketConversation.updatedAt))
          .limit(limit);
        return { conversations: rows.map((r) => ({ ...r, updatedAt: iso(r.updatedAt) })) };
      }
      const [conv] = await base
        .where(
          and(
            eq(ticketConversation.id, req(conversationID, "conversationID is required")),
            visible,
          ),
        )
        .limit(1);
      if (!conv) throw new CommandError("not-found", "Conversation not found");
      const { updatedAt: _u, ...meta } = conv;
      const entries = (await readConversationEntries(database, conv.conversationID))
        .filter((e) => develop || e.payload?.["visibility"] !== "developer")
        .slice(-limit)
        .map((e) => ({
          id: e.id,
          ordinal: e.ordinal,
          actor: e.actor,
          kind: e.kind,
          body: e.body,
          createdAt: e.createdAt,
          visibility: e.payload?.["visibility"] === "developer" ? "developer" : "all",
        }));
      return { conversation: meta, entries };
    },
  );

  tool(
    "setup",
    "Scan repository paths for adoption, validate .kabiro/* files, or inspect Project setup readiness.",
    schemas.setup,
    RO,
    async (input, { userID }) => {
      const setup = svc(services.setup, "Setup");
      if (input.action === "validate") {
        if (!input.files?.length) throw new CommandError("invalid", "Provide files to validate");
        return setup.validateFiles(input.files);
      }
      const pid = req(input.projectID, "projectID is required");
      if (input.action === "readiness") {
        await member(userID, pid);
        return setup.readiness(userID, pid);
      }
      await dev(userID, pid);
      const paths = input.paths?.length
        ? input.paths
        : ((await setup.listRepoPaths?.(userID, pid)) ?? []);
      return {
        projectID: pid,
        scannedPathCount: paths.length,
        adoption: setup.scanAdoption(paths),
      };
    },
  );

  async function readWorkspace(input: z.output<typeof schemas.workspace>, userID: string) {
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
        (["vscode", "cursor", "zed"] as const).map((ide) => [
          ide,
          workspaceLocalIDEURL(ide, coords),
        ]),
      ),
    };
  }

  tool(
    "workspace",
    "Manage Substrate Workspaces (list, open, start/resume, pause, SSH coordinates, or bounded headless commands).",
    schemas.workspace,
    RW,
    async (input, call) => {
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
    },
  );

  tool(
    "delivery",
    "Inspect Verification, Review findings, and Delivery approvals for a Change, or submit a saved Workspace checkout.",
    schemas.delivery,
    RW,
    async (input, call) => {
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
      const conn = db();
      const [row] = await conn
        .select({
          id: ticket.id,
          projectId: ticket.projectId,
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
        })
        .from(ticket)
        .where(
          and(eq(ticket.id, req(input.changeID, "changeID is required for status")), started()),
        )
        .limit(1);
      if (!row) throw new CommandError("not-found", "Change not found");
      await member(call.userID, row.projectId);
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
          .where(and(eq(reviewFeedback.ticketId, row.id), ne(reviewFeedback.state, "resolved")))
          .orderBy(desc(reviewFeedback.createdAt))
          .limit(20),
      ]);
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
        verification: withCompleted(latestVerification),
        review: withCompleted(latestReview),
        openReviewThreads: openThreads.map(withAt),
        deliveryApproval: row.deliveredAt
          ? { id: row.id, commitSha: row.mergeSha ?? row.headSha, approvedAt: iso(row.deliveredAt) }
          : null,
        pullRequest:
          row.prNumber != null || row.prUrl != null
            ? { number: row.prNumber ?? null, url: row.prUrl ?? null }
            : null,
      };
    },
  );
}
