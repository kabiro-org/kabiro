import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  like,
  lte,
  notExists,
  notInArray,
  notLike,
  or,
  sql as typedSQL,
} from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  candidateReview,
  conversationEntry,
  knowledgePage,
  libraryItem,
  monitoringHook,
  monitoringIncident,
  project,
  reviewFeedback,
  learningCase as savedCase,
  ticketRevision,
  usageOperation,
  verification,
} from "#db/schema";
import { verificationReviewReasons } from "#domain/agent-execution";
import {
  type LearningCase,
  type LearningTarget,
  learningCase,
  sampleLearningCase,
} from "#domain/learning";
import {
  objectStorageConfigured,
  type PrivateObjects,
  readJsonBlob,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { learningAuthorityIn, learningEnabledIn, storeLearningCaseSnapshot } from "./support";

export type LearningSourceCursor = { at: string; id: string };
type LearningDatabase = ReturnType<typeof createDatabase>;
type LearningDrizzle = ReturnType<typeof drizzleTransaction>;
type SourceOperation = {
  id: string;
  projectId: string;
  userId: string;
  purpose: string;
  outcome: LearningCase["outcome"];
  settledAt: Date;
  cursorAt: string;
};
type SnapshotMetadata = {
  ownerId: string | null;
  developerOnly: boolean;
  activity: string;
  outcome: LearningCase["outcome"];
  settledAt: Date;
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const evidenceKinds = new Set(["turn", "monitoring", "wiki", "setup"] as const);
const asStr = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
const asOptStr = (v: unknown) => (typeof v === "string" ? v : null);
const asOptNum = (v: unknown) => (typeof v === "number" ? v : null);
const makeMeta = (
  op: SourceOperation,
  patch: Partial<SnapshotMetadata> = {},
): SnapshotMetadata => ({
  ownerId: op.userId,
  developerOnly: false,
  activity: op.purpose,
  outcome: op.outcome,
  settledAt: op.settledAt,
  ...patch,
});

function capUtf8Bytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value;
  let excerpt = value.slice(0, maxBytes);
  while (Buffer.byteLength(excerpt) > maxBytes)
    excerpt = excerpt.slice(0, Math.floor(excerpt.length * 0.75));
  return excerpt;
}

function createEvidenceCollector() {
  const evidence: LearningCase["evidence"] = [];
  const targets: LearningCase["targets"] = [];
  const reviewReasons: string[] = [];

  return {
    add(
      id: string,
      kind: LearningCase["evidence"][number]["kind"],
      value: unknown,
      limit = 4_000,
      preTruncated = false,
    ) {
      if (value == null) return;
      const body = typeof value === "string" ? value : JSON.stringify(value);
      const excerpt = body?.slice(0, limit);
      if (excerpt?.trim())
        evidence.push({
          id,
          kind,
          body: excerpt,
          truncated: preTruncated || body.length > excerpt.length,
        });
    },
    editable(target: LearningTarget, evidenceId: string, value: unknown) {
      if (typeof value !== "string" || targets.length >= 8) return;
      const excerpt = value.slice(0, 4_000);
      if (excerpt.trim())
        targets.push({
          target,
          evidenceId,
          text: excerpt,
          truncated: excerpt.length < value.length,
        });
    },
    addReviewReasons: (...reasons: string[]) => void reviewReasons.push(...reasons),
    finalize(operation: SourceOperation, metadata: SnapshotMetadata) {
      evidence.splice(24);
      const caseTargets = targets.filter((t) => evidence.some((e) => e.id === t.evidenceId));
      const budget = Math.max(0, 20_000 - caseTargets.length * 256);
      const totalBytes =
        evidence.reduce((s, e) => s + Buffer.byteLength(e.body), 0) +
        caseTargets.reduce((s, t) => s + Buffer.byteLength(t.text), 0);
      if (totalBytes > budget) {
        const cap = Math.floor(budget / Math.max(1, evidence.length + caseTargets.length));
        for (const item of evidence) {
          const capped = capUtf8Bytes(item.body, cap);
          item.truncated ||= capped.length < item.body.length;
          item.body = capped;
        }
        for (const item of caseTargets) {
          const capped = capUtf8Bytes(item.text, cap);
          item.truncated ||= capped.length < item.text.length;
          item.text = capped;
        }
      }
      const retained = evidence.filter((i) => i.body.trim());
      return learningCase.parse({
        id: operation.id,
        projectId: operation.projectId,
        ...metadata,
        settledAt: new Date(metadata.settledAt).toISOString(),
        evidence: retained,
        targets: caseTargets.filter(
          (t) => t.text.trim() && retained.some((i) => i.id === t.evidenceId),
        ),
        ...(reviewReasons.length ? { reviewReasons } : {}),
      });
    },
  };
}

type EvidenceCollector = ReturnType<typeof createEvidenceCollector>;

async function collectTurnBuildEvidence(
  db: LearningDrizzle,
  operation: SourceOperation,
  turnId: string,
  authority: Record<string, unknown>,
  collector: EvidenceCollector,
): Promise<boolean> {
  const [commit] = await db
    .select({
      id: agentTurn.id,
      sha: typedSQL<string | null>`${agentTurn.meta}->>'committedSha'`,
      parent: typedSQL<string | null>`${agentTurn.meta}->>'parentSha'`,
      state: agentTurn.state,
      changeId: agentTurn.changeId,
    })
    .from(agentTurn)
    .where(eq(agentTurn.id, turnId));
  if (commit?.sha && commit.changeId) {
    const checks = await db
      .select({
        id: verification.id,
        state: verification.state,
        summary: verification.summary,
        diagnosis: typedSQL<unknown>`NULLIF(${verification.meta}->'diagnosis', 'null'::jsonb)`,
        completedAt: verification.completedAt,
      })
      .from(verification)
      .where(
        and(eq(verification.changeId, commit.changeId), eq(verification.commitSha, commit.sha)),
      )
      .orderBy(desc(verification.createdAt))
      .limit(1);
    if (
      operation.outcome === "completed" &&
      !checks[0]?.completedAt &&
      Date.now() - new Date(operation.settledAt).getTime() < 24 * 60 * 60_000
    )
      return false;
    collector.add(`commit:${commit.id}`, "artifact", commit, 1_000);
    for (const c of checks)
      collector.add(`verification:${c.id}`, "artifact", { commit: commit.sha, ...c }, 12_000);
    const diag = checks[0]?.diagnosis;
    collector.addReviewReasons(
      ...(checks[0] && checks[0].state !== "succeeded"
        ? ["verification-not-successful"]
        : verificationReviewReasons(
            diag && typeof diag === "object" ? (diag as Record<string, unknown>)["receipt"] : null,
            commit.sha,
          )),
    );
  } else collector.addReviewReasons("missing-verification-evidence");

  const reqId = authority["requirementRevisionId"];
  if (typeof reqId === "string" && uuidPattern.test(reqId)) {
    const [req] = await db
      .select({ content: ticketRevision.canonicalContent })
      .from(ticketRevision)
      .where(and(eq(ticketRevision.id, reqId), eq(ticketRevision.kind, "requirement")));
    if (req) collector.add(`requirements:${reqId}`, "task", req.content, 3_000);
  }

  const feedback = await db
    .select({
      id: typedSQL<string>`message.value->>'id'`,
      body: typedSQL<string>`message.value->>'body'`,
      commit: reviewFeedback.commitSha,
    })
    .from(agentTurn)
    .innerJoin(
      reviewFeedback,
      typedSQL`${reviewFeedback.id} IN (SELECT (entry->>'id')::uuid FROM jsonb_array_elements(COALESCE(${agentTurn.meta}->'reviewFeedbackBatch', '[]'::jsonb)) AS entry)`,
    )
    .innerJoin(
      typedSQL`LATERAL jsonb_array_elements(${reviewFeedback.messages}) message(value)`,
      typedSQL`true`,
    )
    .where(and(eq(agentTurn.id, turnId), typedSQL`${agentTurn.meta} ? 'reviewFeedbackBatch'`))
    .orderBy(asc(typedSQL`(message.value->>'createdAt')::timestamptz`))
    .limit(3);
  for (const item of feedback) collector.add(`feedback:${item.id}`, "feedback", item, 2_000);
  return true;
}

async function collectTurnConversationEvidence(
  db: LearningDrizzle,
  turn: {
    conversationId: string | null;
    input: Record<string, unknown>;
    createdAt: Date;
    updatedAt: Date;
  },
  collector: EvidenceCollector,
): Promise<boolean> {
  if (!turn.conversationId) return false;
  const qId = turn.input["questionEntryId"];
  if (typeof qId === "string" && uuidPattern.test(qId)) {
    const [q] = await db
      .select({ body: conversationEntry.body, payload: conversationEntry.payload })
      .from(conversationEntry)
      .where(
        and(
          eq(conversationEntry.id, qId),
          eq(conversationEntry.conversationId, turn.conversationId),
        ),
      );
    if (q) collector.add(`question:${qId}`, "task", q, 3_000);
  }
  const entries = await db
    .select({
      id: conversationEntry.id,
      body: conversationEntry.body,
      payload: conversationEntry.payload,
      citations: conversationEntry.citations,
    })
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, turn.conversationId),
        inArray(conversationEntry.actor, ["project-agent", "change-agent"]),
        gte(conversationEntry.createdAt, turn.createdAt),
        lte(conversationEntry.createdAt, turn.updatedAt),
        eq(
          typedSQL<string>`coalesce(${conversationEntry.payload}->>'contextId','')`,
          String(turn.input["contextId"] ?? ""),
        ),
      ),
    )
    .orderBy(asc(conversationEntry.ordinal))
    .limit(3);
  let developerOnly = false;
  for (const e of entries) {
    if (e.payload["visibility"] === "developer" || JSON.stringify(e.citations).includes('"code"'))
      developerOnly = true;
    collector.add(
      `entry:${e.id}`,
      "outcome",
      {
        body: e.body,
        citations: e.citations,
        requirement: e.payload["requirement"],
        design: e.payload["technicalDesignRevisionId"],
      },
      2_000,
    );
  }
  return developerOnly;
}

