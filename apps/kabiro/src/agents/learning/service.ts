import { and, count, eq, isNotNull, sql as typedSQL } from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import {
  learningCase as caseRecord,
  knowledgePage,
  learningReview,
  project,
  learningProposal as proposalRecord,
  ticketConversation,
} from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { requirementDigest } from "#domain/digests";
import {
  applyLearningEdit,
  type LearningCase,
  learningDecisionCommand,
  learningPolicyCommand,
  learningProposal,
  learningReviewNowCommand,
  learningReviewWindowMs,
  learningRollbackCommand,
  learningTarget,
  validateLearningResult,
} from "#domain/learning";
import { canonicalRequirementContent } from "#domain/requirement";
import {
  appendKnowledgeRevision,
  type PreStoredKnowledgeRevisions,
  readKnowledgeRevisions,
  storeKnowledgeRevisions,
} from "../../planning/knowledge/edit";
import { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  eligiblePendingCasePredicate,
  type LearningAccess,
  type LearningDatabase,
  type LearningTargets,
  learningAuthorityIn,
  learningEnabledIn,
  lockProposalWithReview,
  makeApplicationRecord,
  ownerPredicate,
  pendingReviewRequests,
  readLearningReviewInput,
  readProposalWithReview,
  serializeLearningGroup,
} from "./support";
import { createLearningTargets, learningActivation, learningEditDigest } from "./targets";
import { loadLearningView } from "./view-query";

type DecisionInput = typeof learningDecisionCommand._output;
type ProposalContent = typeof learningProposal._output;

async function setLearningPolicy(database: LearningDatabase, userId: string, raw: unknown) {
  const input = learningPolicyCommand.parse(raw);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await projectAuthorityIn(sql, userId, input.projectId, input.scope === "project");
    const [row] = await db
      .select({ learningPolicy: project.learningPolicy })
      .from(project)
      .where(eq(project.id, input.projectId))
      .for("update");
    const slot = input.scope === "personal" ? userId : "project";
    if ((row?.learningPolicy?.[slot]?.version ?? 0) !== input.expectedVersion)
      throw new CommandError("conflict", "Learning settings changed. Reload before saving.");
    const version = input.expectedVersion + 1;
    await db
      .update(project)
      .set({
        learningPolicy: typedSQL`jsonb_set(coalesce(${project.learningPolicy}, '{}'::jsonb), ARRAY[${slot}]::text[], jsonb_build_object('enabled', ${input.enabled}::boolean, 'version', ${version}::int, 'updatedBy', ${userId}::text, 'updatedAt', to_jsonb(now())))`,
        updatedAt: typedSQL`now()`,
      })
      .where(eq(project.id, input.projectId));
    return { version };
  });
}

