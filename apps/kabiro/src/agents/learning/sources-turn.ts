import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  lte,
  or,
  sql as typedSQL,
} from "drizzle-orm";
import type { createDatabase, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  candidateReview,
  conversationEntry,
  libraryItem,
  libraryRevision,
  requirementRevision,
  reviewFeedback,
  reviewMessage,
  ticketRevision,
  verification,
} from "#db/schema";
import { verificationReviewReasons } from "#domain/agent-execution";
import { type LearningCase, type LearningTarget, learningCase } from "#domain/learning";
import { nativeToolEvidenceMaximumBytes } from "./native-tool-evidence";

export type LearningDatabase = ReturnType<typeof createDatabase>;
export type LearningDrizzle = ReturnType<typeof drizzleTransaction>;
export type LearningSourceCursor = { at: string; id: string };

export type SourceOperation = {
  id: string;
  projectId: string;
  userId: string;
  purpose: string;
  outcome: LearningCase["outcome"];
  settledAt: Date;
  cursorAt: string;
};

export type SnapshotMetadata = {
  ownerId: string | null;
  developerOnly: boolean;
  activity: string;
  outcome: LearningCase["outcome"];
  settledAt: Date;
  nativeTurnID: string | null;
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type EvidenceSource =
  | { kind: "turn"; id: string }
  | { kind: "monitoring"; id: string }
  | { kind: "wiki"; id: string }
  | { kind: "setup"; id: string }
  | { kind: "unknown"; rawId: string };

export function parseEvidenceSource(operationId: string): EvidenceSource {
  const separator = operationId.indexOf(":");
  if (separator === -1) return { kind: "unknown", rawId: operationId };
  const prefix = operationId.slice(0, separator);
  const sourceId = operationId.slice(separator + 1).split(":")[0] ?? "";
  if (!uuidPattern.test(sourceId)) return { kind: "unknown", rawId: operationId };
  switch (prefix) {
    case "turn":
      return { kind: "turn", id: sourceId };
    case "monitoring":
      return { kind: "monitoring", id: sourceId };
    case "wiki":
      return { kind: "wiki", id: sourceId };
    case "setup":
      return { kind: "setup", id: sourceId };
    default:
      return { kind: "unknown", rawId: operationId };
  }
}

export type EvidenceCollector = ReturnType<typeof createEvidenceCollector>;

export function createEvidenceCollector() {
  const evidence: LearningCase["evidence"] = [];
  const targets: LearningCase["targets"] = [];
  const reviewReasons: string[] = [];
  let remaining = 20_000;
  let evidenceLimit = 24;

  // Gather before allocating: SQL/source order must not spend the budget of
  // later approved scope, observed outcomes or editable guidance.
  function add(
    id: string,
    kind: LearningCase["evidence"][number]["kind"],
    value: unknown,
    limit = 4_000,
    preTruncated = false,
  ) {
    if (value === null || value === undefined) return;
    const body = typeof value === "string" ? value : JSON.stringify(value);
    if (!body?.trim()) return;
    const excerpt = body.slice(0, limit);
    if (!excerpt.trim()) return;
    evidence.push({
      id,
      kind,
      body: excerpt,
      truncated: preTruncated || body.length > excerpt.length,
    });
  }

  function editable(target: LearningTarget, evidenceId: string, value: unknown) {
    if (typeof value !== "string" || !value.trim() || targets.length >= 8) return;
    const excerpt = value.slice(0, 4_000);
    if (!excerpt.trim()) return;
    targets.push({ target, evidenceId, text: excerpt, truncated: excerpt.length < value.length });
  }

  function addReviewReasons(...reasons: string[]) {
    reviewReasons.push(...reasons);
  }

  function reserveNativeEvidence(maxBytes: number) {
    // Leave one complete, bounded JSON item for the gated archive projection.
    remaining -= maxBytes;
    evidenceLimit--;
  }

  function finalize(operation: SourceOperation, metadata: SnapshotMetadata) {
    evidence.splice(evidenceLimit);
    const caseTargets = targets.filter((target) =>
      evidence.some((item) => item.id === target.evidenceId),
    );
    remaining -= caseTargets.length * 256;
    let passages = evidence.length + caseTargets.length;
    let unallocatedBytes =
      evidence.reduce((sum, item) => sum + Buffer.byteLength(item.body), 0) +
      caseTargets.reduce((sum, target) => sum + Buffer.byteLength(target.text), 0);

    function allocate(value: string) {
      const bytes = Buffer.byteLength(value);
      const budget = unallocatedBytes <= remaining ? bytes : Math.floor(remaining / passages);
      unallocatedBytes -= bytes;
      passages--;
      let excerpt = value.slice(0, budget);
      while (Buffer.byteLength(excerpt) > budget)
        excerpt = excerpt.slice(0, Math.floor(excerpt.length * 0.75));
      remaining -= Buffer.byteLength(excerpt);
      return excerpt;
    }

    for (const item of evidence) {
      const excerpt = allocate(item.body);
      item.truncated ||= excerpt.length < item.body.length;
      item.body = excerpt;
    }
    for (const target of caseTargets) {
      const excerpt = allocate(target.text);
      target.truncated ||= excerpt.length < target.text.length;
      target.text = excerpt;
    }

    const retainedEvidence = evidence.filter((item) => item.body.trim());
    const snapshot = learningCase.parse({
      id: operation.id,
      projectId: operation.projectId,
      ownerId: metadata.ownerId,
      developerOnly: metadata.developerOnly,
      activity: metadata.activity,
      outcome: metadata.outcome,
      settledAt: new Date(metadata.settledAt).toISOString(),
      evidence: retainedEvidence,
      targets: caseTargets.filter(
        (target) =>
          target.text.trim() && retainedEvidence.some((item) => item.id === target.evidenceId),
      ),
      ...(reviewReasons.length ? { reviewReasons } : {}),
    });
    return { snapshot, nativeTurnID: metadata.nativeTurnID };
  }

  return { add, editable, addReviewReasons, reserveNativeEvidence, finalize };
}

/** Returns false when exact-commit Verification is still pending within its grace window. */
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
    for (const check of checks)
      collector.add(
        `verification:${check.id}`,
        "artifact",
        { commit: commit.sha, ...check },
        12_000,
      );
    const diagnosis = checks[0]?.diagnosis;
    collector.addReviewReasons(
      ...(checks[0] && checks[0].state !== "succeeded"
        ? ["verification-not-successful"]
        : verificationReviewReasons(
            diagnosis && typeof diagnosis === "object"
              ? (diagnosis as Record<string, unknown>)["receipt"]
              : null,
            commit.sha,
          )),
    );
  } else {
    collector.addReviewReasons("missing-verification-evidence");
  }

  const requirementId = authority["requirementRevisionId"];
  if (typeof requirementId === "string" && uuidPattern.test(requirementId)) {
    const [requirement] = await db
      .select({ content: requirementRevision.canonicalContent })
      .from(requirementRevision)
      .where(eq(requirementRevision.id, requirementId));
    if (requirement)
      collector.add(`requirements:${requirementId}`, "task", requirement.content, 3_000);
  }

  const feedback = await db
    .select({
      id: reviewMessage.id,
      body: reviewMessage.body,
      commit: reviewFeedback.commitSha,
    })
    .from(agentTurn)
    .innerJoin(
      reviewFeedback,
      typedSQL`${reviewFeedback.id} IN (
        SELECT (entry->>'id')::uuid
        FROM jsonb_array_elements(COALESCE(${agentTurn.meta}->'reviewFeedbackBatch', '[]'::jsonb)) AS entry
      )`,
    )
    .innerJoin(reviewMessage, eq(reviewMessage.feedbackId, reviewFeedback.id))
    .where(and(eq(agentTurn.id, turnId), typedSQL`${agentTurn.meta} ? 'reviewFeedbackBatch'`))
    .orderBy(asc(reviewMessage.createdAt))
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
  const questionId = turn.input["questionEntryId"];
  if (typeof questionId === "string" && uuidPattern.test(questionId)) {
    const [question] = await db
      .select({ body: conversationEntry.body, payload: conversationEntry.payload })
      .from(conversationEntry)
      .where(
        and(
          eq(conversationEntry.id, questionId),
          eq(conversationEntry.conversationId, turn.conversationId),
        ),
      );
    if (question) collector.add(`question:${questionId}`, "task", question, 3_000);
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
  for (const entry of entries) {
    if (
      entry.payload["visibility"] === "developer" ||
      JSON.stringify(entry.citations).includes('"code"')
    )
      developerOnly = true;
    collector.add(
      `entry:${entry.id}`,
      "outcome",
      {
        body: entry.body,
        citations: entry.citations,
        requirement: entry.payload["requirement"],
        design: entry.payload["technicalDesignRevisionId"],
      },
      2_000,
    );
  }
  return developerOnly;
}

