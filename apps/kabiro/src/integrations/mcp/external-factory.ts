import { and, asc, desc, eq, ilike, isNotNull, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import {
  change,
  conversationEntry,
  deployPromotion,
  deployTarget,
  developmentWorkspace,
  knowledgePage,
  monitoringIncident,
  project,
  projectAgent,
  projectRelease,
  requirementRevision,
  ticket,
  ticketConversation,
  ticketRevision,
} from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { implementationInput } from "#domain/change";
import { publishRelease } from "#domain/project";
import { projectAgentCreateInput, projectAgentUpdateInput } from "#domain/project-agents";
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { ExternalCallContext, ExternalToolContext } from "./external";

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function buildSnippet(body: string, rawQuery: string): string {
  const normalized = body.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const terms = rawQuery
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length >= 2);
  const lower = normalized.toLowerCase();
  const idx = terms.reduce((found, term) => (found !== -1 ? found : lower.indexOf(term)), -1);
  if (idx === -1) return normalized.slice(0, 220);
  const start = Math.max(0, idx - 60);
  const end = Math.min(normalized.length, idx + 180);
  return `${start > 0 ? "…" : ""}${normalized.slice(start, end)}${end < normalized.length ? "…" : ""}`;
}

export function registerFactoryTools({ services, tool }: ExternalToolContext) {
  const { database } = services;

  const requireMember = (userID: string, projectID: string) =>
    database.client.begin((sql) => projectAccessIn(sql, userID, projectID));
  const requireDev = (userID: string, projectID: string) =>
    database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, projectID));

  const getProjectOverview = async (userID: string, projectID: string) => {
    const authority = await requireMember(userID, projectID);
    const canOperateInfra = authority.develop || authority.manage;
    const db = drizzleTransaction(database.client);
    const [
      [proj],
      tickets,
      wikiPages,
      workspaces,
      agents,
      targets,
      promotions,
      releases,
      incidents,
    ] = await Promise.all([
      db
        .select({
          id: project.id,
          slug: project.slug,
          name: project.name,
          defaultBranch: project.defaultBranch,
          repositoryUrl: project.repositoryUrl,
        })
        .from(project)
        .where(eq(project.id, projectID))
        .limit(1),
      db
        .select({
          ticketID: ticket.id,
          title: ticket.title,
          state: ticket.state,
          updatedAt: ticket.updatedAt,
        })
        .from(ticket)
        .where(and(eq(ticket.projectId, projectID), isNull(ticket.trashedAt)))
        .orderBy(desc(ticket.updatedAt))
        .limit(20),
      db
        .select({
          pageID: knowledgePage.id,
          slug: knowledgePage.slug,
          title: knowledgePage.title,
        })
        .from(knowledgePage)
        .where(and(eq(knowledgePage.projectId, projectID), eq(knowledgePage.state, "active")))
        .orderBy(asc(knowledgePage.title))
        .limit(30),
      authority.develop
        ? db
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
        : Promise.resolve([]),
      db
        .select({
          id: projectAgent.id,
          slug: projectAgent.slug,
          name: projectAgent.name,
          modelId: projectAgent.modelId,
        })
        .from(projectAgent)
        .where(eq(projectAgent.projectId, projectID))
        .limit(20),
      canOperateInfra
        ? db
            .select({
              id: deployTarget.id,
              state: deployTarget.state,
              payload: deployTarget.payload,
            })
            .from(deployTarget)
            .where(and(eq(deployTarget.projectId, projectID), eq(deployTarget.state, "active")))
            .limit(10)
        : Promise.resolve([]),
      canOperateInfra
        ? db
            .select({
              id: deployPromotion.id,
              targetId: deployPromotion.targetId,
              state: deployPromotion.state,
              updatedAt: deployPromotion.updatedAt,
            })
            .from(deployPromotion)
            .where(eq(deployPromotion.projectId, projectID))
            .orderBy(desc(deployPromotion.updatedAt))
            .limit(10)
        : Promise.resolve([]),
      db
        .select({
          id: projectRelease.id,
          version: projectRelease.version,
          commitSha: projectRelease.commitSha,
          state: projectRelease.state,
          publishedAt: projectRelease.publishedAt,
        })
        .from(projectRelease)
        .where(eq(projectRelease.projectId, projectID))
        .orderBy(desc(projectRelease.publishedAt))
        .limit(5),
      db
        .select({
          id: monitoringIncident.id,
          title: monitoringIncident.title,
          state: monitoringIncident.state,
          ticketId: monitoringIncident.ticketId,
          lastSeenAt: monitoringIncident.lastSeenAt,
        })
        .from(monitoringIncident)
        .where(
          and(
            eq(monitoringIncident.projectId, projectID),
            ne(monitoringIncident.state, "delivered"),
          ),
        )
        .orderBy(desc(monitoringIncident.lastSeenAt))
        .limit(10),
    ]);
    if (!proj) throw new CommandError("not-found", "Project not found");
    return {
      project: proj,
      role: { developer: authority.develop, manager: authority.manage },
      tickets: tickets.map((row) => ({ ...row, updatedAt: iso(row.updatedAt) })),
      wikiPages,
      workspaces,
      agents,
      deployTargets: targets.map((t) => ({
        id: t.id,
        name: typeof t.payload["name"] === "string" ? t.payload["name"] : t.id,
        provider: typeof t.payload["provider"] === "string" ? t.payload["provider"] : null,
        environment: typeof t.payload["environment"] === "string" ? t.payload["environment"] : null,
      })),
      recentPromotions: promotions.map((p) => ({
        id: p.id,
        targetID: p.targetId,
        state: p.state,
        updatedAt: iso(p.updatedAt),
      })),
      releases: releases.map((r) => ({ ...r, publishedAt: iso(r.publishedAt) })),
      openIncidents: incidents.map((i) => ({ ...i, lastSeenAt: iso(i.lastSeenAt) })),
    };
  };

  // 1. projects (list | overview)
  tool(
    "projects",
    "List accessible Kabiro Projects or get a 1-call Project overview (Tickets, Wiki index, Workspaces, Agents, Deploy Targets, Releases, open Incidents) without starting compute or inference.",
    z.strictObject({
      action: z.enum(["list", "overview"]).default("list"),
      projectID: z.uuid().optional(),
    }),
    { readOnlyHint: true },
    async (input, call) => {
      if (input.action === "list") return { projects: await services.projects.list(call.userID) };
      if (!input.projectID) throw new CommandError("invalid", "projectID is required for overview");
      return getProjectOverview(call.userID, input.projectID);
    },
  );

  // 2. wiki (list | read | search)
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
      await requireMember(call.userID, input.projectID);
      const db = drizzleTransaction(database.client);
      if (input.action === "list") {
        const rows = await db
          .select({
            pageID: knowledgePage.id,
            slug: knowledgePage.slug,
            title: knowledgePage.title,
            updatedAt: knowledgePage.updatedAt,
          })
          .from(knowledgePage)
          .where(
            and(eq(knowledgePage.projectId, input.projectID), eq(knowledgePage.state, "active")),
          )
          .orderBy(asc(knowledgePage.title))
          .limit(input.limit);
        return { pages: rows.map((row) => ({ ...row, updatedAt: iso(row.updatedAt) })) };
      }
      if (input.action === "read") {
        if (!input.pageID && !input.slug) {
          throw new CommandError("invalid", "Provide pageID or slug to read a Wiki page");
        }
        const [page] = await db
          .select({
            pageID: knowledgePage.id,
            slug: knowledgePage.slug,
            title: knowledgePage.title,
            body: knowledgePage.currentBody,
            version: knowledgePage.version,
            updatedAt: knowledgePage.updatedAt,
          })
          .from(knowledgePage)
          .where(
            and(
              eq(knowledgePage.projectId, input.projectID),
              eq(knowledgePage.state, "active"),
              input.pageID
                ? eq(knowledgePage.id, input.pageID)
                : eq(knowledgePage.slug, input.slug ?? ""),
            ),
          )
          .limit(1);
        if (!page) throw new CommandError("not-found", "Wiki page not found");
        return { page: { ...page, updatedAt: iso(page.updatedAt) } };
      }
      if (!input.query) throw new CommandError("invalid", "query is required for wiki search");
      const pattern = `%${input.query.replace(/[\\%_]/g, "\\$&")}%`;
      const rows = await db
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
        results: rows.map((row) => ({
          pageID: row.pageID,
          slug: row.slug,
          title: row.title,
          snippet: buildSnippet(row.body, input.query ?? ""),
          updatedAt: iso(row.updatedAt),
        })),
      };
    },
  );

  const getTicketDetail = async (userID: string, ticketID: string) => {
    const db = drizzleTransaction(database.client);
    const [row] = await db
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
      .where(eq(ticket.id, ticketID))
      .limit(1);
    if (!row) throw new CommandError("not-found", "Ticket not found");
    const authority = await requireMember(userID, row.projectId);
    const [revisions, docs, designs, changes] = await Promise.all([
      db
        .select({
          id: requirementRevision.id,
          ordinal: requirementRevision.ordinal,
          canonicalContent: requirementRevision.canonicalContent,
          createdAt: requirementRevision.createdAt,
        })
        .from(requirementRevision)
        .where(eq(requirementRevision.ticketId, row.id))
        .orderBy(desc(requirementRevision.ordinal))
        .limit(5),
      db
        .select({ id: ticketRevision.id })
        .from(ticketRevision)
        .where(and(eq(ticketRevision.ticketId, row.id), eq(ticketRevision.kind, "document")))
        .orderBy(desc(ticketRevision.ordinal))
        .limit(1),
      authority.develop
        ? db
            .select({
              id: ticketRevision.id,
              ordinal: ticketRevision.ordinal,
              canonicalContent: ticketRevision.canonicalContent,
              createdAt: ticketRevision.createdAt,
            })
            .from(ticketRevision)
            .where(
              and(eq(ticketRevision.ticketId, row.id), eq(ticketRevision.kind, "technical_design")),
            )
            .orderBy(desc(ticketRevision.ordinal))
            .limit(1)
        : Promise.resolve([]),
      authority.develop
        ? db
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
        : Promise.resolve([]),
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

  const createTicket = async (
    userID: string,
    projectID: string | undefined,
    title: string | undefined,
    description: string | undefined,
    rawState: string | undefined,
  ) => {
    if (!projectID || !title) {
      throw new CommandError("invalid", "projectID and title are required to create a Ticket");
    }
    await requireMember(userID, projectID);
    const ticketID = crypto.randomUUID();
    const state = rawState === "ready" ? "ready" : "inbox";
    await database.client.begin((sql) =>
      insertInitialTicketIn(drizzleTransaction(sql), {
        id: ticketID,
        projectId: projectID,
        title,
        description: description ?? "",
        state,
        createdBy: userID,
      }),
    );
    return { ticket: { ticketID, projectID, title, description: description ?? "", state } };
  };

  const saveTicketRequirements = async (
    userID: string,
    ticketID: string,
    input: {
      commandId?: string | undefined;
      expectedVersion?: number | undefined;
      expectedDocumentId?: string | null | undefined;
      requirementRevisionId?: string | null | undefined;
      title?: string | undefined;
      description?: string | undefined;
      summary?: string | undefined;
      acceptanceCriteria?: string[] | undefined;
      nonGoals?: string[] | undefined;
    },
  ) => {
    if (!services.tickets) {
      throw new CommandError("unavailable", "Ticket write service is unavailable");
    }
    const current = await getTicketDetail(userID, ticketID);
    const title = input.title ?? current.ticket.title;
    const description = input.description ?? current.ticket.description;
    const hasRequirement =
      input.summary !== undefined ||
      input.acceptanceCriteria !== undefined ||
      input.nonGoals !== undefined;
    return services.tickets.save(userID, ticketID, {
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
      title,
      description,
      requirement: hasRequirement
        ? {
            summary: input.summary ?? "",
            acceptanceCriteria: input.acceptanceCriteria ?? [],
            nonGoals: input.nonGoals ?? [],
          }
        : null,
    });
  };

  const handleTicketWrite = async (
    call: ExternalCallContext,
    input: {
      action: "create" | "saveRequirements" | "implement";
      projectID?: string | undefined;
      ticketID?: string | undefined;
      state?: "inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done" | undefined;
      title?: string | undefined;
      description?: string | undefined;
      summary?: string | undefined;
      acceptanceCriteria?: string[] | undefined;
      nonGoals?: string[] | undefined;
      expectedVersion?: number | undefined;
      expectedDocumentId?: string | null | undefined;
      requirementRevisionId?: string | null | undefined;
      technicalDesignRevisionId?: string | undefined;
      codingReasoning?: z.output<typeof implementationInput.shape.codingReasoning> | undefined;
      commandId?: string | undefined;
    },
  ) => {
    call.requireWorkScope();
    if (input.action === "create") {
      return createTicket(
        call.userID,
        input.projectID,
        input.title,
        input.description,
        input.state,
      );
    }
    if (!input.ticketID) throw new CommandError("invalid", "ticketID is required");
    if (input.action === "saveRequirements") {
      return saveTicketRequirements(call.userID, input.ticketID, input);
    }
    if (!services.tickets) {
      throw new CommandError("unavailable", "Ticket write service is unavailable");
    }
    if (!input.requirementRevisionId) {
      throw new CommandError(
        "invalid",
        "requirementRevisionId (UUID of the saved requirement revision) is required to start implementation",
      );
    }
    return services.tickets.implement(call.userID, input.ticketID, {
      commandId: input.commandId ?? crypto.randomUUID(),
      revisionId: input.requirementRevisionId,
      ...(input.technicalDesignRevisionId
        ? { technicalDesignRevisionId: input.technicalDesignRevisionId }
        : {}),
      ...(input.codingReasoning ? { codingReasoning: input.codingReasoning } : {}),
    });
  };

  // 3. ticket (list | get | create | saveRequirements | implement)
  tool(
    "ticket",
    "List, inspect, create, update requirements on, or approve and start implementation for Project Tickets.",
    z.strictObject({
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
    }),
    { readOnlyHint: false },
    async (input, call) => {
      if (input.action === "list") {
        if (!input.projectID) throw new CommandError("invalid", "projectID is required");
        await requireMember(call.userID, input.projectID);
        const rows = await drizzleTransaction(database.client)
          .select({
            ticketID: ticket.id,
            title: ticket.title,
            state: ticket.state,
            version: ticket.version,
            updatedAt: ticket.updatedAt,
          })
          .from(ticket)
          .where(
            and(
              eq(ticket.projectId, input.projectID),
              isNull(ticket.trashedAt),
              ...(input.state ? [eq(ticket.state, input.state)] : []),
            ),
          )
          .orderBy(desc(ticket.updatedAt))
          .limit(input.limit);
        return { tickets: rows.map((r) => ({ ...r, updatedAt: iso(r.updatedAt) })) };
      }
      if (input.action === "get") {
        if (!input.ticketID) throw new CommandError("invalid", "ticketID is required");
        return getTicketDetail(call.userID, input.ticketID);
      }
      return handleTicketWrite(call, { ...input, action: input.action });
    },
  );

  // 4. agents (Agents Studio)
  tool(
    "agents",
    "Inspect or manage Project Agents Studio (list agents/workflows/runs/evals, create or update an agent, sync an agent from repo, or publish an agent to a repo PR).",
    z.strictObject({
      action: z.enum(["list", "createAgent", "updateAgent", "syncRepo", "publishToRepo"]),
      projectID: z.uuid(),
      agentID: z.uuid().optional(),
      create: projectAgentCreateInput.optional(),
      update: projectAgentUpdateInput.optional(),
      mastraRoot: z.string().trim().max(240).optional(),
    }),
    { readOnlyHint: false },
    async (input, call) => {
      if (!services.studio) {
        throw new CommandError("unavailable", "Agents Studio service is unavailable");
      }
      if (input.action === "list") {
        return services.studio.snapshot(call.userID, input.projectID);
      }
      call.requireWorkScope();
      if (input.action === "createAgent") {
        if (!input.create) throw new CommandError("invalid", "create payload is required");
        return services.studio.createAgent(call.userID, input.projectID, input.create);
      }
      if (!input.agentID) {
        throw new CommandError("invalid", `agentID is required for ${input.action}`);
      }
      if (input.action === "updateAgent") {
        if (!input.update) throw new CommandError("invalid", "update payload is required");
        return services.studio.updateAgent(
          call.userID,
          input.projectID,
          input.agentID,
          input.update,
        );
      }
      if (input.action === "syncRepo") {
        return services.studio.syncFromRepo(call.userID, input.projectID, input.agentID);
      }
      return services.studio.publishToRepo(
        call.userID,
        input.projectID,
        input.agentID,
        input.mastraRoot,
      );
    },
  );

  // 5. system (topology | incidents)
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
      if (input.action === "topology") {
        if (!services.topology) {
          throw new CommandError("unavailable", "System Topology service is unavailable");
        }
        return services.topology.snapshot(call.userID, input.projectID);
      }
      const rows = await drizzleTransaction(database.client)
        .select({
          id: monitoringIncident.id,
          title: monitoringIncident.title,
          state: monitoringIncident.state,
          ticketId: monitoringIncident.ticketId,
          lastSeenAt: monitoringIncident.lastSeenAt,
        })
        .from(monitoringIncident)
        .where(eq(monitoringIncident.projectId, input.projectID))
        .orderBy(desc(monitoringIncident.lastSeenAt))
        .limit(25);
      return { incidents: rows.map((r) => ({ ...r, lastSeenAt: iso(r.lastSeenAt) })) };
    },
  );

  const promoteNonProductionTarget = async (
    userID: string,
    projectID: string,
    promotionID: string,
    expectedPlanHash: string,
  ) => {
    if (!services.deployTargets) {
      throw new CommandError("unavailable", "Deploy Targets service is unavailable");
    }
    const db = drizzleTransaction(database.client);
    const [promo] = await db
      .select({ targetId: deployPromotion.targetId })
      .from(deployPromotion)
      .where(and(eq(deployPromotion.id, promotionID), eq(deployPromotion.projectId, projectID)))
      .limit(1);
    if (!promo) throw new CommandError("not-found", "Deploy promotion not found");
    const [target] = await db
      .select({ payload: deployTarget.payload })
      .from(deployTarget)
      .where(and(eq(deployTarget.id, promo.targetId), eq(deployTarget.projectId, projectID)))
      .limit(1);
    const env =
      typeof target?.payload["environment"] === "string" ? target.payload["environment"] : "";
    if (env.toLowerCase() === "production" || env.toLowerCase() === "prod") {
      throw new CommandError(
        "forbidden",
        "Production promotions require explicit human approval in Kabiro UI and cannot be applied unattended over MCP.",
      );
    }
    return services.deployTargets.approveAndApply(userID, projectID, promotionID, expectedPlanHash);
  };

  // 6. deploy (list | scaffold | plan | reconcile | promote)
  tool(
    "deploy",
    "Inspect Deploy Targets & Pulumi promotions, scaffold Pulumi TypeScript infra, run dry-run plans, reconcile status, or apply a non-production planned hash (production promotions always require human approval in Kabiro UI).",
    z.strictObject({
      action: z.enum(["list", "scaffold", "plan", "reconcile", "promote"]),
      projectID: z.uuid(),
      targetID: z.uuid().optional(),
      releaseID: z.uuid().optional(),
      promotionID: z.uuid().optional(),
      expectedPlanHash: z.string().trim().min(8).max(128).optional(),
    }),
    { readOnlyHint: false, destructiveHint: true },
    async (input, call) => {
      if (!services.deployTargets) {
        throw new CommandError("unavailable", "Deploy Targets service is unavailable");
      }
      if (input.action === "list") {
        return services.deployTargets.list(call.userID, input.projectID);
      }
      call.requireWorkScope();
      if (input.action === "scaffold") {
        if (!input.targetID) throw new CommandError("invalid", "targetID is required");
        return services.deployTargets.scaffoldInfra(call.userID, input.projectID, input.targetID);
      }
      if (input.action === "plan") {
        if (!input.targetID) throw new CommandError("invalid", "targetID is required");
        return services.deployTargets.plan(
          call.userID,
          input.projectID,
          input.targetID,
          input.releaseID,
        );
      }
      if (input.action === "reconcile") {
        if (!input.promotionID) throw new CommandError("invalid", "promotionID is required");
        return services.deployTargets.reconcile(call.userID, input.projectID, input.promotionID);
      }
      if (!input.promotionID || !input.expectedPlanHash) {
        throw new CommandError(
          "invalid",
          "promotionID and expectedPlanHash (from a completed dry-run plan) are required to promote",
        );
      }
      return promoteNonProductionTarget(
        call.userID,
        input.projectID,
        input.promotionID,
        input.expectedPlanHash,
      );
    },
  );

  // 7. releases (list | publish)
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
      if (!services.releases) {
        throw new CommandError("unavailable", "Releases service is unavailable");
      }
      if (input.action === "list") {
        return services.releases.view(call.userID, input.projectID);
      }
      call.requireWorkScope();
      if (!input.release) throw new CommandError("invalid", "release payload is required");
      return services.releases.publish(call.userID, input.projectID, input.release);
    },
  );

  // 8. conversations (list | read — ticket threads + own private Orchestrator threads)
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
      const db = drizzleTransaction(database.client);
      const visibilityScope = and(
        eq(ticketConversation.projectId, input.projectID),
        or(isNotNull(ticketConversation.ticketId), eq(ticketConversation.createdBy, call.userID)),
        or(isNull(ticketConversation.ticketId), isNull(ticket.trashedAt)),
      );
      if (input.action === "list") {
        const rows = await db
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
      if (!input.conversationID) {
        throw new CommandError("invalid", "conversationID is required to read messages");
      }
      const [conv] = await db
        .select({
          id: ticketConversation.id,
          ticketId: ticketConversation.ticketId,
          space: ticketConversation.space,
          mode: ticketConversation.mode,
        })
        .from(ticketConversation)
        .leftJoin(ticket, eq(ticket.id, ticketConversation.ticketId))
        .where(and(eq(ticketConversation.id, input.conversationID), visibilityScope))
        .limit(1);
      if (!conv) throw new CommandError("not-found", "Conversation not found");
      const entries = await db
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
            ...(authority.develop ? [] : [eq(conversationEntry.visibility, "all")]),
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

  // 9. setup (Smart Repo-to-Factory Adoption: scan | validate | readiness)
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
      if (!services.setup) throw new CommandError("unavailable", "Setup service is unavailable");
      if (input.action === "validate") {
        if (!input.files?.length) {
          throw new CommandError("invalid", "Provide files to validate");
        }
        return services.setup.validateFiles(input.files);
      }
      if (!input.projectID) throw new CommandError("invalid", "projectID is required");
      if (input.action === "readiness") {
        await requireMember(call.userID, input.projectID);
        return services.setup.readiness(call.userID, input.projectID);
      }
      await requireDev(call.userID, input.projectID);
      const paths =
        input.paths && input.paths.length > 0
          ? input.paths
          : services.setup.listRepoPaths
            ? await services.setup.listRepoPaths(call.userID, input.projectID)
            : [];
      return {
        projectID: input.projectID,
        scannedPathCount: paths.length,
        adoption: services.setup.scanAdoption(paths),
      };
    },
  );
}
