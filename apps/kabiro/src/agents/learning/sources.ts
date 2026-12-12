import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  like,
  notExists,
  notInArray,
  notLike,
  or,
  sql as typedSQL,
} from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  knowledgePage,
  knowledgeRevision,
  monitoringHook,
  monitoringIncident,
  project,
  runtimeAttempt,
  learningCase as savedCase,
  usageOperation,
} from "#db/schema";
import { type LearningCase, sampleLearningCase } from "#domain/learning";
import {
  createPrivateObjects,
  objectStorageConfigured,
  type PrivateObjects,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { readNativeToolEvidence } from "./native-tool-evidence";
import {
  collectTurnEvidence,
  createEvidenceCollector,
  type EvidenceCollector,
  type LearningDatabase,
  type LearningDrizzle,
  type LearningSourceCursor,
  parseEvidenceSource,
  type SnapshotMetadata,
  type SourceOperation,
} from "./sources-turn";
import { learningAuthorityIn, learningEnabledIn, storeLearningCaseSnapshot } from "./support";

export type { LearningSourceCursor } from "./sources-turn";

const nativeArchiveGraceMS = 5 * 60_000;
const asStr = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
const asOptStr = (v: unknown) => (typeof v === "string" ? v : null);
const asOptNum = (v: unknown) => (typeof v === "number" ? v : null);

function recentWikiCandidates(
  rows: readonly { id: string; knowledgeState: Record<string, unknown> }[],
  cutoffMs: number,
) {
  const candidates: Array<{
    id: string;
    projectId: string;
    userId: string | null;
    settledAt: Date;
    cursorAt: string;
  }> = [];
  for (const row of rows) {
    const raw = row.knowledgeState?.["generations"];
    if (!Array.isArray(raw)) continue;
    for (const entry of raw as Array<Record<string, unknown>>) {
      const genId = asOptStr(entry["id"]);
      const completedAt = asOptStr(entry["completedAt"]);
      const ms = completedAt ? Date.parse(completedAt) : Number.NaN;
      if (!genId || !completedAt || Number.isNaN(ms) || ms <= cutoffMs) continue;
      candidates.push({
        id: `wiki:${genId}`,
        projectId: row.id,
        userId: asOptStr(entry["createdBy"]),
        settledAt: new Date(ms),
        cursorAt: completedAt,
      });
    }
  }
  return candidates.sort(
    (a, b) => a.settledAt.getTime() - b.settledAt.getTime() || a.id.localeCompare(b.id),
  );
}

async function queryDueWikiOperations(db: LearningDrizzle) {
  const projects = await db
    .select({ id: project.id, knowledgeState: project.knowledgeState })
    .from(project)
    .where(
      and(
        typedSQL`COALESCE((${project.learningPolicy}->'project'->>'enabled')::boolean, true) <> false`,
        typedSQL`EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(${project.knowledgeState}->'generations', '[]'::jsonb)) AS gen WHERE (gen->>'completedAt') IS NOT NULL AND (gen->>'completedAt')::timestamptz > now() - interval '3 days')`,
      ),
    );
  const due = [];
  for (const c of recentWikiCandidates(projects, Date.now() - 3 * 24 * 60 * 60 * 1000)) {
    if (due.length >= 20) break;
    const [[existing], [usage]] = await Promise.all([
      db
        .select({ id: savedCase.id })
        .from(savedCase)
        .where(or(eq(savedCase.id, c.id), like(savedCase.id, `${c.id}:%`)))
        .limit(1),
      db
        .select({ id: usageOperation.id })
        .from(usageOperation)
        .where(
          and(
            eq(usageOperation.purpose, "wiki"),
            eq(usageOperation.projectId, c.projectId),
            isNotNull(usageOperation.settledAt),
            like(usageOperation.id, `${c.id}:%`),
          ),
        )
        .limit(1),
    ]);
    if (!existing && usage)
      due.push({
        ...c,
        purpose: "wiki",
        outcome: "completed" as SourceOperation["outcome"],
        wiki: true,
      });
  }
  return due;
}

async function queryDueOperations(db: LearningDrizzle, cursor: LearningSourceCursor | null) {
  const [usageRows, wikiRows] = await Promise.all([
    db
      .select({
        id: usageOperation.id,
        projectId: usageOperation.projectId,
        userId: usageOperation.userId,
        purpose: usageOperation.purpose,
        outcome: usageOperation.outcome,
        settledAt: usageOperation.settledAt,
        cursorAt: typedSQL<string>`${usageOperation.settledAt}::text`.as("cursorAt"),
        wiki: typedSQL<boolean>`false`.as("wiki"),
      })
      .from(usageOperation)
      .where(
        and(
          isNotNull(usageOperation.settledAt),
          isNotNull(usageOperation.projectId),
          isNotNull(usageOperation.userId),
          notInArray(usageOperation.purpose, ["probe", "learning"]),
          notLike(usageOperation.id, "wiki:%"),
          notExists(
            db
              .select({ id: project.id })
              .from(project)
              .where(
                and(
                  eq(project.id, usageOperation.projectId),
                  typedSQL<boolean>`(${project.learningPolicy}->'project'->>'enabled')::boolean = false`,
                ),
              ),
          ),
          cursor
            ? typedSQL`(${usageOperation.settledAt},${usageOperation.id}) > (${cursor.at}::timestamptz,${cursor.id})`
            : undefined,
          notExists(
            db
              .select({ id: savedCase.id })
              .from(savedCase)
              .where(eq(savedCase.id, usageOperation.id)),
          ),
        ),
      )
      .orderBy(asc(usageOperation.settledAt), asc(usageOperation.id))
      .limit(100),
    queryDueWikiOperations(db),
  ]);
  return [...usageRows, ...wikiRows].sort(
    (a, b) =>
      (a.settledAt?.getTime() ?? 0) - (b.settledAt?.getTime() ?? 0) || a.id.localeCompare(b.id),
  );
}

async function authorizedForCaseIn(
  sql: DatabaseTransaction,
  reviewerId: string,
  snapshot: LearningCase,
) {
  if (!(await learningEnabledIn(sql, snapshot.projectId, snapshot.ownerId))) return false;
  try {
    await learningAuthorityIn(sql, reviewerId, {
      ...snapshot,
      managerOnly: snapshot.activity === "setup",
    });
    return true;
  } catch (cause) {
    if (cause instanceof CommandError) return false;
    throw cause;
  }
}

async function resolveNativeToolEvidence(
  database: LearningDatabase,
  snapshot: LearningCase,
  nativeTurnID: string,
  reviewerId: string,
  objects: PrivateObjects,
) {
  const admitted = await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    if (!(await authorizedForCaseIn(sql, reviewerId, snapshot))) return null;
    const [existing] = await db
      .select({ id: savedCase.id })
      .from(savedCase)
      .where(eq(savedCase.id, snapshot.id));
    if (existing) return null;
    const archive = typedSQL`${agentTurn.meta}->'sessionArchive'`;
    const [saved] = await db
      .select({
        turnID: agentTurn.id,
        runtimeAttemptID: typedSQL<string>`(${archive}->>'runtimeAttemptID')::uuid`,
        sessionID: typedSQL<string>`${archive}->>'sessionID'`,
        promptID: typedSQL<string>`${archive}->>'promptID'`,
        throughMessageID: typedSQL<string | null>`${archive}->>'throughMessageID'`,
        source: typedSQL<Record<string, unknown>>`${archive}->'sourceRefs'`,
        key: typedSQL<string | null>`${archive}->>'storageKey'`,
        sha256: typedSQL<string | null>`${archive}->>'digest'`,
        producerVersion: typedSQL<string | null>`${archive}->>'producerVersion'`,
      })
      .from(agentTurn)
      .innerJoin(
        runtimeAttempt,
        and(
          eq(
            typedSQL<string>`${runtimeAttempt.id}::text`,
            typedSQL<string>`${archive}->>'runtimeAttemptID'`,
          ),
          eq(runtimeAttempt.changeId, agentTurn.changeId),
          eq(runtimeAttempt.projectId, agentTurn.projectId),
        ),
      )
      .where(
        and(
          eq(agentTurn.id, nativeTurnID),
          eq(agentTurn.projectId, snapshot.projectId),
          eq(agentTurn.state, "completed"),
          typedSQL`${agentTurn.authority}->>'mode'='build'`,
          typedSQL`${agentTurn.meta} ? 'sessionArchive'`,
          eq(typedSQL<string>`${archive}->>'state'`, "saved"),
          eq(
            typedSQL<string>`${agentTurn.codingRuntimeAttemptId}::text`,
            typedSQL<string>`${archive}->>'runtimeAttemptID'`,
          ),
          eq(agentTurn.codingSessionId, typedSQL<string>`${archive}->>'sessionID'`),
          eq(agentTurn.codingPromptId, typedSQL<string>`${archive}->>'promptID'`),
        ),
      );
    const age = Date.now() - Date.parse(snapshot.settledAt);
    if (!saved && age >= 0 && age < nativeArchiveGraceMS) return null;
    return { saved };
  });
  if (!admitted) return null;
  const s = admitted.saved;
  return readNativeToolEvidence(
    nativeTurnID,
    s &&
      s.throughMessageID !== null &&
      s.key !== null &&
      s.sha256 !== null &&
      s.producerVersion !== null
      ? {
          ...s,
          throughMessageID: s.throughMessageID,
          key: s.key,
          sha256: s.sha256,
          producerVersion: s.producerVersion,
        }
      : undefined,
    objects,
  );
}