async function requestReviewNow(database: LearningDatabase, userId: string, raw: unknown) {
  const input = learningReviewNowCommand.parse(raw);
  const ownerId = input.scope === "personal" ? userId : null;
  const group = { projectId: input.projectId, ownerId, developerOnly: input.developerOnly };
  return serializeLearningGroup(group, () =>
    database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      await learningAuthorityIn(sql, userId, { ...group, managerOnly: input.scope === "project" });
      await db
        .select({ id: project.id })
        .from(project)
        .where(eq(project.id, input.projectId))
        .for("update");
      if (!(await learningEnabledIn(sql, input.projectId, ownerId)))
        throw new CommandError("forbidden", "Learning is paused. Resume it to review now.");
      const [busy] = await db
        .select({ id: learningReview.id })
        .from(learningReview)
        .where(
          and(
            eq(learningReview.projectId, input.projectId),
            ownerPredicate(learningReview.ownerId, ownerId),
            eq(learningReview.developerOnly, input.developerOnly),
            eq(learningReview.state, "running"),
          ),
        );
      if (busy) throw new CommandError("conflict", "A review of this work is already running.");
      const pending = await pendingReviewRequests(sql, { projectId: input.projectId, ownerId });
      if (pending.some((item) => item.developerOnly === input.developerOnly))
        throw new CommandError("conflict", "A review of this work is already requested.");
      const limited = db
        .select({ id: caseRecord.id })
        .from(caseRecord)
        .where(eligiblePendingCasePredicate(db, group))
        .limit(input.cases)
        .as("limited");
      const [eligible] = await db.select({ count: count() }).from(limited);
      if (!eligible?.count)
        throw new CommandError("conflict", "No selected case is waiting for a review.");
      const result = { cases: Math.min(eligible.count, input.cases) };
      await db
        .update(project)
        .set({
          learningReviewRequests: typedSQL`COALESCE(
            (
              SELECT jsonb_agg(elem ORDER BY (elem->>'requestedAt')::timestamptz)
              FROM jsonb_array_elements(${project.learningReviewRequests}) AS elem
              WHERE (elem->>'requestedAt')::timestamptz > now()-make_interval(secs=>${learningReviewWindowMs / 1000})
            ),
            '[]'::jsonb
          ) || jsonb_build_array(
            jsonb_build_object(
              'id', ${crypto.randomUUID()}::text,
              'actorId', ${userId}::text,
              'ownerId', ${ownerId}::text,
              'developerOnly', ${input.developerOnly}::boolean,
              'cases', ${input.cases}::int,
              'requestedAt', to_jsonb(now())
            )
          )`,
        })
        .where(eq(project.id, input.projectId));
      return result;
    }),
  );
}

async function applyProposalEdit(
  sql: DatabaseTransaction,
  db: ReturnType<typeof drizzleTransaction>,
  targets: LearningTargets,
  proposal: { projectId: string; ownerId: string | null },
  cases: LearningCase[],
  content: ProposalContent,
  scope: { scope: "personal" | "project" | "system"; label: string } | null,
  input: DecisionInput,
  userId: string,
  revisionId: string,
  preStoredKnowledgeRevisions?: PreStoredKnowledgeRevisions,
): Promise<{ applicationId: string; revisionId: string }> {
  if (!content.edit || !scope || input.editDigest !== learningEditDigest(content.edit))
    throw new CommandError("conflict", "Confirm the exact proposed edit before applying it.");
  if (proposal.ownerId && scope.scope !== "personal" && !input.releasePrivate)
    throw new CommandError(
      "forbidden",
      "Explicitly release this exact private edit before changing shared guidance.",
    );
  validateLearningResult(
    {
      cases: cases.map((item) => ({
        caseId: item.id,
        fulfillment: "unknown",
        rework: "unknown",
        verification: "unknown",
        explanation: "Checking the proposed edit against retained evidence.",
        evidenceIds: [],
      })),
      findings: [],
      proposals: [content],
    },
    cases,
  );
  const t = content.edit.target;
  const [reverted] = await db
    .select({ id: proposalRecord.id })
    .from(proposalRecord)
    .where(
      and(
        isNotNull(proposalRecord.application),
        eq(typedSQL<string>`${proposalRecord.application}->>'state'`, "reverted"),
        eq(typedSQL<string>`${proposalRecord.application}->'target'->>'kind'`, t.kind),
        eq(typedSQL<string>`${proposalRecord.application}->'target'->>'id'`, t.id),
        eq(typedSQL<string>`${proposalRecord.application}->'target'->>'field'`, t.field),
        eq(typedSQL<string>`${proposalRecord.content}->'edit'->>'after'`, content.edit.after),
      ),
    )
    .limit(1);
  if (reverted)
    throw new CommandError(
      "conflict",
      "This edit was already rolled back. Reassess its cause rather than applying it again.",
    );
  const id: string = crypto.randomUUID();
  const saved = await targets.apply(sql, {
    edit: content.edit,
    userId,
    projectId: proposal.projectId,
    revisionId,
    preStoredKnowledgeRevisions,
  });
  await db
    .update(proposalRecord)
    .set({
      state: "applied",
      decisionId: input.commandId,
      decidedBy: userId,
      decidedAt: typedSQL`now()`,
      application: makeApplicationRecord({
        id,
        proposalId: input.proposalId,
        target: t,
        editDigest: input.editDigest,
        activation: saved.activation,
        appliedRevisionId: saved.revisionId,
        appliedVersion: saved.version,
        appliedBy: userId,
        ...("previousPolicyId" in saved
          ? {
              previousPolicyId: saved.previousPolicyId,
              previousInstructions: saved.previousInstructions,
            }
          : {}),
      }),
    })
    .where(eq(proposalRecord.id, input.proposalId));
  return { applicationId: id, revisionId: saved.revisionId };
}

