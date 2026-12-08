import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TableSchema } from "@rocicorp/zero";
import { addContextToQuery, asQueryInternals } from "@rocicorp/zero/bindings";
import { createZeroTableBuilder } from "drizzle-zero";
import {
  epic,
  knowledgePage,
  knowledgeRevision,
  project,
  projectMembership,
  ticket,
  ticketDependency,
} from "#db/schema";
import { zeroQueries } from "./index";
import { zeroSchema } from "./schema";

const repoRoot = resolve(import.meta.dir, "../../..");

function collectProductionSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectProductionSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function collectTablesFromAst(node: unknown, out: Set<string>) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectTablesFromAst(item, out);
    return;
  }
  const record = node as Record<string, unknown>;
  if (typeof record["table"] === "string") out.add(record["table"]);
  for (const value of Object.values(record)) collectTablesFromAst(value, out);
}

test("Zero includes exactly the seven rendered tables with Drizzle column identities and keys", () => {
  const models = {
    project,
    projectMembership,
    ticket,
    epic,
    ticketDependency,
    knowledgePage,
    knowledgeRevision,
  };
  expect(Object.keys(zeroSchema.tables)).toHaveLength(7);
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

test("Zero projections exclude provenance, generated bodies, lifecycle blobs and secrets", () => {
  for (const forbidden of [
    "systemLayout",
    "otelTopology",
    "deliveryQueueChangeId",
    "stagingPreview",
    "learningPolicy",
    "setupReadiness",
    "createdBy",
  ]) {
    expect(zeroSchema.tables.project.columns).not.toHaveProperty(forbidden);
  }
  expect(zeroSchema.tables.knowledgePage.columns).not.toHaveProperty("sourceCommitSha");
  expect(zeroSchema.tables.knowledgePage.columns).not.toHaveProperty("citations");
  expect(zeroSchema.tables.knowledgePage.columns).not.toHaveProperty("generatedBody");
  expect(zeroSchema.tables.knowledgePage.columns).not.toHaveProperty("currentBody");
  expect(zeroSchema.tables.knowledgeRevision.columns).toHaveProperty("body");
  expect(zeroSchema.tables.knowledgeRevision.columns).not.toHaveProperty("citations");
  expect(zeroSchema.tables.knowledgeRevision.columns).not.toHaveProperty("generatedBody");
  expect(zeroSchema.tables.knowledgeRevision.columns).not.toHaveProperty("sourceCommitSha");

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
      "learningPolicy",
      "systemLayout",
      "otelTopology",
      "setupReadiness",
      "stagingPreview",
    ]) {
      expect(table.columns).not.toHaveProperty(forbidden);
    }
  }
});

test("71-zero-publication.sql publishes every Zero table with an explicit PG 15+ column list matching projection.ts 1:1", () => {
  const sqlPath = resolve(repoRoot, "packages/db/native/71-zero-publication.sql");
  const sqlText = readFileSync(sqlPath, "utf8");
  const statements = sqlText
    .split(";")
    .map((chunk) =>
      chunk
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join(" ")
        .trim(),
    )
    .filter(Boolean);

  const published = new Map<string, string[]>();
  for (const statement of statements) {
    if (/^CREATE\s+PUBLICATION\s+kabiro_zero_publication\b/i.test(statement)) {
      // Must not attach bare tables inline in CREATE PUBLICATION without explicit column lists.
      expect(statement).not.toMatch(/\bFOR\s+ALL\s+TABLES\b/i);
      expect(statement).not.toMatch(/\bFOR\s+TABLE\b/i);
      continue;
    }
    const match =
      /^ALTER\s+PUBLICATION\s+kabiro_zero_publication\s+ADD\s+TABLE\s+(?:ONLY\s+)?([a-z_]+\.[a-z_]+)\s*(?:\(([^)]+)\))?$/i.exec(
        statement,
      );
    if (!match) {
      throw new Error(`Unexpected statement in 71-zero-publication.sql: ${statement}`);
    }
    const tableName = match[1];
    const columnList = match[2];
    // Bare ADD TABLE without an explicit PG 15+ column list is strictly forbidden.
    expect(columnList, `Missing explicit column list for ${tableName}`).toBeTruthy();
    const columns = (columnList ?? "")
      .split(",")
      .map((col) => col.trim())
      .filter(Boolean);
    expect(columns.length).toBeGreaterThan(0);
    expect(published.has(tableName ?? "")).toBe(false);
    published.set(tableName ?? "", columns);
  }

  const expectedTables = new Map<string, string[]>();
  for (const table of Object.values(zeroSchema.tables) as TableSchema[]) {
    const serverTable = table.serverName ?? table.name;
    const cols = Object.entries(table.columns)
      .map(([name, col]) => col.serverName ?? name)
      .sort();
    expectedTables.set(serverTable, cols);
  }

  expect([...published.keys()].sort()).toEqual([...expectedTables.keys()].sort());
  for (const [tableName, expectedColumns] of expectedTables) {
    expect(published.get(tableName)?.slice().sort()).toEqual(expectedColumns);
  }
});

