import { and, desc, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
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
const reqArg = <T>(v: T | null | undefined, msg: string): T => {
  if (v == null || v === "") throw new CommandError("invalid", msg);
  return v;
};
const reqSvc = <T>(svc: T | undefined, name: string): T => {
  if (!svc) throw new CommandError("unavailable", `${name} service is unavailable`);
  return svc;
};
const uuidOpt = () => z.uuid().optional();
const lim = (def = 50, max = 100) => z.number().int().positive().max(max).default(def);
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

const ticketInput = z.strictObject({
  action: z.enum(["list", "get", "create", "saveRequirements", "implement"]),
  projectID: uuidOpt(),
  ticketID: uuidOpt(),
  state: z.enum(["inbox", "backlog", "ready", "in-progress", "cancelled", "done"]).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(10_000).optional(),
  summary: z.string().max(10_000).optional(),
  acceptanceCriteria: z.array(z.string().max(2_000)).max(100).optional(),
  nonGoals: z.array(z.string().max(2_000)).max(100).optional(),
  expectedVersion: z.number().int().positive().optional(),
  expectedDocumentId: z.uuid().nullable().optional(),
  requirementRevisionId: z.uuid().nullable().optional(),
  technicalDesignRevisionId: uuidOpt(),
  codingReasoning: implementationInput.shape.codingReasoning,
  commandId: uuidOpt(),
  limit: lim(),
});

const workspaceInput = z.strictObject({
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
  projectID: uuidOpt(),
  changeID: uuidOpt(),
  workspaceID: uuidOpt(),
  requestID: uuidOpt(),
  commandID: uuidOpt(),
  command: z.string().min(1).max(8_000).optional(),
  cwd: z.string().max(1_024).optional(),
  stdoutOffset: z.number().int().nonnegative().optional(),
  stderrOffset: z.number().int().nonnegative().optional(),
  limit: lim(),
});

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
        ticketID: ticket.id,
        projectID: ticket.projectId,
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
    const { develop } = await member(userID, row.projectID);
    const [revs, changes] = await Promise.all([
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
            .where(eq(change.ticketId, ticketID))
            .orderBy(desc(change.createdAt))
            .limit(5)
        : [],
    ]);
    const latestDoc = revs.find((r) => r.kind === "requirement" || r.kind === "document");
    const design = develop ? revs.find((r) => r.kind === "technical_design") : null;
    return {
      ticket: {
        ...row,
        latestDocumentID: latestDoc?.id ?? null,
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
      },
      requirements: revs
        .filter((r) => r.kind === "requirement")
        .slice(0, 5)
        .map(({ kind: _k, ...r }) => ({ ...r, createdAt: iso(r.createdAt) })),
      technicalDesign: design
        ? {
            id: design.id,
            ordinal: design.ordinal,
            canonicalContent: design.canonicalContent,
            createdAt: iso(design.createdAt),
          }
        : null,
      changes: changes.map((c) => ({ ...c, createdAt: iso(c.createdAt) })),
    };
  }

  tool(
    "projects",
    "List accessible Kabiro Projects or get a 1-call Project overview without starting compute or inference.",
    z.strictObject({ action: z.enum(["list", "overview"]).default("list"), projectID: uuidOpt() }),
    { readOnlyHint: true },
    async (input, call) => {
      if (input.action === "list")
        return { projects: (await planning.listProjects(call.userID)).projects };
      const pid = reqArg(input.projectID, "projectID is required for overview");
      const auth = await member(call.userID, pid);
      const [listed, tickets, wikiPages, workspaces, relView, openIncidents] = await Promise.all([
        planning.listProjects(call.userID),
        listTickets(call.userID, pid, 20),
        listWiki(call.userID, pid, 30),
        auth.develop
          ? db()
              .select({
                workspaceID: developmentWorkspace.id,
                kind: developmentWorkspace.kind,
                changeID: developmentWorkspace.changeId,
              })
              .from(developmentWorkspace)
              .where(
                and(
                  eq(developmentWorkspace.projectId, pid),
                  or(
                    ne(developmentWorkspace.kind, "personal"),
                    eq(developmentWorkspace.ownerUserId, call.userID),
                  ),
                ),
              )
              .limit(20)
          : [],
        services.releases?.view(call.userID, pid).catch(() => null),
        listIncidents(call.userID, pid, 10),
      ]);
      const p = listed.projects.find((x) => x.id === pid);
      if (!p) throw new CommandError("not-found", "Project not found");
      return {
        project: {
          id: p.id,
          slug: p.slug,
          name: p.name,
          defaultBranch: p.defaultBranch,
          repositoryUrl: p.repositoryUrl,
        },
        role: { developer: auth.develop, manager: auth.manage },
        tickets: tickets.map(({ id: ticketID, title, state, updatedAt }) => ({
          ticketID,
          title,
          state,
          updatedAt: iso(updatedAt),
        })),
        wikiPages: wikiPages.map(({ id: pageID, slug, title }) => ({ pageID, slug, title })),
        workspaces,
        releases: (relView?.releases ?? [])
          .slice(0, 5)
          .map(({ id, version, commitSHA: commitSha, state, publishedAt }) => ({
            id,
            version,
            commitSha,
            state,
            publishedAt: iso(publishedAt),
          })),
        openIncidents,
      };
    },
  );

  tool(
    "wiki",
    "Browse, read, or search Project Wiki pages. Read-only; never wakes compute.",
    z.strictObject({
      action: z.enum(["list", "read", "search"]),
      projectID: z.uuid(),
      pageID: uuidOpt(),
      slug: z.string().trim().min(1).max(200).optional(),
      query: z.string().trim().min(1).max(200).optional(),
      limit: lim(30),
    }),
    { readOnlyHint: true },
    async (input, call) => {
      if (input.action === "list")
        return {
          pages: (await listWiki(call.userID, input.projectID, input.limit)).map(
            ({ id: pageID, slug, title, updatedAt }) => ({
              pageID,
              slug,
              title,
              updatedAt: iso(updatedAt),
            }),
          ),
        };
      if (input.action === "read") {
        if (!input.pageID && !input.slug)
          throw new CommandError("invalid", "Provide pageID or slug to read a Wiki page");
        const id =
          input.pageID ??
          (await planning.listKnowledgeOutline(call.userID, input.projectID)).pages.find(
            (p) => p.slug === input.slug,
          )?.id;
        const page = id ? await planning.getKnowledgePage(call.userID, input.projectID, id) : null;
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
          reqArg(input.query, "query is required for wiki search"),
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

  const saveRequirements = async (input: z.output<typeof ticketInput>, userID: string) => {
    const ticketID = reqArg(input.ticketID, "ticketID is required");
    const cur = await getTicketDetail(userID, ticketID);
    const hasReq =
      input.summary !== undefined ||
      input.acceptanceCriteria !== undefined ||
      input.nonGoals !== undefined;
    return reqSvc(services.tickets, "Ticket write").save(userID, ticketID, {
      commandId: input.commandId ?? crypto.randomUUID(),
      expectedVersion: input.expectedVersion ?? cur.ticket.version,
      expectedDocumentId:
        input.expectedDocumentId !== undefined
          ? input.expectedDocumentId
          : cur.ticket.latestDocumentID,
      requirementRevisionId:
        input.requirementRevisionId !== undefined
          ? input.requirementRevisionId
          : (cur.requirements[0]?.id ?? null),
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
  };

  tool(
    "ticket",
    "List, inspect, create, update requirements on, or approve and start implementation for Project Tickets.",
    ticketInput,
    { readOnlyHint: false },
    async (input, call) => {
      if (input.action === "list")
        return {
          tickets: (
            await listTickets(
              call.userID,
              reqArg(input.projectID, "projectID is required"),
              input.limit,
              input.state,
            )
          ).map(({ id: ticketID, title, state, version, updatedAt }) => ({
            ticketID,
            title,
            state,
            version,
            updatedAt: iso(updatedAt),
          })),
        };
      if (input.action === "get")
        return getTicketDetail(call.userID, reqArg(input.ticketID, "ticketID is required"));
      call.requireWorkScope();
      if (input.action === "create") {
        const msg = "projectID and title are required to create a Ticket";
        const c = await planning.createTicket(call.userID, {
          id: crypto.randomUUID(),
          projectId: reqArg(input.projectID, msg),
          title: reqArg(input.title, msg),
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
      if (input.action === "saveRequirements") return saveRequirements(input, call.userID);
      return reqSvc(services.tickets, "Ticket write").implement(
        call.userID,
        reqArg(input.ticketID, "ticketID is required"),
        {
          commandId: input.commandId ?? crypto.randomUUID(),
          revisionId: reqArg(
            input.requirementRevisionId,
            "requirementRevisionId is required to start implementation",
          ),
          ...(input.technicalDesignRevisionId
            ? { technicalDesignRevisionId: input.technicalDesignRevisionId }
            : {}),
          ...(input.codingReasoning ? { codingReasoning: input.codingReasoning } : {}),
        },
      );
    },
  );

  tool(
    "system",
    "Inspect live System Studio topology or open production incidents.",
    z.strictObject({
      action: z.enum(["topology", "incidents"]).default("topology"),
      projectID: z.uuid(),
    }),
    { readOnlyHint: true },
    async (input, call) => {
      await member(call.userID, input.projectID);
      return input.action === "topology"
        ? reqSvc(services.topology, "System Topology").snapshot(call.userID, input.projectID)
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
      const releases = reqSvc(services.releases, "Releases");
      if (input.action === "list") return releases.view(call.userID, input.projectID);
      call.requireWorkScope();
      return releases.publish(
        call.userID,
        input.projectID,
        reqArg(input.release, "release payload is required"),
      );
    },
  );

  tool(
    "conversations",
    "Read accessible Kabiro Web Orchestrator threads.",
    z.strictObject({
      action: z.enum(["list", "read"]).default("list"),
      projectID: z.uuid(),
      conversationID: uuidOpt(),
      limit: lim(20, 50),
    }),
    { readOnlyHint: true },
    async (input, call) => {
      const { develop } = await member(call.userID, input.projectID);
      const visible = and(
        eq(ticketConversation.projectId, input.projectID),
        or(isNotNull(ticketConversation.ticketId), eq(ticketConversation.createdBy, call.userID)),
        or(isNull(ticketConversation.ticketId), isNull(ticket.trashedAt)),
      );
      const cols = {
        conversationID: ticketConversation.id,
        ticketID: ticketConversation.ticketId,
        space: ticketConversation.space,
        mode: ticketConversation.mode,
        updatedAt: ticketConversation.updatedAt,
      };
      if (input.action === "list") {
        const rows = await db()
          .select(cols)
          .from(ticketConversation)
          .leftJoin(ticket, eq(ticket.id, ticketConversation.ticketId))
          .where(visible)
          .orderBy(desc(ticketConversation.updatedAt))
          .limit(input.limit);
        return { conversations: rows.map((r) => ({ ...r, updatedAt: iso(r.updatedAt) })) };
      }
      const [conv] = await db()
        .select({
          conversationID: cols.conversationID,
          ticketID: cols.ticketID,
          space: cols.space,
          mode: cols.mode,
        })
        .from(ticketConversation)
        .leftJoin(ticket, eq(ticket.id, ticketConversation.ticketId))
        .where(
          and(
            eq(ticketConversation.id, reqArg(input.conversationID, "conversationID is required")),
            visible,
          ),
        )
        .limit(1);
      if (!conv) throw new CommandError("not-found", "Conversation not found");
      const entries = (await readConversationEntries(database, conv.conversationID))
        .filter((e) => develop || e.payload?.["visibility"] !== "developer")
        .slice(-input.limit)
        .map(({ id, ordinal, actor, kind, body, payload, createdAt }) => ({
          id,
          ordinal,
          actor,
          kind,
          body,
          visibility: payload?.["visibility"] === "developer" ? "developer" : "all",
          createdAt,
        }));
      return { conversation: conv, entries };
    },
  );

  tool(
    "setup",
    "Scan repository paths for adoption, validate .kabiro/* files, or inspect Project setup readiness.",
    z.strictObject({
      action: z.enum(["scan", "validate", "readiness"]),
      projectID: uuidOpt(),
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
      const setup = reqSvc(services.setup, "Setup");
      if (input.action === "validate") {
        if (!input.files?.length) throw new CommandError("invalid", "Provide files to validate");
        return setup.validateFiles(input.files);
      }
      const pid = reqArg(input.projectID, "projectID is required");
      if (input.action === "readiness") {
        await member(call.userID, pid);
        return setup.readiness(call.userID, pid);
      }
      await dev(call.userID, pid);
      const paths = input.paths?.length
        ? input.paths
        : setup.listRepoPaths
          ? await setup.listRepoPaths(call.userID, pid)
          : [];
      return {
        projectID: pid,
        scannedPathCount: paths.length,
        adoption: setup.scanAdoption(paths),
      };
    },
  );

  const openWorkspace = async (userID: string, input: z.output<typeof workspaceInput>) => {
    const src = reqSvc(services.workspaceSources, "Workspace source");
    const opened = input.workspaceID
      ? await src.ensure(input.workspaceID, userID)
      : input.changeID
        ? await src.ensureChange(input.changeID, userID)
        : input.projectID
          ? await src.ensurePersonal(input.projectID, userID)
          : null;
    if (!opened) throw new CommandError("invalid", "Provide workspaceID, changeID, or projectID");
    const [att] = await db()
      .select({ id: runtimeAttempt.id })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.workspaceId, opened.workspaceID))
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1);
    const previews =
      att?.id && runtimeHub.ready(att.id)
        ? runtimeHub
            .appChannels(att.id)
            .map((name) => ({ name, url: appRuntimeOrigin(kabiroOrigin, att.id, name) }))
        : [];
    return { ...opened, previews };
  };

  const execWorkspace = (userID: string, input: z.output<typeof workspaceInput>) => {
    const cmds = reqSvc(services.workspaceCommands, "Workspace command execution");
    if (input.action === "execRead")
      return cmds.read(userID, {
        commandID: reqArg(input.commandID, "commandID is required"),
        stdout: input.stdoutOffset ?? 0,
        stderr: input.stderrOffset ?? 0,
      });
    if (input.action === "execCancel")
      return cmds.cancel(userID, reqArg(input.commandID, "commandID is required"));
    const msg = "workspaceID and command are required for exec";
    return cmds.start(userID, {
      requestID: input.requestID ?? crypto.randomUUID(),
      workspaceID: reqArg(input.workspaceID, msg),
      command: reqArg(input.command, msg),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      env: {},
    });
  };

  const workspaceSsh = async (userID: string, workspaceID: string) => {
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
      ideUrls: {
        vscode: workspaceLocalIDEURL("vscode", coords),
        cursor: workspaceLocalIDEURL("cursor", coords),
        zed: workspaceLocalIDEURL("zed", coords),
      },
    };
  };

  tool(
    "workspace",
    "Manage Substrate Workspaces (list, open, start/resume, pause, SSH coordinates, or bounded headless commands).",
    workspaceInput,
    { readOnlyHint: false },
    async (input, call) => {
      if (input.action === "list") {
        const pid = reqArg(input.projectID, "projectID is required");
        await dev(call.userID, pid);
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
              eq(change.projectId, pid),
              isNull(change.cancelRequestedAt),
              isNull(ticket.trashedAt),
            ),
          )
          .orderBy(desc(change.createdAt))
          .limit(input.limit);
        return { workspaces: rows.map((r) => ({ ...r, prepared: Boolean(r.workspaceID) })) };
      }
      if (input.action === "open") return openWorkspace(call.userID, input);
      if (input.action === "ssh")
        return workspaceSsh(call.userID, reqArg(input.workspaceID, "workspaceID is required"));
      call.requireWorkScope();
      if (input.action.startsWith("exec")) return execWorkspace(call.userID, input);
      const requestID = input.requestID ?? crypto.randomUUID();
      if (input.action === "pause")
        return lifecycle.pause(call.userID, {
          workspaceID: reqArg(input.workspaceID, "workspaceID is required"),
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
    z.strictObject({
      action: z.enum(["status", "submit"]),
      changeID: uuidOpt(),
      workspaceID: uuidOpt(),
      requestID: uuidOpt(),
      expectedHead: z.string().regex(sha).optional(),
      expectedRemoteHead: z.string().regex(sha).optional(),
      message: z.string().trim().min(1).max(240).optional(),
    }),
    { readOnlyHint: false },
    async (input, call) => {
      if (input.action === "submit") {
        call.requireWorkScope();
        const msg =
          "workspaceID, expectedHead, expectedRemoteHead, and message are required for submit";
        return reqSvc(services.workspaceSubmission, "Workspace submission").submit(
          call.userID,
          workspaceSubmissionInput.parse({
            workspaceID: reqArg(input.workspaceID, msg),
            requestID: input.requestID ?? crypto.randomUUID(),
            expectedHead: reqArg(input.expectedHead, msg),
            expectedRemoteHead: reqArg(input.expectedRemoteHead, msg),
            message: reqArg(input.message, msg),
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
          commitSource: change.commitSource,
          createdAt: change.createdAt,
          deliveryApproval: change.deliveryApproval,
          pullRequestNumber: change.pullRequestNumber,
          pullRequestUrl: change.pullRequestUrl,
        })
        .from(change)
        .where(eq(change.id, reqArg(input.changeID, "changeID is required for status")))
        .limit(1);
      if (!row) throw new CommandError("not-found", "Change not found");
      await member(call.userID, row.projectId);
      const [{ latestVerification: v, latestReview: r }, openThreads] = await Promise.all([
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
      const {
        deliveryApproval: da,
        pullRequestNumber: prn,
        pullRequestUrl: pru,
        commitSource,
        ...c
      } = row;
      return {
        change: { ...c, createdAt: iso(c.createdAt) },
        latestCommit: row.headSha
          ? {
              id: row.id,
              source: commitSource ?? "agent",
              state: row.commitError ? "failed" : "succeeded",
              commitSha: row.headSha,
            }
          : null,
        verification: v ? { ...v, completedAt: iso(v.completedAt) } : null,
        review: r ? { ...r, completedAt: iso(r.completedAt) } : null,
        openReviewThreads: openThreads.map((t) => ({ ...t, createdAt: iso(t.createdAt) })),
        deliveryApproval: da
          ? { id: da.id, commitSha: da.commitSha, approvedAt: iso(da.approvedAt) }
          : null,
        pullRequest: prn != null || pru != null ? { number: prn ?? null, url: pru ?? null } : null,
      };
    },
  );
}
