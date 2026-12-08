import {
  and,
  asc,
  eq,
  exists,
  gt,
  isNotNull,
  like,
  notExists,
  notInArray,
  notLike,
  or,
  sql as typedSQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  knowledgePage,
  knowledgeRevision,
  monitoringHook,
  monitoringIncident,
  operation as operationRecord,
  project,
  runtimeAttempt,
  learningCase as savedCase,
  usageOperation,
} from "#db/schema";
import { type LearningCase, sampleLearningCase } from "#domain/conversation/learning";
import { CommandError } from "../../shared/command-error";
import {
  createPrivateObjects,
  objectStorageConfigured,
  type PrivateObjects,
} from "../../platform/storage/objects";
import { learningAuthorityIn, learningEnabledIn } from "./authority";
import { storeLearningCaseSnapshot } from "./blobs";
import { readNativeToolEvidence } from "./native-tool-evidence";
import { collectTurnEvidence } from "./sources-turn";
import {
  createEvidenceCollector,
  type EvidenceCollector,
  type LearningDatabase,
  type LearningDrizzle,
  type LearningSourceCursor,
  parseEvidenceSource,
  type SnapshotMetadata,
  type SourceOperation,
} from "./sources-types";

export type { LearningSourceCursor } from "./sources-types";

const nativeArchiveGraceMS = 5 * 60_000;

async function queryDueOperations(db: LearningDrizzle, cursor: LearningSourceCursor | null) {
  const wikiGeneration = alias(operationRecord, "wiki_generation");
  const wikiID = typedSQL<string>`'wiki:'||${wikiGeneration.id}::text`;
  const due = db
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
          ? typedSQL`(${usageOperation.settledAt},${usageOperation.id}) >
      (${cursor.at}::timestamptz,${cursor.id})`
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
    .limit(100)
    .unionAll(
      db
        .select({
          id: wikiID.as("id"),
          projectId: typedSQL<string | null>`(${wikiGeneration.scopeId})::uuid`.as("project_id"),
          userId: wikiGeneration.createdBy,
          purpose: typedSQL<"wiki">`'wiki'`.as("purpose"),
          outcome: typedSQL<SourceOperation["outcome"]>`'completed'`.as("outcome"),
          settledAt: wikiGeneration.completedAt,
          cursorAt: typedSQL<string>`${wikiGeneration.completedAt}::text`.as("cursorAt"),
          wiki: typedSQL<boolean>`true`.as("wiki"),
        })
        .from(wikiGeneration)
        .where(
          and(
            eq(wikiGeneration.kind, "knowledge.generation"),
            eq(wikiGeneration.scopeType, "project"),
            gt(wikiGeneration.completedAt, typedSQL`now()-interval '3 days'`),
            notExists(
              db
                .select({ id: project.id })
                .from(project)
                .where(
                  and(
                    eq(typedSQL<string>`${project.id}::text`, wikiGeneration.scopeId),
                    typedSQL<boolean>`(${project.learningPolicy}->'project'->>'enabled')::boolean = false`,
                  ),
                ),
            ),
            notExists(
              db
                .select({ id: savedCase.id })
                .from(savedCase)
                .where(or(eq(savedCase.id, wikiID), like(savedCase.id, typedSQL`${wikiID}||':%'`))),
            ),
            exists(
              db
                .select({ id: usageOperation.id })
                .from(usageOperation)
                .where(
                  and(
                    eq(usageOperation.purpose, "wiki"),
                    eq(typedSQL<string>`${usageOperation.projectId}::text`, wikiGeneration.scopeId),
                    isNotNull(usageOperation.settledAt),
                    like(usageOperation.id, typedSQL`${wikiID}||':%'`),
                  ),
                ),
            ),
          ),
        )
        .orderBy(asc(wikiGeneration.completedAt), asc(wikiGeneration.id))
        .limit(20),
    )
    .as("due");
  return db.select().from(due).orderBy(asc(due.settledAt), asc(due.id));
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
  } catch (cause) {
    if (cause instanceof CommandError) return false;
    throw cause;
  }
  return true;
}

type NativeToolEvidenceResolution =
  | { status: "skip" }
  | { status: "ready"; evidence: LearningCase["evidence"][number] };