test("every published Zero table is actively queried by at least one production UI file", () => {
  const uiRoot = resolve(repoRoot, "apps/kabiro/src");
  const files = collectProductionSourceFiles(uiRoot);
  const usedQueries = new Set<string>();
  const pattern = /\bzeroQueries\.([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\s*\(/g;

  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const match of content.matchAll(pattern)) {
      usedQueries.add(`${match[1]}.${match[2]}`);
    }
  }

  const sampleProjectId = "00000000-0000-4000-8000-000000000001";
  const samplePageId = "00000000-0000-4000-8000-000000000002";
  const sampleCtx = { userId: "00000000-0000-4000-8000-000000000004", systemManager: false };

  const queryAsts: Record<string, () => unknown> = {
    "projects.list": () =>
      asQueryInternals(addContextToQuery(zeroQueries.projects.list(), sampleCtx)).ast,
    "memberships.list": () =>
      asQueryInternals(addContextToQuery(zeroQueries.memberships.list(), sampleCtx)).ast,
    "epics.list": () =>
      asQueryInternals(
        addContextToQuery(zeroQueries.epics.list({ projectId: sampleProjectId }), sampleCtx),
      ).ast,
    "dependencies.list": () =>
      asQueryInternals(
        addContextToQuery(zeroQueries.dependencies.list({ projectId: sampleProjectId }), sampleCtx),
      ).ast,
    "tickets.active": () =>
      asQueryInternals(
        addContextToQuery(
          zeroQueries.tickets.active({ projectId: sampleProjectId, limit: 50 }),
          sampleCtx,
        ),
      ).ast,
    "tickets.history": () =>
      asQueryInternals(
        addContextToQuery(
          zeroQueries.tickets.history({ projectId: sampleProjectId, limit: 50 }),
          sampleCtx,
        ),
      ).ast,
    "tickets.trash": () =>
      asQueryInternals(
        addContextToQuery(
          zeroQueries.tickets.trash({ projectId: sampleProjectId, limit: 50 }),
          sampleCtx,
        ),
      ).ast,
    "tickets.prerequisites": () =>
      asQueryInternals(
        addContextToQuery(
          zeroQueries.tickets.prerequisites({ projectId: sampleProjectId }),
          sampleCtx,
        ),
      ).ast,
    "tickets.find": () =>
      asQueryInternals(
        addContextToQuery(
          zeroQueries.tickets.find({ projectId: sampleProjectId, text: "test" }),
          sampleCtx,
        ),
      ).ast,
    "knowledge.outline": () =>
      asQueryInternals(
        addContextToQuery(zeroQueries.knowledge.outline({ projectId: sampleProjectId }), sampleCtx),
      ).ast,
    "knowledge.page": () =>
      asQueryInternals(
        addContextToQuery(
          zeroQueries.knowledge.page({ projectId: sampleProjectId, pageId: samplePageId }),
          sampleCtx,
        ),
      ).ast,
  };

  const queriedTables = new Set<string>();
  for (const key of usedQueries) {
    const getAst = queryAsts[key];
    expect(getAst, `Unknown or untested production zeroQueries reference: ${key}`).toBeDefined();
    if (!getAst) continue;
    collectTablesFromAst(getAst(), queriedTables);
  }

  for (const tableName of Object.keys(zeroSchema.tables)) {
    expect(
      queriedTables.has(tableName),
      `Published Zero table "${tableName}" is not queried by any production UI file in apps/kabiro/src/`,
    ).toBe(true);
  }
});

test("active Zero queries enforce project membership and user ownership", () => {
  const projectId = "00000000-0000-4000-8000-000000000001";
  const pageId = "00000000-0000-4000-8000-000000000002";
  const userId = "00000000-0000-4000-8000-000000000004";
  type Ctx = { userId: string; systemManager: boolean };

  const projectScopedAsts: Array<(ctx: Ctx) => unknown> = [
    (ctx) => asQueryInternals(addContextToQuery(zeroQueries.projects.list(), ctx)).ast,
    (ctx) => asQueryInternals(addContextToQuery(zeroQueries.epics.list({ projectId }), ctx)).ast,
    (ctx) =>
      asQueryInternals(addContextToQuery(zeroQueries.dependencies.list({ projectId }), ctx)).ast,
    (ctx) =>
      asQueryInternals(addContextToQuery(zeroQueries.tickets.active({ projectId, limit: 50 }), ctx))
        .ast,
    (ctx) =>
      asQueryInternals(addContextToQuery(zeroQueries.knowledge.outline({ projectId }), ctx)).ast,
    (ctx) =>
      asQueryInternals(addContextToQuery(zeroQueries.knowledge.page({ projectId, pageId }), ctx))
        .ast,
  ];

  for (const getAst of projectScopedAsts) {
    const memberAst = JSON.stringify(getAst({ userId, systemManager: false }));
    expect(memberAst).toContain("projectMembership");
    expect(memberAst).toContain(userId);

    const managerAst = JSON.stringify(getAst({ userId, systemManager: true }));
    expect(managerAst).not.toContain("projectMembership");
  }

  for (const systemManager of [false, true]) {
    const membershipAst = JSON.stringify(
      asQueryInternals(addContextToQuery(zeroQueries.memberships.list(), { userId, systemManager }))
        .ast,
    );
    expect(membershipAst).toContain('"name":"userId"');
    expect(membershipAst).toContain(userId);
  }
});
