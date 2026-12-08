import { expect, test } from "bun:test";
import type { TableSchema } from "@rocicorp/zero";
import { addContextToQuery, asQueryInternals } from "@rocicorp/zero/bindings";
import { createZeroTableBuilder } from "drizzle-zero";
import {
  candidateReview,
  change,
  conversationEntry,
  deliveryApproval,
  deployPromotion,
  deployTarget,
  developmentWorkspace,
  epic,
  inboxReceipt,
  knowledgePage,
  knowledgeRevision,
  libraryChoice,
  libraryItem,
  monitoringIncident,
  project,
  projectAgent,
  projectAgentEval,
  projectAgentRun,
  projectMembership,
  projectRelease,
  requirementRevision,
  reviewFeedback,
  reviewMessage,
  runtimeAttempt,
  stagingPromotion,
  ticket,
  ticketConversation,
  ticketDependency,
  ticketFollower,
  verification,
  workspaceCodingSession,
} from "#db/schema";
import { zeroQueries } from "./index";
import { zeroSchema } from "./schema";

test("Zero includes exactly the thirty-one allowed tables with Drizzle column identities and keys", () => {
  const models = {
    project,
    projectMembership,
    ticket,
    epic,
    ticketDependency,
    ticketFollower,
    inboxReceipt,
    knowledgePage,
    knowledgeRevision,
    ticketConversation,
    conversationEntry,
    requirementRevision,
    change,
    developmentWorkspace,
    workspaceCodingSession,
    runtimeAttempt,
    stagingPromotion,
    verification,
    candidateReview,
    reviewFeedback,
    reviewMessage,
    deliveryApproval,
    projectAgent,
    projectAgentEval,
    projectAgentRun,
    deployTarget,
    deployPromotion,
    projectRelease,
    monitoringIncident,
    libraryItem,
    libraryChoice,
  };
  expect(Object.keys(zeroSchema.tables)).toHaveLength(31);
  expect(Object.keys(zeroSchema.tables).sort()).toEqual(Object.keys(models).sort());
  for (const [name, model] of Object.entries(models)) {
    const generated: TableSchema = zeroSchema.tables[name as keyof typeof models];
    const native = createZeroTableBuilder(name, model, undefined, false, undefined, true)
      .schema as TableSchema;
    expect(generated.serverName).toBe(native.serverName);
    expect(generated.primaryKey).toEqual(native.primaryKey);
    for (const [columnName, column] of Object.entries(generated.columns)) {
      const source = native.columns[columnName];
      if (!source) throw new Error(`Projected column is absent from Drizzle: ${columnName}`);
      expect(column.type).toBe(source.type);
      expect(column.serverName ?? columnName).toBe(source.serverName ?? columnName);
    }
  }
});