async function collectTurnSkills(
  db: LearningDrizzle,
  loadedSkillRevisionIds: readonly string[],
  collector: EvidenceCollector,
): Promise<boolean> {
  if (!loadedSkillRevisionIds.length) return false;
  const skills = await db
    .select({
      id: libraryRevision.id,
      version: libraryRevision.revision,
      digest: libraryRevision.contentDigest,
      scope: libraryItem.scope,
      libraryId: libraryItem.id,
      personalLoaded: typedSQL<boolean>`bool_or(${libraryItem.scope}='personal') OVER ()`,
      content: typedSQL<Record<string, unknown>>`jsonb_build_object(
        'key',${libraryRevision.content}->'key','name',${libraryRevision.content}->'name',
        'description',${libraryRevision.content}->'description','roles',${libraryRevision.content}->'roles',
        'instructions',${libraryRevision.content}->'instructions',
        'omitted','Bundled references and executable resources are not copied into this review.')`,
    })
    .from(libraryRevision)
    .leftJoin(
      libraryItem,
      and(eq(libraryItem.id, libraryRevision.libraryId), eq(libraryItem.kind, "skill")),
    )
    .where(
      and(
        eq(libraryRevision.kind, "skill"),
        inArray(libraryRevision.id, [...loadedSkillRevisionIds]),
      ),
    )
    .orderBy(asc(libraryRevision.id))
    .limit(6);
  let personal = false;
  for (const skill of skills) {
    if (skill.scope === "personal" || skill.personalLoaded) personal = true;
    collector.add(`skill:${skill.id}`, "configuration", skill, 2_000);
    if (!skill.libraryId || !skill.content || typeof skill.content !== "object") continue;
    const content = skill.content as Record<string, unknown>;
    for (const field of ["instructions", "description"] as const)
      collector.editable(
        {
          kind: "skill",
          id: skill.libraryId,
          revisionId: skill.id,
          version: skill.version,
          field,
        },
        `skill:${skill.id}`,
        content[field],
      );
  }
  return personal;
}

