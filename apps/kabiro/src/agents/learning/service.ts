import { and, count, eq, inArray, isNotNull, sql as typedSQL } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import {
  learningCase as caseRecord,
  project,
  learningProposal as proposalRecord,
  ticketConversation,
} from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { requirementDigest } from "#domain/digests";
import {
  type LearningCase,
  type LearningProposal,
  learningBatchSize,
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
import { createAccessController } from "../../platform/access/api";
import { requireSetupReady } from "../../platform/setup/execution-gate";
import { CommandError } from "../../shared/command-error";
import {
  eligiblePendingCasePredicate,
  hasRunningReview,
  type LearningAccess,
  type LearningDatabase,
  type LearningTargets,
  learningAuthorityIn,
  learningEnabledIn,
  lockProposalsWithReview,
  lockProposalWithReview,
  makeApplicationRecord,
  pendingReviewRequests,
  readLearningReviewInput,
  readProposalWithReview,
  serializeLearningProject,
} from "./support";
import { createLearningTargets, learningEditDigest } from "./targets";
import { loadLearningView } from "./view-query";

type DecisionInput = typeof learningDecisionCommand._output;

async function setLearningPolicy(database: LearningDatabase, userId: string, raw: unknown) {
  const input = learningPolicyCommand.parse(raw);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await learningAuthorityIn(sql, userId, input.projectId);
    const [row] = await db
      .select({ learningPolicy: project.learningPolicy })
      .from(project)
      .where(eq(project.id, input.projectId))
      .for("update");
    if ((row?.learningPolicy?.["project"]?.version ?? 0) !== input.expectedVersion)
      throw new CommandError("conflict", "Learning settings changed. Reload before saving.");
    const version = input.expectedVersion + 1;
    await db
      .update(project)
      .set({
        learningPolicy: typedSQL`jsonb_set(coalesce(${project.learningPolicy}, '{}'::jsonb), ARRAY['project']::text[], jsonb_build_object('enabled', ${input.enabled}::boolean, 'version', ${version}::int, 'updatedBy', ${userId}::text, 'updatedAt', to_jsonb(now())))`,
        updatedAt: typedSQL`now()`,
      })
      .where(eq(project.id, input.projectId));
    return { version };
  });
}

async function countEligibleWorkCasesIn(
  db: ReturnType<typeof drizzleTransaction>,
  projectId: string,
  requestedCases: number | undefined,
) {
  const limit = requestedCases ?? learningBatchSize;
  const limited = db
    .select({ id: caseRecord.id })
    .from(caseRecord)
    .where(eligiblePendingCasePredicate(projectId))
    .limit(limit)
    .as("limited");
  const [eligible] = await db.select({ count: count() }).from(limited);
  if (!eligible?.count)
    throw new CommandError("conflict", "No selected case is waiting for a review.");
  return Math.min(eligible.count, limit);
}

async function requestReviewNow(database: LearningDatabase, userId: string, raw: unknown) {
  const input = learningReviewNowCommand.parse(raw);
  const label = input.kind === "repo-audit" ? "A repository audit" : "A review of this work";
  return serializeLearningProject(input.projectId, () =>
    database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      await learningAuthorityIn(sql, userId, input.projectId);
      await requireSetupReady(sql, input.projectId);
      await db
        .select({ id: project.id })
        .from(project)
        .where(eq(project.id, input.projectId))
        .for("update");
      if (!(await learningEnabledIn(sql, input.projectId)))
        throw new CommandError("forbidden", "Learning is paused. Resume it to start a review.");
      if (await hasRunningReview(db, input.projectId, input.kind))
        throw new CommandError("conflict", `${label} is already running.`);
      const pending = await pendingReviewRequests(sql, input.projectId);
      if (pending.some((item) => item.kind === input.kind))
        throw new CommandError("conflict", `${label} is already requested.`);

      const scheduledCases =
        input.kind === "work"
          ? await countEligibleWorkCasesIn(db, input.projectId, input.cases)
          : 0;

      await db
        .update(project)
        .set({
          learningReviewRequests: typedSQL`COALESCE(
            (SELECT jsonb_agg(elem ORDER BY (elem->>'requestedAt')::timestamptz)
             FROM jsonb_array_elements(${project.learningReviewRequests}) AS elem
             WHERE (elem->>'requestedAt')::timestamptz > now()-make_interval(secs=>${learningReviewWindowMs / 1000})),
            '[]'::jsonb
          ) || jsonb_build_array(jsonb_build_object(
            'id', ${crypto.randomUUID()}::text,
            'actorId', ${userId}::text,
            'kind', ${input.kind}::text,
            'cases', ${scheduledCases || null}::int,
            'requestedAt', to_jsonb(now())
          ))`,
        })
        .where(eq(project.id, input.projectId));
      return { kind: input.kind, cases: scheduledCases };
    }),
  );
}

