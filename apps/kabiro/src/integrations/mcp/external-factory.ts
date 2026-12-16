import { and, desc, eq, ilike, isNotNull, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import {
  change,
  conversationEntry,
  developmentWorkspace,
  knowledgePage,
  ticket,
  ticketConversation,
  ticketRevision,
} from "#db/schema";
import { implementationInput } from "#domain/change";
import { publishRelease } from "#domain/project";
import {
  studioAgentSlugInput,
  studioSaveInstructionsInput,
  studioScaffoldAgentInput,
} from "#domain/project-agents";
import { createPlanningService } from "../../planning/board/service";
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { ExternalCallContext, ExternalToolContext } from "./external";

export const iso = (value: Date | string | number | null | undefined): string | null =>
  value == null
    ? null
    : typeof value === "number"
      ? new Date(value).toISOString()
      : value instanceof Date
        ? value.toISOString()
        : value;

export function requireArg<T>(value: T | null | undefined, message: string): T {
  if (value == null || value === "") throw new CommandError("invalid", message);
  return value;
}

export function requireService<T>(service: T | undefined, name: string): T {
  if (!service) throw new CommandError("unavailable", `${name} service is unavailable`);
  return service;
}

function buildSnippet(body: string, rawQuery: string): string {
  const normalized = body.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const lower = normalized.toLowerCase();
  const idx = rawQuery
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .reduce((found, term) => (found !== -1 ? found : lower.indexOf(term)), -1);
  if (idx === -1) return normalized.slice(0, 220);
  const start = Math.max(0, idx - 60);
  const end = Math.min(normalized.length, idx + 180);
  return `${start > 0 ? "…" : ""}${normalized.slice(start, end)}${end < normalized.length ? "…" : ""}`;
}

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
type TicketToolInput = z.output<typeof ticketToolInput>;

export function registerFactoryTools({ services, tool }: ExternalToolContext) {
  const { database } = services;
  const planning = services.planning ?? createPlanningService(database);
  const db = () => drizzleTransaction(database.client);
  const requireMember = (userID: string, projectID: string) =>
    projectAccessIn(database.client, userID, projectID);
  const requireDev = (userID: string, projectID: string) =>
    projectDevelopmentAuthorityIn(database.client, userID, projectID);

  const listProjectTickets = async (
    userID: string,
    projectID: string,
    limit: number,
    state?: TicketToolInput["state"],
  ) => {
    const board = await planning.getProjectBoard(userID, projectID, {
      activeLimit: limit,
      historyLimit: limit,
    });
    return [...board.activeTickets, ...board.historyTickets]
      .filter((row) => !state || row.state === state)
      .toSorted((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
      .slice(0, limit);
  };

  const listWikiOutline = async (userID: string, projectID: string, limit: number) =>
    (await planning.listKnowledgeOutline(userID, projectID)).pages
      .toSorted((a, b) => a.title.localeCompare(b.title))
      .slice(0, limit);

  const listIncidents = async (userID: string, projectID: string, limit: number) => {
    if (!services.monitoring) return [];
    const view = await services.monitoring.get(userID, projectID);
    return view.incidents.slice(0, limit).map(({ id, title, state, ticketId, lastSeenAt }) => ({
      id,
      title,
      state,
      ticketId,
      lastSeenAt: iso(lastSeenAt),
    }));
  };

  const summarizeStudioAgents = async (userID: string, projectID: string) => {
    if (!services.studio) return [];
    const snap = await services.studio
      .snapshot(userID, projectID, { includeRepo: false, includeRuns: true })
      .catch(() => null);
    const seen = new Map<string, { slug: string; name: string; modelId: string | null }>();
    for (const run of snap?.runs ?? []) {
      if (run.kind === "workflow" || seen.has(run.agentSlug)) continue;
      seen.set(run.agentSlug, {
        slug: run.agentSlug,
        name:
          run.kind === "eval"
            ? run.entityName.split(" · ")[0]?.trim() || run.agentSlug
            : run.entityName,
        modelId: run.modelId,
      });
      if (seen.size >= 20) break;
    }
    return [...seen.values()];
  };

  const summarizeReleases = async (userID: string, projectID: string) => {
    if (!services.releases) return [];
    const view = await services.releases.view(userID, projectID).catch(() => null);
    return (view?.releases ?? []).slice(0, 5).map((r) => ({
      id: r.id,
      version: r.version,
      commitSha: r.commitSHA,
      state: r.state,
      publishedAt: iso(r.publishedAt),
    }));
  };

  const getProjectOverview = async (userID: string, projectID: string) => {
    const authority = await requireMember(userID, projectID);
    const [listed, tickets, wikiPages, workspaces, agents, releases, openIncidents] =
      await Promise.all([
        planning.listProjects(userID),
        listProjectTickets(userID, projectID, 20),
        listWikiOutline(userID, projectID, 30),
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
                    eq(developmentWorkspace.ownerUserId, userID),
                  ),
                ),
              )
              .limit(20)
          : [],
        summarizeStudioAgents(userID, projectID),
        summarizeReleases(userID, projectID),
        listIncidents(userID, projectID, 10),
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
      agents,
      releases,
      openIncidents,
    };
  };

  tool(
    "projects",
    "List accessible Kabiro Projects or get a 1-call Project overview (Tickets, Wiki index, Workspaces, Agents, Releases, open Incidents) without starting compute or inference.",
    z.strictObject({
      action: z.enum(["list", "overview"]).default("list"),
      projectID: z.uuid().optional(),
    }),
    { readOnlyHint: true },
    async (input, call) =>
      input.action === "list"
        ? { projects: await services.projects.list(call.userID) }
        : getProjectOverview(
            call.userID,
            requireArg(input.projectID, "projectID is required for overview"),
          ),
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
      if (input.action === "list") {
        const rows = await listWikiOutline(call.userID, input.projectID, input.limit);
        return {
          pages: rows.map((r) => ({
            pageID: r.id,
            slug: r.slug,
            title: r.title,
            updatedAt: iso(r.updatedAt),
          })),
        };
      }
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
      await requireMember(call.userID, input.projectID);
      const queryText = requireArg(input.query, "query is required for wiki search");
      const pattern = `%${queryText.replace(/[\\%_]/g, "\\$&")}%`;
      const rows = await db()
        .select({
          pageID: knowledgePage.id,
          slug: knowledgePage.slug,
          title: knowledgePage.title,
          body: knowledgePage.currentBody,
          updatedAt: knowledgePage.updatedAt,
        })
        .from(knowledgePage)
        .where(
          and(
            eq(knowledgePage.projectId, input.projectID),
            eq(knowledgePage.state, "active"),
            or(
              ilike(knowledgePage.title, pattern),
              ilike(knowledgePage.slug, pattern),
              ilike(knowledgePage.currentBody, pattern),
            ),
          ),
        )
        .orderBy(desc(knowledgePage.updatedAt))
        .limit(Math.min(input.limit, 25));
      return {
        results: rows.map((r) => ({
          pageID: r.pageID,
          slug: r.slug,
          title: r.title,
          snippet: buildSnippet(r.body, queryText),
          updatedAt: iso(r.updatedAt),
        })),
      };
    },
  );

  const getTicketDetail = async (userID: string, ticketID: string) => {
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
    const authority = await requireMember(userID, row.projectId);
    const readRevisions = (kind: "requirement" | "document" | "technical_design", limit: number) =>
      conn
        .select({
          id: ticketRevision.id,
          ordinal: ticketRevision.ordinal,
          canonicalContent: ticketRevision.canonicalContent,
          createdAt: ticketRevision.createdAt,
        })
        .from(ticketRevision)
        .where(and(eq(ticketRevision.ticketId, row.id), eq(ticketRevision.kind, kind)))
        .orderBy(desc(ticketRevision.ordinal))
        .limit(limit);
    const [revisions, docs, designs, changes] = await Promise.all([
      readRevisions("requirement", 5),
      readRevisions("document", 1),
      authority.develop ? readRevisions("technical_design", 1) : [],
      authority.develop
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
    return {
      ticket: {
        ticketID: row.id,
        projectID: row.projectId,
        title: row.title,
        description: row.description,
        state: row.state,
        version: row.version,
        latestDocumentID: docs[0]?.id ?? null,
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
      },
      requirements: revisions.map((r) => ({ ...r, createdAt: iso(r.createdAt) })),
      technicalDesign: designs[0] ? { ...designs[0], createdAt: iso(designs[0].createdAt) } : null,
      changes: changes.map((c) => ({ ...c, createdAt: iso(c.createdAt) })),
    };
  };

  const saveTicketRequirements = async (
    userID: string,
    ticketID: string,
    input: TicketToolInput,
  ) => {
    const ticketsSvc = requireService(services.tickets, "Ticket write");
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
  };

  const handleTicketWrite = async (call: ExternalCallContext, input: TicketToolInput) => {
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
    if (input.action === "saveRequirements")
      return saveTicketRequirements(call.userID, ticketID, input);
    const ticketsSvc = requireService(services.tickets, "Ticket write");
    const revisionId = requireArg(
      input.requirementRevisionId,
      "requirementRevisionId (UUID of the saved requirement revision) is required to start implementation",
    );
    return ticketsSvc.implement(call.userID, ticketID, {
      commandId: input.commandId ?? crypto.randomUUID(),
      revisionId,
      ...(input.technicalDesignRevisionId
        ? { technicalDesignRevisionId: input.technicalDesignRevisionId }
        : {}),
      ...(input.codingReasoning ? { codingReasoning: input.codingReasoning } : {}),
    });
  };

  tool(
    "ticket",
    "List, inspect, create, update requirements on, or approve and start implementation for Project Tickets.",
    ticketToolInput,
    { readOnlyHint: false },
    async (input, call) => {
      if (input.action === "list") {
        const rows = await listProjectTickets(
          call.userID,
          requireArg(input.projectID, "projectID is required"),
          input.limit,
          input.state,
        );
        return {
          tickets: rows.map((r) => ({
            ticketID: r.id,
            title: r.title,
            state: r.state,
            version: r.version,
            updatedAt: iso(r.updatedAt),
          })),
        };
      }
      if (input.action === "get")
        return getTicketDetail(call.userID, requireArg(input.ticketID, "ticketID is required"));
      return handleTicketWrite(call, input);
    },
  );

  tool(
    "agents",
    "Inspect or manage Project Agents Studio (list repo agents/workflows/runs/evals, scaffold a new agent, update instructions, or run evals).",
    z.strictObject({
      action: z.enum(["list", "scaffoldAgent", "saveInstructions", "runEvals"]),
      projectID: z.uuid(),
      agentSlug: studioAgentSlugInput.optional(),
      scaffold: studioScaffoldAgentInput.optional(),
      instructions: studioSaveInstructionsInput.optional(),
      evalKey: z.string().trim().max(120).optional(),
    }),
    { readOnlyHint: false },
    async (input, call) => {
      const studio = requireService(services.studio, "Agents Studio");
      if (input.action === "list") return studio.snapshot(call.userID, input.projectID);
      call.requireWorkScope();
      if (input.action === "scaffoldAgent")
        return studio.scaffoldAgent(
          call.userID,
          input.projectID,
          requireArg(input.scaffold, "scaffold payload is required"),
        );
      const slug = requireArg(input.agentSlug, `agentSlug is required for ${input.action}`);
      return input.action === "saveInstructions"
        ? studio.saveInstructions(
            call.userID,
            input.projectID,
            slug,
            requireArg(input.instructions, "instructions payload is required").instructions,
          )
        : studio.runEvals(call.userID, input.projectID, slug, input.evalKey);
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
      const authority = await requireMember(call.userID, input.projectID);
      const conn = db();
      const visibilityScope = and(
        eq(ticketConversation.projectId, input.projectID),
        or(isNotNull(ticketConversation.ticketId), eq(ticketConversation.createdBy, call.userID)),
        or(isNull(ticketConversation.ticketId), isNull(ticket.trashedAt)),
      );
      if (input.action === "list") {
        const rows = await conn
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
      const conversationID = requireArg(
        input.conversationID,
        "conversationID is required to read messages",
      );
      const [conv] = await conn
        .select({
          id: ticketConversation.id,
          ticketId: ticketConversation.ticketId,
          space: ticketConversation.space,
          mode: ticketConversation.mode,
        })
        .from(ticketConversation)
        .leftJoin(ticket, eq(ticket.id, ticketConversation.ticketId))
        .where(and(eq(ticketConversation.id, conversationID), visibilityScope))
        .limit(1);
      if (!conv) throw new CommandError("not-found", "Conversation not found");
      const entries = await conn
        .select({
          id: conversationEntry.id,
          ordinal: conversationEntry.ordinal,
          actor: conversationEntry.actor,
          kind: conversationEntry.kind,
          body: conversationEntry.body,
          visibility: conversationEntry.visibility,
          createdAt: conversationEntry.createdAt,
        })
        .from(conversationEntry)
        .where(
          and(
            eq(conversationEntry.conversationId, conv.id),
            authority.develop ? undefined : eq(conversationEntry.visibility, "all"),
          ),
        )
        .orderBy(desc(conversationEntry.ordinal))
        .limit(input.limit);
      return {
        conversation: {
          conversationID: conv.id,
          ticketID: conv.ticketId,
          space: conv.space,
          mode: conv.mode,
        },
        entries: entries.reverse().map((e) => ({ ...e, createdAt: iso(e.createdAt) })),
      };
    },
  );

  tool(
    "setup",
    "Adopt an existing repository onto Kabiro Factory: scan repository paths for runtimes/CI/IaC/Agents/env, validate .kabiro/* & verification files against live schemas, or inspect Project setup readiness.",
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
}