async function collectTurnSkills(
  db: LearningDrizzle,
  loadedIds: readonly string[],
  collector: EvidenceCollector,
): Promise<boolean> {
  if (!loadedIds.length) return false;
  const skills = await db
    .select({
      id: libraryItem.currentRevisionId,
      version: libraryItem.latestRevision,
      digest: libraryItem.currentContentDigest,
      scope: libraryItem.scope,
      libraryId: libraryItem.id,
      personalLoaded: typedSQL<boolean>`bool_or(${libraryItem.scope}='personal') OVER ()`,
      content: typedSQL<Record<string, unknown>>`jsonb_build_object(
        'key',${libraryItem.currentContent}->'key','name',${libraryItem.currentContent}->'name',
        'description',${libraryItem.currentContent}->'description','roles',${libraryItem.currentContent}->'roles',
        'instructions',${libraryItem.currentContent}->'instructions',
        'omitted','Bundled references and executable resources are not copied into this review.')`,
    })
    .from(libraryItem)
    .where(
      and(eq(libraryItem.kind, "skill"), inArray(libraryItem.currentRevisionId, [...loadedIds])),
    )
    .orderBy(asc(libraryItem.currentRevisionId))
    .limit(6);
  let personal = false;
  for (const s of skills) {
    if (!s.id) continue;
    if (s.scope === "personal" || s.personalLoaded) personal = true;
    collector.add(`skill:${s.id}`, "configuration", s, 2_000);
    if (!s.libraryId || !s.content || typeof s.content !== "object") continue;
    for (const field of ["instructions", "description"] as const)
      collector.editable(
        { kind: "skill", id: s.libraryId, revisionId: s.id, version: s.version, field },
        `skill:${s.id}`,
        s.content[field],
      );
  }
  return personal;
}