async function collectMonitoringEvidence(
  db: LearningDrizzle,
  operation: SourceOperation,
  incidentId: string,
  collector: EvidenceCollector,
): Promise<SnapshotMetadata | null> {
  const [incident] = await db
    .select({
      state: monitoringIncident.state,
      title: monitoringIncident.title,
      instructions: typedSQL<
        string | null
      >`CASE WHEN jsonb_typeof(${monitoringIncident.meta}->'policySnapshot') = 'object' THEN ${monitoringIncident.meta}->'policySnapshot'->>'instructions' ELSE ${monitoringHook.instructions} END`,
      payloadDigest: typedSQL<string | null>`${monitoringIncident.meta}->>'payloadDigest'`,
      diagnosis: typedSQL<unknown>`${monitoringIncident.meta}->'diagnosis'`,
      reason: monitoringIncident.reason,
      assignment: typedSQL<
        Record<string, unknown>
      >`jsonb_build_object('revisionIds',${monitoringIncident.meta}->'skillAssignment'->'revisionIds','requiredRevisionIds',${monitoringIncident.meta}->'skillAssignment'->'requiredRevisionIds','codeAccess',${monitoringIncident.meta}->'skillAssignment'->'codeAccess')`,
      policyId: monitoringIncident.policyId,
      hookId: monitoringHook.id,
      version: monitoringHook.version,
      current: eq(monitoringHook.policyId, monitoringIncident.policyId),
    })
    .from(monitoringIncident)
    .innerJoin(monitoringHook, eq(monitoringHook.id, monitoringIncident.hookId))
    .where(
      and(
        eq(monitoringIncident.id, incidentId),
        eq(monitoringIncident.projectId, operation.projectId),
        isNotNull(monitoringIncident.settledAt),
      ),
    );
  if (!incident) return null;
  const assignment = incident.assignment as Record<string, unknown> | null;
  const diagnosis = incident.diagnosis as Record<string, unknown> | null;
  const developerOnly =
    assignment?.["codeAccess"] === true ||
    (Array.isArray(diagnosis?.["code"]) && diagnosis["code"].length > 0);
  collector.add(`input:${incidentId}:task`, "task", {
    title: incident.title,
    instructions: incident.instructions,
  });
  collector.add(
    `input:${incidentId}:outcome`,
    "outcome",
    { state: incident.state, diagnosis: incident.diagnosis, reason: incident.reason },
    8_000,
  );
  collector.add(`input:${incidentId}:configuration`, "configuration", {
    policyId: incident.policyId,
    payloadDigest: incident.payloadDigest,
    revisionIds: assignment?.["revisionIds"],
    requiredRevisionIds: assignment?.["requiredRevisionIds"],
    codeAccess: assignment?.["codeAccess"],
    omitted: "Raw webhook context and private admission context are not shared work evidence.",
  });
  if (incident.current)
    collector.editable(
      {
        kind: "input",
        id: incident.hookId,
        revisionId: incident.policyId,
        version: incident.version,
        field: "instructions",
      },
      `input:${incidentId}:task`,
      incident.instructions,
    );
  return {
    ownerId: null,
    developerOnly,
    activity: "input",
    outcome: operation.outcome,
    settledAt: operation.settledAt,
    nativeTurnID: null,
  };
}