test("shared Wiki, conversation, requirement and change projections exclude provenance and runtime secrets", () => {
  expect(zeroSchema.tables.knowledgePage.columns).not.toHaveProperty("sourceCommitSha");
  expect(zeroSchema.tables.knowledgePage.columns).not.toHaveProperty("citations");
  expect(zeroSchema.tables.knowledgePage.columns).not.toHaveProperty("generatedBody");
  expect(zeroSchema.tables.knowledgePage.columns).not.toHaveProperty("currentBody");
  expect(zeroSchema.tables.knowledgeRevision.columns).toHaveProperty("body");
  expect(zeroSchema.tables.knowledgeRevision.columns).not.toHaveProperty("citations");
  expect(zeroSchema.tables.knowledgeRevision.columns).not.toHaveProperty("generatedBody");

  expect(zeroSchema.tables.conversationEntry.columns).not.toHaveProperty("citations");
  expect(Object.keys(zeroSchema.tables.conversationEntry.columns).sort()).toEqual([
    "actor",
    "body",
    "conversationId",
    "createdAt",
    "createdBy",
    "id",
    "inReplyToEntryId",
    "kind",
    "mode",
    "ordinal",
    "payload",
    "requirementRevisionId",
    "visibility",
  ]);

  expect(Object.keys(zeroSchema.tables.ticketConversation.columns).sort()).toEqual([
    "activeCodingContextId",
    "createdAt",
    "createdBy",
    "id",
    "mode",
    "projectId",
    "ticketId",
    "updatedAt",
    "version",
  ]);

  expect(Object.keys(zeroSchema.tables.requirementRevision.columns).sort()).toEqual([
    "canonicalContent",
    "contentDigest",
    "createdAt",
    "createdBy",
    "id",
    "ordinal",
    "ticketId",
  ]);

  for (const forbidden of [
    "meta",
    "deliveryWaitingSha",
    "deliveryWaitingPolicyId",
    "requirementApprovalId",
  ]) {
    expect(zeroSchema.tables.change.columns).not.toHaveProperty(forbidden);
  }
  expect(Object.keys(zeroSchema.tables.change.columns).sort()).toEqual([
    "baseSha",
    "branchName",
    "cancelRequestedAt",
    "cancelledAt",
    "createdAt",
    "createdBy",
    "failure",
    "id",
    "projectId",
    "runtimeAttemptId",
    "sessionActiveTurnId",
    "sessionState",
    "sessionStopPending",
    "state",
    "ticketId",
    "version",
    "writerEpoch",
    "writerState",
    "writerUserId",
  ]);
  for (const secret of [
    "meta",
    "parentConnectorTokenHash",
    "bindingIntent",
    "observation",
    "checkpoint",
    "atespace",
    "actorName",
    "actorUid",
  ]) {
    expect(zeroSchema.tables.runtimeAttempt.columns).not.toHaveProperty(secret);
  }
  for (const secret of [
    "meta",
    "runnerToken",
    "runnerJobHandle",
    "runnerId",
    "runnerUuid",
    "diagnosis",
  ]) {
    expect(zeroSchema.tables.verification.columns).not.toHaveProperty(secret);
  }

  for (const forbidden of ["knowledgeDocs", "revisions"]) {
    expect(zeroSchema.tables.projectAgent.columns).not.toHaveProperty(forbidden);
  }
  for (const forbidden of ["steps", "outputText"]) {
    expect(zeroSchema.tables.projectAgentRun.columns).not.toHaveProperty(forbidden);
  }
  expect(zeroSchema.tables.deployTarget.columns).not.toHaveProperty("payload");
  for (const forbidden of ["activeKey", "payload", "result"]) {
    expect(zeroSchema.tables.deployPromotion.columns).not.toHaveProperty(forbidden);
  }
  for (const forbidden of [
    "meta",
    "ownerToken",
    "ownerExpiresAt",
    "modelConnection",
    "policySnapshot",
    "skillAssignment",
    "context",
    "diagnosis",
    "payloadDigest",
  ]) {
    expect(zeroSchema.tables.monitoringIncident.columns).not.toHaveProperty(forbidden);
  }
  for (const forbidden of ["activeKey", "idempotencyKey"]) {
    expect(zeroSchema.tables.stagingPromotion.columns).not.toHaveProperty(forbidden);
  }
  for (const forbidden of ["modelConnection", "activePromptId", "cachedMessages"]) {
    expect(zeroSchema.tables.workspaceCodingSession.columns).not.toHaveProperty(forbidden);
  }
  for (const forbidden of ["secretKey", "credentialEpoch", "tools", "projectGrants"]) {
    expect(zeroSchema.tables.libraryItem.columns).not.toHaveProperty(forbidden);
  }

  for (const table of Object.values(zeroSchema.tables)) {
    for (const forbidden of [
      "citations",
      "sourceCommitSha",
      "generatedBody",
      "parentConnectorTokenHash",
      "bindingIntent",
      "observation",
      "checkpoint",
      "runnerToken",
      "runnerJobHandle",
      "secretKey",
      "secretDigest",
      "credentialEpoch",
      "projectGrants",
      "ownerToken",
      "ownerExpiresAt",
      "modelConnection",
      "policySnapshot",
      "skillAssignment",
      "activeKey",
      "idempotencyKey",
      "activePromptId",
      "cachedMessages",
      "knowledgeDocs",
      "revisions",
      "outputText",
      "steps",
    ]) {
      expect(table.columns).not.toHaveProperty(forbidden);
    }
  }
});