export async function collectTurnEvidence(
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
      state: agentTurn.state,
      createdAt: agentTurn.createdAt,
      updatedAt: agentTurn.updatedAt,
      nativeCoding: typedSQL<boolean>`${agentTurn.codingPromptId} IS NOT NULL`,
    })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.id, turnId),
        eq(agentTurn.projectId, operation.projectId),
        inArray(agentTurn.state, ["completed", "failed", "stopped", "uncertain"]),
      ),
    );
  if (!turn) return null;

  let ownerId: string | null = turn.ticketId ? null : turn.createdBy;
  const activity = String(turn.input["kind"] ?? operation.purpose);
  let developerOnly = turn.authority["mode"] === "build";
  let nativeTurnID: string | null = null;
  if (developerOnly && turn.state === "completed" && turn.nativeCoding) {
    nativeTurnID = turn.id;
    collector.reserveNativeEvidence(nativeToolEvidenceMaximumBytes);
  }

  // Do not copy admission tokens, credential references or attachment bytes.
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

  const artifacts = [...turn.learningArtifacts].sort((a, b) => a.ordinal - b.ordinal);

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
  for (const design of designs) {
    developerOnly = true;
    collector.add(`technical-design:${design.id}`, "artifact", design, 6_000);
  }

  if (turn.authority["mode"] === "build") {
    const ready = await collectTurnBuildEvidence(db, operation, turn.id, turn.authority, collector);
    if (!ready) return null;
  }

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
  for (const review of reviews)
    collector.add(`candidate-review:${review.id}`, "artifact", review, 6_000);

  if (await collectTurnSkills(db, turn.loadedSkillRevisionIds, collector)) ownerId = turn.createdBy;

  // Raw source excerpts are supplementary, not a reason to drop the task,
  // exact Verification or loaded guidance when the item ceiling is reached.
  for (const artifact of artifacts) {
    if (artifact.reference.startsWith("code:")) developerOnly = true;
    collector.add(
      `turn:${turn.id}:source:${artifact.ordinal}`,
      "artifact",
      `${artifact.reference}\n${artifact.body}`,
      2_500,
      artifact.truncated,
    );
  }
  // Native tools are added only after the final scope/authority checks.
  // A summary or missing archive never stands in for an observed tool trace.
  return {
    ownerId,
    developerOnly,
    activity,
    outcome: operation.outcome,
    settledAt: operation.settledAt,
    nativeTurnID,
  };
}