async function collectWikiEvidence(
  db: LearningDrizzle,
  operation: SourceOperation,
  generationId: string,
  collector: EvidenceCollector,
): Promise<SnapshotMetadata | null> {
  const [projectRow] = await db
    .select({ knowledgeState: project.knowledgeState })
    .from(project)
    .where(eq(project.id, operation.projectId));
  const raw = projectRow?.knowledgeState?.["generations"];
  const found = Array.isArray(raw)
    ? (raw as Array<Record<string, unknown>>).find(
        (e) => e["id"] === generationId && typeof e["completedAt"] === "string",
      )
    : undefined;
  if (!found || typeof found["completedAt"] !== "string") return null;
  const generation = {
    state: asStr(found["state"]),
    commit: asStr(found["sourceCommitSha"]),
    failure: asOptStr(found["failure"]),
    pages: asOptNum(found["pageCount"]),
    conflicts: asOptNum(found["conflictCount"]),
  };
  collector.add(`wiki:${generationId}:outcome`, "outcome", generation);
  const revIds = Array.isArray(found["revisionIds"])
    ? found["revisionIds"].filter((v): v is string => typeof v === "string")
    : [];
  const revisions = await db
    .select({
      id: knowledgeRevision.id,
      title: knowledgeRevision.title,
      body: knowledgeRevision.body,
      commit: knowledgeRevision.sourceCommitSha,
      pageId: knowledgePage.id,
      version: knowledgePage.version,
    })
    .from(knowledgeRevision)
    .leftJoin(
      knowledgePage,
      and(
        eq(knowledgePage.id, knowledgeRevision.pageId),
        eq(knowledgePage.currentRevisionId, knowledgeRevision.id),
        eq(knowledgePage.state, "active"),
      ),
    )
    .where(
      revIds.length
        ? or(
            eq(knowledgeRevision.generationId, generationId),
            inArray(knowledgeRevision.id, revIds),
          )
        : eq(knowledgeRevision.generationId, generationId),
    )
    .orderBy(asc(knowledgeRevision.id))
    .limit(3);
  for (const r of revisions) {
    collector.add(`knowledge:${r.id}`, "artifact", r, 5_000);
    if (r.pageId && r.version)
      collector.editable(
        { kind: "knowledge", id: r.pageId, revisionId: r.id, version: r.version, field: "body" },
        `knowledge:${r.id}`,
        r.body,
      );
  }
  return {
    ownerId: null,
    developerOnly: true,
    activity: operation.purpose,
    outcome: generation.state === "succeeded" ? "completed" : "failed",
    settledAt: new Date(found["completedAt"]),
    nativeTurnID: null,
  };
}