async function createProposalTicket(
  db: ReturnType<typeof drizzleTransaction>,
  proposal: { projectId: string; ownerId: string | null },
  content: ProposalContent,
  input: DecisionInput,
  userId: string,
): Promise<string> {
  if (proposal.ownerId && !input.releasePrivate)
    throw new CommandError(
      "forbidden",
      "Explicitly share the displayed private proposal before creating a shared Ticket",
    );
  if (content.edit && input.editDigest !== learningEditDigest(content.edit))
    throw new CommandError(
      "conflict",
      "Confirm the exact proposed edit before sharing it as a Ticket.",
    );
  const ticketId: string = crypto.randomUUID();
  const editNote = content.edit
    ? `\n\nExact Settings edit request. Review it in the owning settings; this is not a repository implementation task.\nTarget ${JSON.stringify(content.edit.target)}\n\nBefore\n${content.edit.before}\n\nAfter\n${content.edit.after}`
    : "";
  const canonical = canonicalRequirementContent({
    summary: content.change,
    acceptanceCriteria: [content.validation],
    nonGoals: [
      "Do not weaken security, confirmed requirements, independent review or protected Verification gates.",
      "Keep .forgejo/workflows/kabiro-verification.yml unchanged. Optimize project checks, tests or auxiliary CI instead.",
    ],
  });
  await insertInitialTicketIn(db, {
    id: ticketId,
    projectId: proposal.projectId,
    title: content.title,
    description: `AI work-review proposal. No implementation or Delivery is approved.\n\n${content.change}\n\nExpected effect\n${content.expectedEffect}\n\nValidation\n${content.validation}${editNote}`,
    state: "ready",
    createdBy: userId,
    authoring: {
      requirement: { id: crypto.randomUUID(), canonicalContent: canonical },
      document: {
        id: crypto.randomUUID(),
        inputDigest: requirementDigest(canonical),
        authorKind: "ai",
      },
    },
  });
  await db.insert(ticketConversation).values({
    id: crypto.randomUUID(),
    projectId: proposal.projectId,
    ticketId,
    mode: "plan",
    createdBy: userId,
  });
  await notifyInvalidation(
    db,
    conversationInvalidationEvents({
      projectId: proposal.projectId,
      ticketId,
      audience: "shared",
    }),
  );
  return ticketId;
}

function isDecisionIdUniqueViolation(cause: unknown): boolean {
  let current: unknown = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const pg = current as {
      code?: unknown;
      constraint_name?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    if (
      pg.code === "23505" &&
      (pg.constraint_name === "learning_proposal_decision_id_key" ||
        pg.constraint === "learning_proposal_decision_id_key")
    )
      return true;
    current = pg.cause;
  }
  return false;
}