async function resolveNativeToolEvidence(
  database: LearningDatabase,
  snapshot: LearningCase,
  nativeTurnID: string,
  reviewerId: string,
  objects: PrivateObjects,
): Promise<NativeToolEvidenceResolution> {
  const admitted = await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    if (!(await authorizedForCaseIn(sql, reviewerId, snapshot))) return null;
    const [existing] = await db
      .select({ id: savedCase.id })
      .from(savedCase)
      .where(eq(savedCase.id, snapshot.id));
    if (existing) return null;
    const [saved] = await db
      .select({
        turnID: typedSQL<string>`(${operationRecord.scopeId})::uuid`,
        runtimeAttemptID: typedSQL<string>`(${operationRecord.payload}->>'runtimeAttemptId')::uuid`,
        sessionID: typedSQL<string>`${operationRecord.payload}->>'sessionId'`,
        promptID: typedSQL<string>`${operationRecord.payload}->>'promptId'`,
        throughMessageID: typedSQL<string | null>`${operationRecord.payload}->>'throughMessageId'`,
        source: typedSQL<Record<string, unknown>>`${operationRecord.payload}->'sourceRefs'`,
        key: typedSQL<string | null>`${operationRecord.payload}->>'manifestKey'`,
        sha256: typedSQL<string | null>`${operationRecord.payload}->>'manifestSha256'`,
        producerVersion: typedSQL<string | null>`${operationRecord.payload}->>'producerVersion'`,
      })
      .from(operationRecord)
      .innerJoin(
        agentTurn,
        and(
          eq(typedSQL<string>`${agentTurn.id}::text`, operationRecord.scopeId),
          eq(agentTurn.state, "completed"),
          typedSQL`${agentTurn.authority}->>'mode'='build'`,
          eq(
            typedSQL<string>`${agentTurn.codingRuntimeAttemptId}::text`,
            typedSQL<string>`${operationRecord.payload}->>'runtimeAttemptId'`,
          ),
          eq(agentTurn.codingSessionId, typedSQL<string>`${operationRecord.payload}->>'sessionId'`),
          eq(agentTurn.codingPromptId, typedSQL<string>`${operationRecord.payload}->>'promptId'`),
        ),
      )
      .innerJoin(
        runtimeAttempt,
        and(
          eq(
            typedSQL<string>`${runtimeAttempt.id}::text`,
            typedSQL<string>`${operationRecord.payload}->>'runtimeAttemptId'`,
          ),
          eq(runtimeAttempt.changeId, agentTurn.changeId),
          eq(runtimeAttempt.projectId, agentTurn.projectId),
        ),
      )
      .where(
        and(
          eq(operationRecord.kind, "coding.session_archive"),
          eq(operationRecord.scopeType, "agent_turn"),
          eq(agentTurn.id, nativeTurnID),
          eq(agentTurn.projectId, snapshot.projectId),
          eq(operationRecord.state, "saved"),
        ),
      );
    // Usage settles before the asynchronous archive and even before Git
    // submission. The existing Verification wait helps once a SHA exists,
    // but cannot cover that earlier race. Do not freeze an empty trace at
    // first sight or wait forever for a save that may never succeed.
    const age = Date.now() - Date.parse(snapshot.settledAt);
    if (!saved && age >= 0 && age < nativeArchiveGraceMS) return null;
    return { saved };
  });
  if (!admitted) return { status: "skip" };
  // Private object I/O must not hold policy/account locks or a SQL connection.
  const saved = admitted.saved;
  // The saved-state schema check requires these nullable columns to be present.
  const evidence = await readNativeToolEvidence(
    nativeTurnID,
    saved &&
      saved.throughMessageID !== null &&
      saved.key !== null &&
      saved.sha256 !== null &&
      saved.producerVersion !== null
      ? {
          ...saved,
          throughMessageID: saved.throughMessageID,
          key: saved.key,
          sha256: saved.sha256,
          producerVersion: saved.producerVersion,
        }
      : undefined,
    objects,
  );
  return { status: "ready", evidence };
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
      assignment: typedSQL<Record<string, unknown>>`jsonb_build_object(
        'revisionIds',${monitoringIncident.meta}->'skillAssignment'->'revisionIds',
        'requiredRevisionIds',${monitoringIncident.meta}->'skillAssignment'->'requiredRevisionIds',
        'codeAccess',${monitoringIncident.meta}->'skillAssignment'->'codeAccess')`,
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

  // Raw webhook context is not a shared UI projection and may contain
  // credentials. Review the saved task and published outcome, not that body.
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
  const [generation] = await db
    .select({
      state: operationRecord.state,
      commit: typedSQL<string>`${operationRecord.payload}->>'sourceCommitSha'`,
      failure: typedSQL<
        string | null
      >`coalesce(${operationRecord.error}, ${operationRecord.payload}->>'failure')`,
      pages: typedSQL<number | null>`(${operationRecord.payload}->>'pageCount')::int`,
      conflicts: typedSQL<number | null>`(${operationRecord.payload}->>'conflictCount')::int`,
      completedAt: operationRecord.completedAt,
    })
    .from(operationRecord)
    .where(
      and(
        eq(operationRecord.id, generationId),
        eq(operationRecord.kind, "knowledge.generation"),
        eq(operationRecord.scopeType, "project"),
        eq(operationRecord.scopeId, operation.projectId),
        isNotNull(operationRecord.completedAt),
      ),
    );
  if (!generation?.completedAt) return null;

  // One model call's status says nothing about the generation this case reviews.
  const outcome = generation.state === "succeeded" ? "completed" : "failed";
  const { completedAt, ...retained } = generation;
  collector.add(`wiki:${generationId}:outcome`, "outcome", retained);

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
    .where(eq(knowledgeRevision.generationId, generationId))
    .orderBy(asc(knowledgeRevision.id))
    .limit(3);
  for (const revision of revisions) {
    collector.add(`knowledge:${revision.id}`, "artifact", revision, 5_000);
    if (revision.pageId && revision.version)
      collector.editable(
        {
          kind: "knowledge",
          id: revision.pageId,
          revisionId: revision.id,
          version: revision.version,
          field: "body",
        },
        `knowledge:${revision.id}`,
        revision.body,
      );
  }

  return {
    ownerId: null,
    developerOnly: true,
    activity: operation.purpose,
    outcome,
    settledAt: completedAt,
    nativeTurnID: null,
  };
}