async function collectTurnEvidence(
  db: LearningDrizzle,
  operation: SourceOperation,
  turnId: string,
  collector: EvidenceCollector,
): Promise<SnapshotMetadata | null> {
  const [turn] = await db
    .select({
      id: agentTurn.id,
      input: typedSQL<Record<string, unknown>>`${agentTurn.input}`,
      authority: typedSQL<Record<string, unknown>>`${agentTurn.authority}`,
      loadedSkillRevisionIds: typedSQL<
        string[]
      >`COALESCE(${agentTurn.meta}->'loadedSkillRevisionIds', '[]'::jsonb)`,
      learningArtifacts: typedSQL<
        Array<{ ordinal: number; reference: string; body: string; truncated: boolean }>
      >`COALESCE(${agentTurn.meta}->'learningArtifacts', '[]'::jsonb)`,
      ticketId: agentTurn.ticketId,
      conversationId: agentTurn.conversationId,
      createdBy: agentTurn.createdBy,
      summary: agentTurn.outcomeSummary,
      createdAt: agentTurn.createdAt,
      updatedAt: agentTurn.updatedAt,
    })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.id, turnId),
        eq(agentTurn.projectId, operation.projectId),
        inArray(agentTurn.state, ["completed", "failed", "stopped"]),
      ),
    );
  if (!turn) return null;

  let ownerId: string | null = turn.ticketId ? null : turn.createdBy;
  let developerOnly = turn.authority["mode"] === "build";
  collector.add(`turn:${turn.id}:task`, "task", {
    kind: turn.input["kind"],
    text: turn.input["text"],
    answer: turn.input["answer"],
    intent: turn.input["intent"],
    sourceCommit: turn.input["sourceCommit"],
  });
  collector.add(
    `turn:${turn.id}:configuration`,
    "configuration",
    {
      modelId: turn.authority["modelId"],
      mode: turn.authority["mode"],
      requirementRevisionId: turn.authority["requirementRevisionId"],
      skillRevisionIds: turn.authority["skillRevisionIds"],
    },
    1_000,
  );
  collector.add(`turn:${turn.id}:summary`, "outcome", turn.summary);

  if (await collectTurnConversationEvidence(db, turn, collector)) developerOnly = true;

  const designs = await db
    .select({
      id: ticketRevision.id,
      content: ticketRevision.canonicalContent,
      commit: typedSQL<string>`${ticketRevision.meta}->>'sourceCommit'`,
      citations: typedSQL<unknown>`coalesce(${ticketRevision.meta}->'citations', '[]'::jsonb)`,
    })
    .from(ticketRevision)
    .where(and(eq(ticketRevision.kind, "technical_design"), eq(ticketRevision.turnId, turn.id)))
    .orderBy(asc(ticketRevision.ordinal))
    .limit(1);
  for (const d of designs) {
    developerOnly = true;
    collector.add(`technical-design:${d.id}`, "artifact", d, 6_000);
  }

  if (
    turn.authority["mode"] === "build" &&
    !(await collectTurnBuildEvidence(db, operation, turn.id, turn.authority, collector))
  )
    return null;

  const reviews = await db
    .select({
      id: candidateReview.id,
      result: candidateReview.result,
      evidence: candidateReview.evidence,
      commit: candidateReview.commitSha,
      base: candidateReview.baseSha,
      state: candidateReview.state,
    })
    .from(candidateReview)
    .where(
      and(
        or(
          eq(candidateReview.turnId, turn.id),
          exists(
            db
              .select({ id: agentTurn.id })
              .from(agentTurn)
              .where(
                and(
                  eq(agentTurn.id, turn.id),
                  eq(agentTurn.changeId, candidateReview.changeId),
                  eq(
                    typedSQL<string>`${agentTurn.meta}->>'committedSha'`,
                    candidateReview.commitSha,
                  ),
                ),
              ),
          ),
        ),
        isNotNull(candidateReview.completedAt),
      ),
    )
    .orderBy(asc(candidateReview.ordinal))
    .limit(2);
  for (const r of reviews)
    collector.add(
      `candidate-review:${r.id}`,
      "artifact",
      { ...r, evidence: await readJsonBlob(r.evidence) },
      6_000,
    );

  if (await collectTurnSkills(db, turn.loadedSkillRevisionIds, collector)) ownerId = turn.createdBy;
  for (const a of turn.learningArtifacts.toSorted((x, y) => x.ordinal - y.ordinal)) {
    if (a.reference.startsWith("code:")) developerOnly = true;
    collector.add(
      `turn:${turn.id}:source:${a.ordinal}`,
      "artifact",
      `${a.reference}\n${a.body}`,
      2_500,
      a.truncated,
    );
  }
  return makeMeta(operation, {
    ownerId,
    developerOnly,
    activity: String(turn.input["kind"] ?? operation.purpose),
  });
}

