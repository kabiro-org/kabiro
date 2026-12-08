import { and, count, eq, exists, isNotNull, isNull, ne, or, sql as typedSQL } from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  learningCase as caseRecord,
  learningReview,
  project,
  projectMembership,
  learningProposal as proposalRecord,
  ticketConversation,
} from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import {
  learningDecisionCommand,
  learningPolicyCommand,
  learningProposal,
  learningReviewNowCommand,
  learningRollbackCommand,
  learningTarget,
  legacyWikiCallPattern,
  validateLearningResult,
} from "#domain/conversation/learning";
import { canonicalRequirementContent, requirementDigest } from "#domain/requirement/requirement";
import { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { learningAuthorityIn, learningEnabledIn } from "./authority";
import { readLearningReviewInput } from "./blobs";
import {
  advisoryLock,
  type LearningAccess,
  type LearningDatabase,
  type LearningTargets,
  lockProposalWithReview,
  ownerPredicate,
  policyScopeKey,
  recordLearningCommand,
  replayLearningCommand,
} from "./command-ledger";
import { pendingReviewRequests } from "./requests";
import { createLearningTargets, learningActivation, learningEditDigest } from "./targets";
import { loadLearningView } from "./view-query";

type DecisionInput = typeof learningDecisionCommand._output;
type ProposalContent = typeof learningProposal._output;

async function setLearningPolicy(database: LearningDatabase, userId: string, raw: unknown) {
  const input = learningPolicyCommand.parse(raw);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await projectAuthorityIn(sql, userId, input.projectId, input.scope === "project");
    const existing = await replayLearningCommand(sql, input.commandId, userId, input);
    if (existing) return existing.result;
    const ownerId = input.scope === "personal" ? userId : null;
    const slot = ownerId ?? "project";
    const key = policyScopeKey(input.projectId, ownerId);
    await advisoryLock(db, `learning-policy:${key}`);
    const [row] = await db
      .select({ learningPolicy: project.learningPolicy })
      .from(project)
      .where(eq(project.id, input.projectId));
    const current = row?.learningPolicy?.[slot];
    if ((current?.version ?? 0) !== input.expectedVersion)
      throw new CommandError("conflict", "Learning settings changed. Reload before saving.");
    const nextVersion = input.expectedVersion + 1;
    await db
      .update(project)
      .set({
        learningPolicy: typedSQL`jsonb_set(
          coalesce(${project.learningPolicy}, '{}'::jsonb),
          ARRAY[${slot}]::text[],
          jsonb_build_object(
            'enabled', ${input.enabled}::boolean,
            'automaticSkills', ${input.automaticSkills}::boolean,
            'version', ${nextVersion}::int,
            'updatedBy', ${userId}::text,
            'updatedAt', to_jsonb(now())
          )
        )`,
        updatedAt: typedSQL`now()`,
      })
      .where(eq(project.id, input.projectId));
    const result = { version: nextVersion };
    await recordLearningCommand(db, input.commandId, input.projectId, userId, input, result);
    return result;
  });
}

async function requestReviewNow(database: LearningDatabase, userId: string, raw: unknown) {
  const input = learningReviewNowCommand.parse(raw);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const ownerId = input.scope === "personal" ? userId : null;
    const group = { projectId: input.projectId, ownerId, developerOnly: input.developerOnly };
    // Spending Planning-model calls on shared work needs the same current Project manager
    // as pausing it. Private work needs only its owner, plus Developer access when required.
    await learningAuthorityIn(sql, userId, {
      ...group,
      managerOnly: input.scope === "project",
    });
    const existing = await replayLearningCommand(sql, input.commandId, userId, input);
    if (existing) return existing.result;
    await advisoryLock(
      db,
      `learning:${input.projectId}:${ownerId ?? "project"}:${input.developerOnly}`,
    );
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
    if (
      (await pendingReviewRequests(sql, { projectId: input.projectId, ownerId })).some(
        (item) => item.developerOnly === input.developerOnly,
      )
    )
      throw new CommandError("conflict", "A review of this work is already requested.");
    const limited = db
      .select({ id: caseRecord.id })
      .from(caseRecord)
      .where(
        and(
          eq(caseRecord.projectId, input.projectId),
          ownerPredicate(caseRecord.ownerId, ownerId),
          eq(caseRecord.developerOnly, input.developerOnly),
          eq(caseRecord.selected, true),
          isNull(caseRecord.batchId),
          typedSQL`NOT(${caseRecord.activity}='wiki' AND ${caseRecord.id} ~ ${legacyWikiCallPattern})`,
          or(
            ne(caseRecord.activity, "setup"),
            exists(
              db
                .select({ userId: projectMembership.userId })
                .from(projectMembership)
                .where(
                  and(
                    eq(projectMembership.projectId, caseRecord.projectId),
                    eq(projectMembership.userId, caseRecord.reviewerId),
                    eq(projectMembership.manageProject, true),
                  ),
                ),
            ),
            exists(
              db
                .select({ userId: accountAccess.userId })
                .from(accountAccess)
                .where(
                  and(
                    eq(accountAccess.userId, caseRecord.reviewerId),
                    isNotNull(accountAccess.administratorSince),
                  ),
                ),
            ),
          ),
        ),
      )
      .limit(input.cases)
      .as("limited");
    const [eligible] = await db.select({ count: count() }).from(limited);
    if (!eligible?.count)
      throw new CommandError("conflict", "No selected case is waiting for a review.");
    const result = { cases: Math.min(eligible.count, input.cases) };
    await recordLearningCommand(db, input.commandId, input.projectId, userId, input, result);
    return result;
  });
}