async function decideLearningProposal(
  database: LearningDatabase,
  targets: LearningTargets,
  userId: string,
  raw: unknown,
): Promise<{ applicationId: string; revisionId: string } | { ticketId: string | null }> {
  const input = learningDecisionCommand.parse(raw);
  const preview = await readProposalWithReview(database.db, (row) => eq(row.id, input.proposalId));
  if (!preview) throw new CommandError("not-found", "Improvement not found");
  const previewContent = learningProposal.parse(preview.content);
  // Load object-storage review inputs outside the locked commit transaction.
  const preloadedCases =
    input.decision === "apply" &&
    previewContent.edit &&
    input.editDigest === learningEditDigest(previewContent.edit)
      ? await readLearningReviewInput(preview.cases)
      : [];

  const revisionId = crypto.randomUUID();
  let preStoredKnowledgeRevisions: PreStoredKnowledgeRevisions | undefined;
  if (
    input.decision === "apply" &&
    previewContent.edit?.target.kind === "knowledge" &&
    input.editDigest === learningEditDigest(previewContent.edit)
  ) {
    const target = previewContent.edit.target;
    const [page] = await database.db
      .select({
        title: knowledgePage.title,
        body: knowledgePage.currentBody,
        revisionId: knowledgePage.currentRevisionId,
        version: knowledgePage.version,
        commitSha: knowledgePage.sourceCommitSha,
        citations: knowledgePage.citations,
        revisions: knowledgePage.revisions,
      })
      .from(knowledgePage)
      .where(
        and(
          eq(knowledgePage.id, target.id),
          eq(knowledgePage.projectId, preview.projectId),
          eq(knowledgePage.state, "active"),
        ),
      );
    if (page && page.version === target.version && page.revisionId === target.revisionId) {
      let nextBody: string | undefined;
      try {
        nextBody = applyLearningEdit(page.body, previewContent.edit);
      } catch {
        nextBody = undefined;
      }
      if (nextBody !== undefined && nextBody !== page.body) {
        const existingRevisions = await readKnowledgeRevisions(page.revisions);
        const { revisions: nextRevisions } = appendKnowledgeRevision(existingRevisions, {
          id: revisionId,
          kind: "human",
          title: page.title,
          body: nextBody,
          sourceCommitSha: page.commitSha,
          citations: page.citations,
          generationId: null,
          createdBy: userId,
        });
        preStoredKnowledgeRevisions = {
          expectedVersion: page.version,
          expectedRevisionId: page.revisionId,
          stored: await storeKnowledgeRevisions(nextRevisions),
        };
      }
    }
  }

  try {
    return await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      // Global lock order: account_access -> project_membership -> project -> learning_proposal.
      await learningAuthorityIn(sql, userId, preview);
      if (!preview.ownerId && input.decision !== "apply")
        await projectAuthorityIn(sql, userId, preview.projectId, true);
      const scope =
        input.decision === "apply" && previewContent.edit
          ? await targets.authorize(sql, previewContent.edit.target, userId, preview.projectId)
          : null;
      const proposal = await lockProposalWithReview(db, (row) => eq(row.id, input.proposalId));
      if (!proposal) throw new CommandError("not-found", "Improvement not found");
      if (proposal.state !== "proposed")
        throw new CommandError("conflict", "This improvement already has a decision");
      const content = learningProposal.parse(proposal.content);
      if (input.decision === "apply")
        return applyProposalEdit(
          sql,
          db,
          targets,
          proposal,
          preloadedCases,
          content,
          scope,
          input,
          userId,
          revisionId,
          preStoredKnowledgeRevisions,
        );
      const ticketId: string | null =
        input.decision === "create-ticket"
          ? await createProposalTicket(db, proposal, content, input, userId)
          : null;
      await db
        .update(proposalRecord)
        .set({
          state: ticketId ? "ticket-created" : "dismissed",
          decisionId: input.commandId,
          decidedBy: userId,
          decidedAt: typedSQL`now()`,
          ticketId,
        })
        .where(eq(proposalRecord.id, input.proposalId));
      return { ticketId };
    });
  } catch (cause) {
    if (isDecisionIdUniqueViolation(cause))
      throw new CommandError(
        "conflict",
        "This command identity was already used for another decision.",
      );
    throw cause;
  }
}