function extractKnowledgeGenerations(
  state: Record<string, unknown> | null | undefined,
): Array<Record<string, unknown>> {
  const raw = [
    state?.["generation"],
    ...(Array.isArray(state?.["generations"]) ? state["generations"] : []),
  ];
  const seen = new Set<string>();
  return raw.filter((item): item is Record<string, unknown> => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const id = asOptStr((item as Record<string, unknown>)["id"]);
    if (id && seen.has(id)) return false;
    if (id) seen.add(id);
    return true;
  });
}

async function queryDueWikiOperations(db: LearningDrizzle) {
  const projects = await db
    .select({ id: project.id, knowledgeState: project.knowledgeState })
    .from(project)
    .where(
      and(
        typedSQL`COALESCE((${project.learningPolicy}->'project'->>'enabled')::boolean, true) <> false`,
        typedSQL`(
          (
            jsonb_typeof(${project.knowledgeState}->'generation') = 'object'
            AND (${project.knowledgeState}->'generation'->>'completedAt') IS NOT NULL
            AND (${project.knowledgeState}->'generation'->>'completedAt')::timestamptz > now() - interval '3 days'
          )
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(${project.knowledgeState}->'generations') = 'array'
                THEN ${project.knowledgeState}->'generations'
                ELSE '[]'::jsonb
              END
            ) AS gen
            WHERE (gen->>'completedAt') IS NOT NULL
              AND (gen->>'completedAt')::timestamptz > now() - interval '3 days'
          )
        )`,
      ),
    );
  const cutoffMs = Date.now() - 3 * 24 * 60 * 60 * 1000;
  const candidates = projects
    .flatMap((row) =>
      extractKnowledgeGenerations(row.knowledgeState).flatMap((e) => {
        const genId = asOptStr(e["id"]);
        const completedAt = asOptStr(e["completedAt"]);
        const ms = completedAt ? Date.parse(completedAt) : Number.NaN;
        return !genId || !completedAt || Number.isNaN(ms) || ms <= cutoffMs
          ? []
          : [
              {
                id: `wiki:${genId}`,
                projectId: row.id,
                userId: asOptStr(e["createdBy"]),
                settledAt: new Date(ms),
                cursorAt: completedAt,
              },
            ];
      }),
    )
    .sort((a, b) => a.settledAt.getTime() - b.settledAt.getTime() || a.id.localeCompare(b.id));
  if (!candidates.length) return [];
  const candidateIds = [...new Set(candidates.map((c) => c.id))];
  const wikiBaseId = (col: typeof savedCase.id | typeof usageOperation.id) =>
    typedSQL<string>`split_part(${col}, ':', 1) || ':' || split_part(${col}, ':', 2)`;
  const [existingRows, usageRows] = await Promise.all([
    db
      .select({ baseId: wikiBaseId(savedCase.id) })
      .from(savedCase)
      .where(and(like(savedCase.id, "wiki:%"), inArray(wikiBaseId(savedCase.id), candidateIds))),
    db
      .select({ projectId: usageOperation.projectId, baseId: wikiBaseId(usageOperation.id) })
      .from(usageOperation)
      .where(
        and(
          eq(usageOperation.purpose, "wiki"),
          inArray(usageOperation.projectId, [...new Set(candidates.map((c) => c.projectId))]),
          isNotNull(usageOperation.settledAt),
          like(usageOperation.id, "wiki:%:%"),
          inArray(wikiBaseId(usageOperation.id), candidateIds),
        ),
      ),
  ]);
  const existingIds = new Set(existingRows.map((r) => r.baseId));
  const settledKeys = new Set(usageRows.map((r) => `${r.projectId}:${r.baseId}`));
  return candidates
    .filter((c) => !existingIds.has(c.id) && settledKeys.has(`${c.projectId}:${c.id}`))
    .slice(0, 20)
    .map((c) => ({
      ...c,
      purpose: "wiki",
      outcome: "completed" as SourceOperation["outcome"],
      wiki: true,
    }));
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

async function collectMonitoringEvidence(
  db: LearningDrizzle,
  operation: SourceOperation,
  incidentId: string,
  collector: EvidenceCollector,
): Promise<SnapshotMetadata | null> {
  const [inc] = await db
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
  if (!inc) return null;
  const assign = inc.assignment as Record<string, unknown> | null;
  const diag = inc.diagnosis as Record<string, unknown> | null;
  collector.add(`input:${incidentId}:task`, "task", {
    title: inc.title,
    instructions: inc.instructions,
  });
  collector.add(
    `input:${incidentId}:outcome`,
    "outcome",
    { state: inc.state, diagnosis: inc.diagnosis, reason: inc.reason },
    8_000,
  );
  collector.add(`input:${incidentId}:configuration`, "configuration", {
    policyId: inc.policyId,
    payloadDigest: inc.payloadDigest,
    revisionIds: assign?.["revisionIds"],
    requiredRevisionIds: assign?.["requiredRevisionIds"],
    codeAccess: assign?.["codeAccess"],
    omitted: "Raw webhook context and private admission context are not shared work evidence.",
  });
  if (inc.current)
    collector.editable(
      {
        kind: "input",
        id: inc.hookId,
        revisionId: inc.policyId,
        version: inc.version,
        field: "instructions",
      },
      `input:${incidentId}:task`,
      inc.instructions,
    );
  return makeMeta(operation, {
    ownerId: null,
    developerOnly:
      assign?.["codeAccess"] === true || (Array.isArray(diag?.["code"]) && diag["code"].length > 0),
    activity: "input",
  });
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
  const found = extractKnowledgeGenerations(projectRow?.knowledgeState).find(
    (e) => e["id"] === generationId && typeof e["completedAt"] === "string",
  );
  if (!found || typeof found["completedAt"] !== "string") return null;
  const gen = {
    state: asStr(found["state"]),
    commit: asStr(found["sourceCommitSha"]),
    failure: asOptStr(found["failure"]),
    pages: asOptNum(found["pageCount"]),
    conflicts: asOptNum(found["conflictCount"]),
  };
  collector.add(`wiki:${generationId}:outcome`, "outcome", gen);
  const revIds = Array.isArray(found["revisionIds"])
    ? found["revisionIds"].filter((v): v is string => typeof v === "string")
    : [];
  const revIdSet = new Set(revIds);
  const filters = [
    ...(gen.commit ? [eq(knowledgePage.sourceCommitSha, gen.commit)] : []),
    ...(revIds.length ? [inArray(knowledgePage.currentRevisionId, revIds)] : []),
  ];
  const pages = await db
    .select({
      id: knowledgePage.id,
      state: knowledgePage.state,
      version: knowledgePage.version,
      title: knowledgePage.title,
      body: knowledgePage.currentBody,
      commit: knowledgePage.sourceCommitSha,
      currentRevisionId: knowledgePage.currentRevisionId,
    })
    .from(knowledgePage)
    .where(
      and(
        eq(knowledgePage.projectId, operation.projectId),
        filters.length ? or(...filters) : undefined,
      ),
    );
  const revisions = pages
    .filter(
      (page): page is typeof page & { currentRevisionId: string } =>
        Boolean(page.currentRevisionId) &&
        (revIdSet.size > 0
          ? revIdSet.has(page.currentRevisionId as string)
          : page.commit === gen.commit),
    )
    .map((page) => {
      const active = page.state === "active";
      return {
        id: page.currentRevisionId,
        title: page.title,
        body: page.body,
        commit: page.commit,
        pageId: active ? page.id : null,
        version: active ? page.version : null,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, 3);
  for (const r of revisions) {
    collector.add(`knowledge:${r.id}`, "artifact", r, 5_000);
    if (r.pageId && r.version)
      collector.editable(
        { kind: "knowledge", id: r.pageId, revisionId: r.id, version: r.version, field: "body" },
        `knowledge:${r.id}`,
        r.body,
      );
  }
  return makeMeta(operation, {
    ownerId: null,
    developerOnly: true,
    outcome: gen.state === "succeeded" ? "completed" : "failed",
    settledAt: new Date(found["completedAt"]),
  });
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
  const cand = projectRow?.setupState?.inspection;
  if (
    !cand ||
    cand.id !== inspectionId ||
    cand.state === "inspecting" ||
    cand.state === "confirming"
  )
    return null;
  collector.add(
    `setup:${inspectionId}:outcome`,
    "outcome",
    {
      state: asStr(cand.state),
      source: asStr(cand.sourceCommit),
      output: cand.output ?? null,
      failure: asOptStr(cand.failure),
    },
    8_000,
  );
  return makeMeta(operation);
}

const sourceCollectors = {
  turn: collectTurnEvidence,
  monitoring: collectMonitoringEvidence,
  wiki: collectWikiEvidence,
  setup: collectSetupEvidence,
} as const;

async function processOperation(
  database: LearningDatabase,
  operation: SourceOperation,
  objects?: PrivateObjects,
) {
  const collector = createEvidenceCollector();
  const sep = operation.id.indexOf(":");
  const prefix = sep === -1 ? "" : operation.id.slice(0, sep);
  const sourceId = sep === -1 ? "" : (operation.id.slice(sep + 1).split(":")[0] ?? "");
  let metadata: SnapshotMetadata | null;
  if (uuidPattern.test(sourceId) && evidenceKinds.has(prefix as never)) {
    metadata = await sourceCollectors[prefix as keyof typeof sourceCollectors](
      drizzleTransaction(database.client),
      operation,
      sourceId,
      collector,
    );
  } else {
    collector.add(
      `${operation.id}:missing`,
      "configuration",
      "No supported retained work-evidence adapter is available.",
    );
    metadata = makeMeta(operation);
  }
  if (!metadata) return;
  const snapshot = collector.finalize(operation, metadata);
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