async function collectSetupEvidence(
  db: LearningDrizzle,
  operation: SourceOperation,
  inspectionId: string,
  collector: EvidenceCollector,
): Promise<SnapshotMetadata | null> {
  const [inspection] = await db
    .select({
      state: operationRecord.state,
      source: typedSQL<string>`${operationRecord.payload}->>'sourceCommit'`,
      output: typedSQL<unknown>`${operationRecord.payload}->'output'`,
      failure: typedSQL<string | null>`${operationRecord.payload}->>'failure'`,
    })
    .from(operationRecord)
    .where(
      and(
        eq(operationRecord.id, inspectionId),
        eq(operationRecord.kind, "project.setup_inspection"),
        eq(operationRecord.scopeType, "project"),
        eq(operationRecord.scopeId, operation.projectId),
        notInArray(operationRecord.state, ["inspecting", "confirming"]),
      ),
    );
  if (!inspection) return null;

  // Setup drafts/inspection answers are not a shared Project conversation.
  collector.add(`setup:${inspectionId}:outcome`, "outcome", inspection, 8_000);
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
  switch (source.kind) {
    case "turn":
      metadata = await collectTurnEvidence(db, operation, source.id, collector);
      break;
    case "monitoring":
      metadata = await collectMonitoringEvidence(db, operation, source.id, collector);
      break;
    case "wiki":
      metadata = await collectWikiEvidence(db, operation, source.id, collector);
      break;
    case "setup":
      metadata = await collectSetupEvidence(db, operation, source.id, collector);
      break;
    case "unknown":
      // Unknown activity still counts towards coverage but cannot supply a claim.
      // In particular, a human user ID never makes an AI output human feedback.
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
      break;
  }
  if (!metadata) return null;
  return collector.finalize(operation, metadata);
}

async function persistCollectedCase(
  database: LearningDatabase,
  snapshot: LearningCase,
  reviewerId: string,
  selected: boolean,
  objects?: PrivateObjects,
) {
  let storedSnapshot: unknown = snapshot;
  if (objects || objectStorageConfigured()) {
    const authorized = await database.client.begin((sql) =>
      authorizedForCaseIn(sql, reviewerId, snapshot),
    );
    if (!authorized) return;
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
  // The journal is an index into retained product evidence, not a transcript lake.
  // Never wake a Sandbox or fetch native logs to perform retrospective review.
  // A Wiki generation makes dozens of model calls but is one piece of work with one
  // retained outcome. Review it once, after it settles. Its calls settle first, so a
  // cursor over them would pass the generation before it could be reviewed.
  const db = drizzleTransaction(database.client);
  const operations = await queryDueOperations(db, cursor);
  for (const operation of operations) {
    if (!operation.projectId || !operation.userId || !operation.settledAt || !operation.outcome)
      continue;
    const reviewerId = operation.userId;
    const source = await learningSnapshot(database, {
      ...operation,
      projectId: operation.projectId,
      userId: operation.userId,
      settledAt: operation.settledAt,
      outcome: operation.outcome,
    });
    if (!source) continue; // An indexed operation can precede product settlement.
    const { snapshot, nativeTurnID } = source;
    const selected =
      sampleLearningCase(snapshot.id, snapshot.outcome, snapshot.reviewReasons) &&
      ((snapshot.reviewReasons?.length ?? 0) > 0 ||
        snapshot.evidence.some(
          (item) => item.kind === "outcome" || item.kind === "artifact" || item.kind === "feedback",
        ));
    if (!selected) {
      snapshot.evidence = [];
      snapshot.targets = [];
    }
    if (selected && nativeTurnID) {
      const resolved = await resolveNativeToolEvidence(
        database,
        snapshot,
        nativeTurnID,
        reviewerId,
        objects ?? createPrivateObjects(),
      );
      if (resolved.status === "skip") continue;
      snapshot.evidence.push(resolved.evidence);
    }
    await persistCollectedCase(database, snapshot, reviewerId, selected, objects);
  }
  const last = operations.findLast((operation) => !operation.wiki);
  // Keep PostgreSQL's microseconds. A JS Date rounds them away and can repeat
  // the same full page when several operations share one settlement instant.
  // Full pages advance past deferred work; a completed pass starts again so
  // later archive/Verification settlement is observed without a worker restart.
  return last && operations.filter((operation) => !operation.wiki).length === 100
    ? { at: last.cursorAt, id: last.id }
    : null;
}