async function rollbackLearningApplication(
  database: LearningDatabase,
  targets: LearningTargets,
  userId: string,
  raw: unknown,
) {
  const input = learningRollbackCommand.parse(raw);
  const preview = await readProposalWithReview(database.db, (row) =>
    and(
      isNotNull(row.application),
      eq(typedSQL<string>`${row.application}->>'id'`, input.applicationId),
    ),
  );
  if (!preview?.application) throw new CommandError("not-found", "Applied improvement not found");
  const previewTarget = learningTarget.parse(preview.application.target);
  const revisionId = crypto.randomUUID();
  let preStoredKnowledgeRevisions: PreStoredKnowledgeRevisions | undefined;
  let preloadedOriginalText: string | undefined;
  if (previewTarget.kind === "knowledge") {
    const [page] = await database.db
      .select({
        title: knowledgePage.title,
        body: knowledgePage.currentBody,
        revisionId: knowledgePage.currentRevisionId,
        version: knowledgePage.version,
        commitSha: knowledgePage.sourceCommitSha,
        citations: knowledgePage.citations,
        revisions: knowledgePage.revisions,
      })
      .from(knowledgePage)
      .where(
        and(
          eq(knowledgePage.id, previewTarget.id),
          eq(knowledgePage.projectId, preview.projectId),
          eq(knowledgePage.state, "active"),
        ),
      );
    if (
      page &&
      page.version === preview.application.appliedVersion &&
      page.revisionId === preview.application.appliedRevisionId
    ) {
      const existingRevisions = await readKnowledgeRevisions(page.revisions);
      const before = existingRevisions.find((entry) => entry.id === previewTarget.revisionId);
      if (before) {
        preloadedOriginalText = before.body;
        if (before.body !== page.body) {
          const { revisions: nextRevisions } = appendKnowledgeRevision(existingRevisions, {
            id: revisionId,
            kind: "human",
            title: page.title,
            body: before.body,
            sourceCommitSha: page.commitSha,
            citations: page.citations,
            generationId: null,
            createdBy: userId,
          });
          preStoredKnowledgeRevisions = {
            expectedVersion: page.version,
            expectedRevisionId: page.revisionId,
            stored: await storeKnowledgeRevisions(nextRevisions),
          };
        }
      }
    }
  }

  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    // Global lock order: account_access -> project_membership -> project -> learning_proposal.
    await learningAuthorityIn(sql, userId, preview);
    await targets.authorize(sql, previewTarget, userId, preview.projectId);
    const source = await lockProposalWithReview(db, (row) =>
      and(
        eq(row.id, preview.proposalId),
        isNotNull(row.application),
        eq(typedSQL<string>`${row.application}->>'id'`, input.applicationId),
      ),
    );
    if (!source?.application) throw new CommandError("not-found", "Applied improvement not found");
    const app = source.application;
    const target = learningTarget.parse(app.target);
    if (app.state !== "applied" || app.appliedRevisionId !== input.expectedRevisionId)
      throw new CommandError("conflict", "This is not the current applied improvement.");
    const saved = await targets.revert(sql, {
      target,
      appliedRevisionId: app.appliedRevisionId,
      appliedVersion: app.appliedVersion,
      activation: z.array(learningActivation).parse(app.activation),
      previousPolicyId: app.previousPolicyId ?? null,
      previousInstructions: app.previousInstructions ?? null,
      userId,
      projectId: source.projectId,
      revisionId,
      preStoredKnowledgeRevisions,
      preloadedOriginalText,
    });
    await db
      .update(proposalRecord)
      .set({
        application: {
          ...app,
          state: "reverted",
          revertedRevisionId: saved.revisionId,
          revertedVersion: saved.version,
          revertedBy: userId,
          revertedAt: new Date().toISOString(),
        },
      })
      .where(eq(proposalRecord.id, source.proposalId));
    return { revisionId: saved.revisionId, version: saved.version };
  });
}

export function createLearningService(database: LearningDatabase, providedAccess?: LearningAccess) {
  const access = providedAccess ?? createAccessController(database);
  const targets = createLearningTargets(database);
  return {
    get: (userId: string, projectId: string | null, personal = false) =>
      loadLearningView(database, targets, userId, projectId, personal, access),
    set: (userId: string, raw: unknown) => setLearningPolicy(database, userId, raw),
    reviewNow: (userId: string, raw: unknown) => requestReviewNow(database, userId, raw),
    decide: (userId: string, raw: unknown) =>
      decideLearningProposal(database, targets, userId, raw),
    rollback: (userId: string, raw: unknown) =>
      rollbackLearningApplication(database, targets, userId, raw),
  };
}