async function applyProposalEdit(
  sql: DatabaseTransaction,
  db: ReturnType<typeof drizzleTransaction>,
  targets: LearningTargets,
  proposal: { projectId: string; ownerId: string | null; cases: unknown },
  content: ProposalContent,
  scope: { scope: "personal" | "project" | "system"; label: string } | null,
  input: DecisionInput,
  userId: string,
) {
  if (!content.edit || !scope || input.editDigest !== learningEditDigest(content.edit))
    throw new CommandError("conflict", "Confirm the exact proposed edit before applying it.");
  if (proposal.ownerId && scope.scope !== "personal" && !input.releasePrivate)
    throw new CommandError(
      "forbidden",
      "Explicitly release this exact private edit before changing shared guidance.",
    );
  const cases = await readLearningReviewInput(proposal.cases);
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
  const [reverted] = await db
    .select({ id: proposalRecord.id })
    .from(proposalRecord)
    .where(
      and(
        isNotNull(proposalRecord.application),
        eq(typedSQL<string>`${proposalRecord.application}->>'state'`, "reverted"),
        eq(
          typedSQL<string>`${proposalRecord.application}->'target'->>'kind'`,
          content.edit.target.kind,
        ),
        eq(
          typedSQL<string>`${proposalRecord.application}->'target'->>'id'`,
          content.edit.target.id,
        ),
        eq(
          typedSQL<string>`${proposalRecord.application}->'target'->>'field'`,
          content.edit.target.field,
        ),
        eq(typedSQL<string>`${proposalRecord.content}->'edit'->>'after'`, content.edit.after),
      ),
    )
    .limit(1);
  if (reverted)
    throw new CommandError(
      "conflict",
      "This edit was already rolled back. Reassess its cause rather than applying it again.",
    );
  const id = crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const saved = await targets.apply(sql, {
    edit: content.edit,
    userId,
    projectId: proposal.projectId,
    revisionId,
  });
  await db
    .update(proposalRecord)
    .set({
      state: "applied",
      decisionId: input.commandId,
      decidedBy: userId,
      decidedAt: typedSQL`now()`,
      application: {
        id,
        proposalId: input.proposalId,
        target: content.edit.target,
        editDigest: input.editDigest,
        activation: saved.activation,
        appliedRevisionId: saved.revisionId,
        appliedVersion: saved.version,
        appliedBy: userId,
        comparisonId: null,
        createdAt: new Date().toISOString(),
        state: "applied",
        revertedRevisionId: null,
        revertedVersion: null,
        revertedBy: null,
        revertedComparisonId: null,
        revertedAt: null,
      },
    })
    .where(eq(proposalRecord.id, input.proposalId));
  const result = { applicationId: id, revisionId: saved.revisionId };
  await recordLearningCommand(db, input.commandId, proposal.projectId, userId, input, result);
  return result;
}

async function createProposalTicket(
  db: ReturnType<typeof drizzleTransaction>,
  projectId: string,
  content: ProposalContent,
  userId: string,
) {
  const ticketId = crypto.randomUUID();
  // Only this explicitly displayed proposal is shared, not its private
  // source packet, transcript, findings or personal configuration.
  const description = `AI work-review proposal. No implementation or Delivery is approved.\n\n${content.change}\n\nExpected effect\n${content.expectedEffect}\n\nValidation\n${content.validation}${
    content.edit
      ? `\n\nExact Settings edit request. Review it in the owning settings; this is not a repository implementation task.\nTarget ${JSON.stringify(content.edit.target)}\n\nBefore\n${content.edit.before}\n\nAfter\n${content.edit.after}`
      : ""
  }`;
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
    projectId,
    title: content.title,
    description,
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
    projectId,
    ticketId,
    mode: "plan",
    createdBy: userId,
  });
  return ticketId;
}