async function collectSetupEvidence(
  db: LearningDrizzle,
  operation: SourceOperation,
  inspectionId: string,
  collector: EvidenceCollector,
): Promise<SnapshotMetadata | null> {
  const [projectRow] = await db
    .select({ setupState: project.setupState })
    .from(project)
    .where(eq(project.id, operation.projectId));
  const raw = projectRow?.setupState?.["inspections"];
  const found = Array.isArray(raw)
    ? (raw as Array<Record<string, unknown>>).find(
        (e) =>
          e["id"] === inspectionId && e["state"] !== "inspecting" && e["state"] !== "confirming",
      )
    : undefined;
  if (!found) return null;
  collector.add(
    `setup:${inspectionId}:outcome`,
    "outcome",
    {
      state: asStr(found["state"]),
      source: asStr(found["sourceCommit"]),
      output: found["output"] ?? null,
      failure: asOptStr(found["failure"]),
    },
    8_000,
  );
  return {
    ownerId: operation.userId,
    developerOnly: false,
    activity: operation.purpose,
    outcome: operation.outcome,
    settledAt: operation.settledAt,
    nativeTurnID: null,
  };
}

async function learningSnapshot(database: LearningDatabase, operation: SourceOperation) {
  const db = drizzleTransaction(database.client);
  const collector = createEvidenceCollector();
  const source = parseEvidenceSource(operation.id);
  let metadata: SnapshotMetadata | null;
  if (source.kind === "turn")
    metadata = await collectTurnEvidence(db, operation, source.id, collector);
  else if (source.kind === "monitoring")
    metadata = await collectMonitoringEvidence(db, operation, source.id, collector);
  else if (source.kind === "wiki")
    metadata = await collectWikiEvidence(db, operation, source.id, collector);
  else if (source.kind === "setup")
    metadata = await collectSetupEvidence(db, operation, source.id, collector);
  else {
    collector.add(
      `${source.rawId}:missing`,
      "configuration",
      "No supported retained work-evidence adapter is available.",
    );
    metadata = {
      ownerId: operation.userId,
      developerOnly: false,
      activity: operation.purpose,
      outcome: operation.outcome,
      settledAt: operation.settledAt,
      nativeTurnID: null,
    };
  }
  return metadata ? collector.finalize(operation, metadata) : null;
}