test("offline Zero queries enforce project membership and private draft conversation ownership", () => {
  const projectId = "00000000-0000-4000-8000-000000000001";
  const conversationId = "00000000-0000-4000-8000-000000000002";
  const ticketId = "00000000-0000-4000-8000-000000000003";
  const userId = "00000000-0000-4000-8000-000000000004";

  const memberConversations = JSON.stringify(
    asQueryInternals(
      addContextToQuery(zeroQueries.conversations.byProject({ projectId }), {
        userId,
        systemManager: false,
      }),
    ).ast,
  );
  expect(memberConversations).toContain("projectMembership");
  expect(memberConversations).toContain(projectId);
  expect(memberConversations).toContain(userId);
  expect(memberConversations).toContain('"name":"ticketId"');
  expect(memberConversations).toContain('"name":"createdBy"');

  const managerConversations = JSON.stringify(
    asQueryInternals(
      addContextToQuery(zeroQueries.conversations.byProject({ projectId }), {
        userId,
        systemManager: true,
      }),
    ).ast,
  );
  expect(managerConversations).not.toContain("projectMembership");
  expect(managerConversations).toContain('"name":"ticketId"');
  expect(managerConversations).toContain('"name":"createdBy"');
  expect(managerConversations).toContain(userId);

  const memberEntries = JSON.stringify(
    asQueryInternals(
      addContextToQuery(zeroQueries.conversations.entries({ conversationId }), {
        userId,
        systemManager: false,
      }),
    ).ast,
  );
  expect(memberEntries).toContain("ticketConversation");
  expect(memberEntries).toContain("projectMembership");
  expect(memberEntries).toContain(conversationId);
  expect(memberEntries).toContain(userId);
  expect(memberEntries).toContain('"ordinal","asc"');

  const managerEntries = JSON.stringify(
    asQueryInternals(
      addContextToQuery(zeroQueries.conversations.entries({ conversationId }), {
        userId,
        systemManager: true,
      }),
    ).ast,
  );
  expect(managerEntries).toContain("ticketConversation");
  expect(managerEntries).not.toContain("projectMembership");
  expect(managerEntries).toContain('"name":"createdBy"');

  const memberRequirements = JSON.stringify(
    asQueryInternals(
      addContextToQuery(zeroQueries.requirements.byTicket({ ticketId }), {
        userId,
        systemManager: false,
      }),
    ).ast,
  );
  expect(memberRequirements).toContain('"table":"ticket"');
  expect(memberRequirements).toContain("projectMembership");
  expect(memberRequirements).toContain(ticketId);
  expect(memberRequirements).toContain(userId);
  expect(memberRequirements).toContain('"ordinal","desc"');

  const managerRequirements = JSON.stringify(
    asQueryInternals(
      addContextToQuery(zeroQueries.requirements.byTicket({ ticketId }), {
        userId,
        systemManager: true,
      }),
    ).ast,
  );
  expect(managerRequirements).not.toContain("projectMembership");
  expect(managerRequirements).toContain('"ordinal","desc"');

  const memberChanges = JSON.stringify(
    asQueryInternals(
      addContextToQuery(zeroQueries.changes.byProject({ projectId }), {
        userId,
        systemManager: false,
      }),
    ).ast,
  );
  expect(memberChanges).toContain("projectMembership");
  expect(memberChanges).toContain(projectId);
  expect(memberChanges).toContain(userId);
  expect(memberChanges).toContain('"createdAt","desc"');

  const managerChanges = JSON.stringify(
    asQueryInternals(
      addContextToQuery(zeroQueries.changes.byProject({ projectId }), {
        userId,
        systemManager: true,
      }),
    ).ast,
  );
  expect(managerChanges).not.toContain("projectMembership");
});