function validateCreateTicketDecision(
  proposal: { ownerId: string | null },
  content: ProposalContent,
  input: DecisionInput,
) {
  if (input.decision !== "create-ticket") return;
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
}

async function decideLearningProposal(
  database: LearningDatabase,
  targets: LearningTargets,
  userId: string,
  raw: unknown,
) {
  const input = learningDecisionCommand.parse(raw);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const proposal = await lockProposalWithReview(db, (row) => eq(row.id, input.proposalId));
    if (!proposal) throw new CommandError("not-found", "Improvement not found");
    const content = learningProposal.parse(proposal.content);
    if (input.decision === "apply" && content.edit?.target.kind === "skill")
      await advisoryLock(db, "kabiro-skills");
    await learningAuthorityIn(sql, userId, proposal);
    if (!proposal.ownerId && input.decision !== "apply")
      await projectAuthorityIn(sql, userId, proposal.projectId, true);
    const scope =
      input.decision === "apply" && content.edit
        ? await targets.authorize(sql, content.edit.target, userId, proposal.projectId)
        : null;
    const existing = await replayLearningCommand(sql, input.commandId, userId, input);
    if (existing) return existing.result;
    if (proposal.state !== "proposed")
      throw new CommandError("conflict", "This improvement already has a decision");
    validateCreateTicketDecision(proposal, content, input);
    if (input.decision === "apply")
      return applyProposalEdit(sql, db, targets, proposal, content, scope, input, userId);
    const ticketId =
      input.decision === "create-ticket"
        ? await createProposalTicket(db, proposal.projectId, content, userId)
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
    const result = { ticketId };
    await recordLearningCommand(db, input.commandId, proposal.projectId, userId, input, result);
    return result;
  });
}

async function rollbackLearningApplication(
  database: LearningDatabase,
  targets: LearningTargets,
  userId: string,
  raw: unknown,
) {
  const input = learningRollbackCommand.parse(raw);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const source = await lockProposalWithReview(db, (row) =>
      and(
        isNotNull(row.application),
        eq(typedSQL<string>`${row.application}->>'id'`, input.applicationId),
      ),
    );
    if (!source?.application) throw new CommandError("not-found", "Applied improvement not found");
    const application = source.application;
    const target = learningTarget.parse(application.target);
    if (target.kind === "skill") await advisoryLock(db, "kabiro-skills");
    await learningAuthorityIn(sql, userId, source);
    await targets.authorize(sql, target, userId, source.projectId);
    const old = await replayLearningCommand(sql, input.commandId, userId, input);
    if (old) return old.result;
    if (
      application.state !== "applied" ||
      application.appliedRevisionId !== input.expectedRevisionId
    )
      throw new CommandError("conflict", "This is not the current applied improvement.");
    const saved = await targets.revert(sql, {
      target,
      appliedRevisionId: application.appliedRevisionId,
      appliedVersion: application.appliedVersion,
      activation: z.array(learningActivation).parse(application.activation),
      userId,
      projectId: source.projectId,
      revisionId: crypto.randomUUID(),
    });
    await db
      .update(proposalRecord)
      .set({
        application: {
          ...application,
          state: "reverted",
          revertedRevisionId: saved.revisionId,
          revertedVersion: saved.version,
          revertedBy: userId,
          revertedAt: new Date().toISOString(),
        },
      })
      .where(eq(proposalRecord.id, source.proposalId));
    const result = { revisionId: saved.revisionId, version: saved.version };
    await recordLearningCommand(db, input.commandId, source.projectId, userId, input, result);
    return result;
  });
}

export function createLearningService(database: LearningDatabase, providedAccess?: LearningAccess) {
  const access = providedAccess ?? createAccessController(database);
  const targets = createLearningTargets(database);
  return {
    get(userId: string, projectId: string | null, personal = false) {
      return loadLearningView(database, targets, userId, projectId, personal, access);
    },
    set(userId: string, raw: unknown) {
      return setLearningPolicy(database, userId, raw);
    },
    reviewNow(userId: string, raw: unknown) {
      return requestReviewNow(database, userId, raw);
    },
    decide(userId: string, raw: unknown) {
      return decideLearningProposal(database, targets, userId, raw);
    },
    rollback(userId: string, raw: unknown) {
      return rollbackLearningApplication(database, targets, userId, raw);
    },
  };
}