async function applyProposalEdit(
  sql: DatabaseTransaction,
  db: ReturnType<typeof drizzleTransaction>,
  targets: LearningTargets,
  proposal: { projectId: string },
  cases: LearningCase[],
  content: LearningProposal,
  scope: { scope: "personal" | "project" | "system"; label: string } | null,
  input: Extract<DecisionInput, { decision: "apply" }>,
  userId: string,
  revisionId: string,
): Promise<{ applicationId: string; revisionId: string }> {
  if (!content.edit || !scope || input.editDigest !== learningEditDigest(content.edit))
    throw new CommandError("conflict", "Confirm the exact proposed edit before applying it.");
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
    "work",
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
  const id = crypto.randomUUID();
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
      application: makeApplicationRecord({
        id,
        proposalId: input.proposalId,
        target: t,
        editDigest: input.editDigest,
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

function buildProposalsTicketSpec(contents: readonly LearningProposal[]) {
  const hasGuardrail = contents.some((item) => item.target === "guardrail");
  const title =
    contents.length === 1
      ? (contents[0]?.title ?? "Learning improvement")
      : hasGuardrail
        ? `Enforce ${contents.length} repository guardrails: ${contents[0]?.title ?? "guardrails"}`
        : `Learning improvements (${contents.length}): ${contents[0]?.title ?? "updates"}`;

  const sections = contents.map((item, idx) => {
    const heading = contents.length > 1 ? `## ${idx + 1}. ${item.title} (${item.target})\n` : "";
    const editNote = item.edit
      ? `\n\n### Settings edit\nReview and apply in the owning settings (not a repository code change).\nTarget: \`${JSON.stringify(item.edit.target)}\`\n\n#### Before\n${item.edit.before}\n\n#### After\n${item.edit.after}`
      : "";
    return `${heading}${item.change}\n\n### Expected effect\n${item.expectedEffect}\n\n### Validation\n${item.validation}${editNote}`;
  });

  const guardrailCriteria = hasGuardrail
    ? [
        "Implement each guardrail in the repository's existing idiomatic linter, analyzer, or check toolchain wired into the standard repository check command.",
        "Add automated unit/contract tests proving both true positive (the defect pattern fails) and false positive (the canonical replacement and legitimate cases pass).",
        "Fix existing violations in the repository or add an explicit baseline/ratchet with a stale-entry check so removed exceptions cannot rot.",
        "Include the canonical replacement pattern in each diagnostic message, and add at most 1–2 concise lines in AGENTS.md if helpful for future agents.",
      ]
    : [];
  const acceptanceCriteria = [
    ...guardrailCriteria,
    ...contents.map((item) => item.validation),
  ].slice(0, 16);

  const nonGoals = [
    "Do not weaken security, confirmed requirements, independent review, or protected Verification gates.",
    "Keep .forgejo/workflows/kabiro-verification.yml unchanged. Optimize or extend project checks, analyzers, or tests instead.",
    ...(hasGuardrail
      ? [
          "Do not introduce a competing lint framework when the repository already has an established check toolchain, and do not add unjustified suppressions to bypass the rule.",
        ]
      : []),
  ];

  const summary =
    contents.length === 1
      ? (contents[0]?.change ?? "")
      : contents.map((item, i) => `${i + 1}. ${item.title}: ${item.change}`).join("\n\n");

  return {
    title: title.slice(0, 200),
    description: sections.join("\n\n---\n\n"),
    canonical: canonicalRequirementContent({ summary, acceptanceCriteria, nonGoals }),
  };
}

async function createProposalsTicket(
  db: ReturnType<typeof drizzleTransaction>,
  projectId: string,
  contents: readonly LearningProposal[],
  editDigest: string | null,
  userId: string,
): Promise<string> {
  if (contents.length > 1 && contents.some((item) => Boolean(item.edit))) {
    throw new CommandError(
      "conflict",
      "Settings-edit proposals must be reviewed and created individually, not bundled.",
    );
  }
  if (contents.length === 1 && contents[0]?.edit) {
    if (editDigest !== learningEditDigest(contents[0].edit))
      throw new CommandError(
        "conflict",
        "Confirm the exact proposed edit before sharing it as a Ticket.",
      );
  }
  const ticketId = crypto.randomUUID();
  const spec = buildProposalsTicketSpec(contents);
  await insertInitialTicketIn(db, {
    id: ticketId,
    projectId,
    title: spec.title,
    description: spec.description,
    state: "ready",
    createdBy: userId,
    authoring: {
      requirement: { id: crypto.randomUUID(), canonicalContent: spec.canonical },
      document: {
        id: crypto.randomUUID(),
        inputDigest: requirementDigest(spec.canonical),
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
  await notifyInvalidation(
    db,
    conversationInvalidationEvents({ projectId, ticketId, audience: "shared" }),
  );
  return ticketId;
}

async function decideLearningProposal(
  database: LearningDatabase,
  targets: LearningTargets,
  userId: string,
  raw: unknown,
): Promise<{ applicationId: string; revisionId: string } | { ticketId: string | null }> {
  const input = learningDecisionCommand.parse(raw);

  if (input.decision === "create-ticket") {
    const uniqueIds = [...new Set(input.proposalIds)];
    const firstPreview = await readProposalWithReview(database.db, (row) =>
      eq(row.id, uniqueIds[0] ?? ""),
    );
    if (!firstPreview) throw new CommandError("not-found", "Improvement not found");

    return database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      await learningAuthorityIn(sql, userId, firstPreview.projectId);
      const locked = await lockProposalsWithReview(db, (row) => inArray(row.id, uniqueIds));
      if (locked.length !== uniqueIds.length)
        throw new CommandError("not-found", "One or more selected improvements were not found");
      if (locked.some((item) => item.projectId !== firstPreview.projectId))
        throw new CommandError("conflict", "Bundled improvements must belong to the same project.");
      if (locked.some((item) => item.state !== "proposed"))
        throw new CommandError(
          "conflict",
          "One or more selected improvements already have a decision.",
        );
      const contents = locked.map((item) => learningProposal.parse(item.content));
      const ticketId = await createProposalsTicket(
        db,
        firstPreview.projectId,
        contents,
        input.editDigest,
        userId,
      );
      await db
        .update(proposalRecord)
        .set({
          state: "ticket-created",
          decisionId: input.commandId,
          decidedBy: userId,
          decidedAt: typedSQL`now()`,
          ticketId,
        })
        .where(inArray(proposalRecord.id, uniqueIds));
      return { ticketId };
    });
  }

  const preview = await readProposalWithReview(database.db, (row) => eq(row.id, input.proposalId));
  if (!preview) throw new CommandError("not-found", "Improvement not found");
  const previewContent = learningProposal.parse(preview.content);
  const matchingEdit =
    input.decision === "apply" &&
    previewContent.edit &&
    input.editDigest === learningEditDigest(previewContent.edit)
      ? previewContent.edit
      : undefined;
  const preloadedCases = matchingEdit ? await readLearningReviewInput(preview.cases) : [];
  const revisionId = crypto.randomUUID();

  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await learningAuthorityIn(sql, userId, preview.projectId);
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
      );
    await db
      .update(proposalRecord)
      .set({
        state: "dismissed",
        decisionId: input.commandId,
        decidedBy: userId,
        decidedAt: typedSQL`now()`,
        ticketId: null,
      })
      .where(eq(proposalRecord.id, input.proposalId));
    return { ticketId: null };
  });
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

  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await learningAuthorityIn(sql, userId, preview.projectId);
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
    if (app.state !== "applied" || app.appliedRevisionId !== input.expectedRevisionId)
      throw new CommandError("conflict", "This is not the current applied improvement.");
    const saved = await targets.revert(sql, {
      target: learningTarget.parse(app.target),
      appliedRevisionId: app.appliedRevisionId,
      appliedVersion: app.appliedVersion,
      previousPolicyId: app.previousPolicyId ?? null,
      previousInstructions: app.previousInstructions ?? null,
      userId,
      projectId: source.projectId,
      revisionId,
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
    get: (userId: string, projectId: string | null) =>
      loadLearningView(database, targets, userId, projectId, access),
    set: (userId: string, raw: unknown) => setLearningPolicy(database, userId, raw),
    reviewNow: (userId: string, raw: unknown) => requestReviewNow(database, userId, raw),
    decide: (userId: string, raw: unknown) =>
      decideLearningProposal(database, targets, userId, raw),
    rollback: (userId: string, raw: unknown) =>
      rollbackLearningApplication(database, targets, userId, raw),
  };
}