async function processOperation(
  database: LearningDatabase,
  operation: SourceOperation,
  objects?: PrivateObjects,
) {
  const source = await learningSnapshot(database, operation);
  if (!source) return;
  const { snapshot, nativeTurnID } = source;
  const reviewerId = operation.userId;
  const selected =
    sampleLearningCase(snapshot.id, snapshot.outcome, snapshot.reviewReasons) &&
    ((snapshot.reviewReasons?.length ?? 0) > 0 ||
      snapshot.evidence.some(
        (i) => i.kind === "outcome" || i.kind === "artifact" || i.kind === "feedback",
      ));
  if (!selected) {
    snapshot.evidence = [];
    snapshot.targets = [];
  } else if (nativeTurnID) {
    const evidence = await resolveNativeToolEvidence(
      database,
      snapshot,
      nativeTurnID,
      reviewerId,
      objects ?? createPrivateObjects(),
    );
    if (!evidence) return;
    snapshot.evidence.push(evidence);
  }
  let storedSnapshot: unknown = snapshot;
  if (objects || objectStorageConfigured()) {
    if (!(await database.client.begin((sql) => authorizedForCaseIn(sql, reviewerId, snapshot))))
      return;
    storedSnapshot = await storeLearningCaseSnapshot(snapshot, objects ? { objects } : undefined);
  }
  await database.client.begin(async (sql) => {
    if (!(await authorizedForCaseIn(sql, reviewerId, snapshot))) return;
    await drizzleTransaction(sql)
      .insert(savedCase)
      .values({
        id: snapshot.id,
        projectId: snapshot.projectId,
        ownerId: snapshot.ownerId,
        reviewerId,
        developerOnly: snapshot.developerOnly,
        activity: snapshot.activity,
        outcome: snapshot.outcome,
        settledAt: new Date(snapshot.settledAt),
        snapshot: storedSnapshot,
        selected,
      })
      .onConflictDoNothing();
  });
}

export async function collectLearningCases(
  database: LearningDatabase,
  cursor: LearningSourceCursor | null = null,
  objects?: PrivateObjects,
) {
  const operations = await queryDueOperations(drizzleTransaction(database.client), cursor);
  for (const op of operations) {
    if (!op.projectId || !op.userId || !op.settledAt || !op.outcome) continue;
    await processOperation(
      database,
      {
        ...op,
        projectId: op.projectId,
        userId: op.userId,
        settledAt: op.settledAt,
        outcome: op.outcome,
      },
      objects,
    );
  }
  const nonWiki = operations.filter((op) => !op.wiki);
  const last = nonWiki.at(-1);
  return last && nonWiki.length === 100 ? { at: last.cursorAt, id: last.id } : null;
}
