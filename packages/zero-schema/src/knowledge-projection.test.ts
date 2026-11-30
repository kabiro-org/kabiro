import { expect, test } from "bun:test";
import type { TableSchema } from "@rocicorp/zero";
import { addContextToQuery, asQueryInternals } from "@rocicorp/zero/bindings";
import { createZeroTableBuilder } from "drizzle-zero";
import {
  candidateReview,
  change,
  conversationEntry,
  deliveryApproval,
  developmentWorkspace,
  epic,
  knowledgePage,
  knowledgePageOutline,
  project,
  projectMembership,
  readVersion,
  requirementApproval,
  requirementRevision,
  runtimeAttempt,
  ticket,
  ticketConversation,
  ticketDependency,
  verification,
} from "#db/schema";
import { zeroQueries } from "./index";
import { zeroSchema } from "./schema";

test("Zero includes exactly the eighteen allowed tables with Drizzle column identities and keys", () => {
  const models = {
    project,
    projectMembership,
    ticket,
    epic,
    ticketDependency,
    knowledgePage,
    knowledgePageOutline,
    readVersion,
    ticketConversation,
    conversationEntry,
    requirementRevision,
    requirementApproval,
    change,
    developmentWorkspace,
    runtimeAttempt,
    verification,
    candidateReview,
    deliveryApproval,
  };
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
  expect(zeroSchema.tables.knowledgePage.columns).toHaveProperty("currentBody");
  expect(zeroSchema.tables.knowledgePageOutline.columns).not.toHaveProperty("currentBody");
  expect(zeroSchema.tables.knowledgePageOutline.columns).not.toHaveProperty("citations");
  expect(Object.keys(zeroSchema.tables.readVersion.columns).sort()).toEqual([
    "audience",
    "projectId",
    "resourceId",
    "revision",
    "scope",
  ]);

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
    "state",
    "ticketId",
    "version",
  ]);
  for (const secret of [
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
  for (const secret of ["runnerToken", "runnerJobHandle", "runnerId", "runnerUuid", "diagnosis"]) {
    expect(zeroSchema.tables.verification.columns).not.toHaveProperty(secret);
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