test.each([
  {
    name: "deploy.targetsByProject",
    ast: (projectId: string, ctx: { userId: string; systemManager: boolean }) =>
      JSON.stringify(
        asQueryInternals(addContextToQuery(zeroQueries.deploy.targetsByProject({ projectId }), ctx))
          .ast,
      ),
  },
  {
    name: "deploy.promotionsByProject",
    ast: (projectId: string, ctx: { userId: string; systemManager: boolean }) =>
      JSON.stringify(
        asQueryInternals(
          addContextToQuery(zeroQueries.deploy.promotionsByProject({ projectId }), ctx),
        ).ast,
      ),
  },
])("$name restricts non-systemManager reads to developers or project managers", ({ ast }) => {
  const projectId = "00000000-0000-4000-8000-000000000001";
  const userId = "00000000-0000-4000-8000-000000000004";
  const memberAst = ast(projectId, { userId, systemManager: false });
  expect(memberAst).toContain("projectMembership");
  expect(memberAst).toContain(userId);
  expect(memberAst).toContain('"value":"developer"');
  expect(memberAst).toContain('"name":"manageProject"');
  expect(memberAst).toContain('"value":true');
  expect(memberAst).not.toContain("product-contributor");

  const managerAst = ast(projectId, { userId, systemManager: true });
  expect(managerAst).not.toContain("projectMembership");
});

test.each([
  {
    name: "inbox.myFollowers",
    ast: (_projectId: string, ctx: { userId: string; systemManager: boolean }) =>
      JSON.stringify(asQueryInternals(addContextToQuery(zeroQueries.inbox.myFollowers(), ctx)).ast),
    ownerColumn: "userId",
  },
  {
    name: "inbox.myReceipts",
    ast: (_projectId: string, ctx: { userId: string; systemManager: boolean }) =>
      JSON.stringify(asQueryInternals(addContextToQuery(zeroQueries.inbox.myReceipts(), ctx)).ast),
    ownerColumn: "userId",
  },
  {
    name: "coding.personalSessionsByProject",
    ast: (projectId: string, ctx: { userId: string; systemManager: boolean }) =>
      JSON.stringify(
        asQueryInternals(
          addContextToQuery(zeroQueries.coding.personalSessionsByProject({ projectId }), ctx),
        ).ast,
      ),
    ownerColumn: "ownerUserId",
  },
  {
    name: "library.itemsByProject",
    ast: (projectId: string, ctx: { userId: string; systemManager: boolean }) =>
      JSON.stringify(
        asQueryInternals(addContextToQuery(zeroQueries.library.itemsByProject({ projectId }), ctx))
          .ast,
      ),
    ownerColumn: "ownerId",
  },
  {
    name: "library.choicesByProject",
    ast: (projectId: string, ctx: { userId: string; systemManager: boolean }) =>
      JSON.stringify(
        asQueryInternals(
          addContextToQuery(zeroQueries.library.choicesByProject({ projectId }), ctx),
        ).ast,
      ),
    ownerColumn: "userId",
  },
])("$name enforces personal ownership even for systemManager", ({ ast, ownerColumn }) => {
  const projectId = "00000000-0000-4000-8000-000000000001";
  const userId = "00000000-0000-4000-8000-000000000004";
  for (const systemManager of [false, true]) {
    const serialized = ast(projectId, { userId, systemManager });
    expect(serialized).toContain(`"name":"${ownerColumn}"`);
    expect(serialized).toContain(userId);
  }
});

test("bounded queries apply default and explicit limits", () => {
  const projectId = "00000000-0000-4000-8000-000000000001";
  const ctx = { userId: "00000000-0000-4000-8000-000000000004", systemManager: false };

  expect(
    asQueryInternals(addContextToQuery(zeroQueries.projectAgents.runsByProject({ projectId }), ctx))
      .ast.limit,
  ).toBe(120);
  expect(
    asQueryInternals(
      addContextToQuery(zeroQueries.projectAgents.runsByProject({ projectId, limit: 25 }), ctx),
    ).ast.limit,
  ).toBe(25);
  expect(
    asQueryInternals(
      addContextToQuery(zeroQueries.monitoring.incidentsByProject({ projectId }), ctx),
    ).ast.limit,
  ).toBe(50);
  expect(
    asQueryInternals(
      addContextToQuery(zeroQueries.monitoring.incidentsByProject({ projectId, limit: 15 }), ctx),
    ).ast.limit,
  ).toBe(15);
  expect(
    asQueryInternals(addContextToQuery(zeroQueries.deploy.promotionsByProject({ projectId }), ctx))
      .ast.limit,
  ).toBe(50);
});
