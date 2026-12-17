import { and, count, eq, inArray, lte, sql as typedSQL } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import {
  learningCase as caseRecord,
  learningReview,
  project,
  learningProposal as proposalRecord,
  ticketConversation,
} from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import {
  type LearningProposal,
  learningBatchSize,
  learningDecisionCommand,
  learningPolicyCommand,
  learningProposal,
  learningReviewNowCommand,
  learningReviewWindowMs,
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
  type LearningDrizzle,
  learningAuthorityIn,
  learningEnabledIn,
  notifyLearningInvalidation,
  readProposalsWithReview,
} from "./support";
import { loadLearningView } from "./view-query";

async function setLearningPolicy(database: LearningDatabase, userId: string, raw: unknown) {
  const input = learningPolicyCommand.parse(raw);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await learningAuthorityIn(sql, userId, input.projectId);
    const version = input.expectedVersion + 1;
    const [updated] = await db
      .update(project)
      .set({
        learningPolicy: typedSQL`jsonb_set(coalesce(${project.learningPolicy}, '{}'::jsonb), ARRAY['project']::text[], jsonb_build_object('enabled', ${input.enabled}::boolean, 'version', ${version}::int, 'updatedBy', ${userId}::text, 'updatedAt', to_jsonb(now())))`,
        updatedAt: typedSQL`now()`,
      })
      .where(
        and(
          eq(project.id, input.projectId),
          eq(
            typedSQL<number>`COALESCE((${project.learningPolicy}->'project'->>'version')::int, 0)`,
            input.expectedVersion,
          ),
        ),
      )
      .returning({ id: project.id });
    if (!updated)
      throw new CommandError("conflict", "Learning settings changed. Reload before saving.");
    await notifyLearningInvalidation(db, input.projectId);
    return { version };
  });
}

async function requestReviewNow(database: LearningDatabase, userId: string, raw: unknown) {
  const input = learningReviewNowCommand.parse(raw);
  const label = input.kind === "repo-audit" ? "A repository audit" : "A review of this work";
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await learningAuthorityIn(sql, userId, input.projectId);
    await requireSetupReady(sql, input.projectId);
    if (!(await learningEnabledIn(sql, input.projectId)))
      throw new CommandError("forbidden", "Learning is paused. Resume it to start a review.");

    await db
      .delete(learningReview)
      .where(
        and(
          eq(learningReview.projectId, input.projectId),
          eq(learningReview.kind, input.kind),
          eq(learningReview.state, "requested"),
          lte(
            learningReview.createdAt,
            typedSQL`now()-make_interval(secs=>${learningReviewWindowMs / 1000})`,
          ),
        ),
      );

    const [active] = await db
      .select({ state: learningReview.state })
      .from(learningReview)
      .where(
        and(
          eq(learningReview.projectId, input.projectId),
          eq(learningReview.kind, input.kind),
          inArray(learningReview.state, ["running", "requested"]),
        ),
      )
      .limit(1);
    if (active)
      throw new CommandError(
        "conflict",
        `${label} is already ${active.state === "running" ? "running" : "requested"}.`,
      );

    let scheduledCases = 0;
    if (input.kind === "work") {
      const limit = input.cases ?? learningBatchSize;
      const limited = db
        .select({ id: caseRecord.id })
        .from(caseRecord)
        .where(eligiblePendingCasePredicate(input.projectId))
        .limit(limit)
        .as("limited");
      const [eligible] = await db.select({ count: count() }).from(limited);
      if (!eligible?.count)
        throw new CommandError("conflict", "No selected case is waiting for a review.");
      scheduledCases = Math.min(eligible.count, limit);
    }

    const id = crypto.randomUUID();
    const [inserted] = await db
      .insert(learningReview)
      .values({
        id,
        projectId: input.projectId,
        kind: input.kind,
        reviewerId: userId,
        rubric: "",
        modelId: "",
        state: "requested",
        requestedCases: scheduledCases || null,
        input: [],
        ownerToken: id,
        ownerExpiresAt: typedSQL`now()`,
      })
      .onConflictDoNothing()
      .returning({ id: learningReview.id });
    if (!inserted)
      throw new CommandError(
        "conflict",
        `${label} is already ${(await hasRunningReview(db, input.projectId, input.kind)) ? "running" : "requested"}.`,
      );
    await notifyLearningInvalidation(db, input.projectId);
    return { kind: input.kind, cases: scheduledCases };
  });
}

function buildProposalsTicketSpec(contents: readonly LearningProposal[]) {
  const hasGuardrail = contents.some((item) => item.target === "guardrail");
  const title =
    contents.length === 1
      ? (contents[0]?.title ?? "Learning improvement")
      : hasGuardrail
        ? `Enforce ${contents.length} repository guardrails: ${contents[0]?.title ?? "guardrails"}`
        : `Learning improvements (${contents.length}): ${contents[0]?.title ?? "updates"}`;

  const description = contents
    .map((item, idx) => {
      const heading = contents.length > 1 ? `## ${idx + 1}. ${item.title} (${item.target})\n` : "";
      const editNote = item.edit
        ? `\n\n### Settings edit\nReview and apply in the owning settings (not a repository code change).\nTarget: \`${JSON.stringify(item.edit.target)}\`\n\n#### Before\n${item.edit.before}\n\n#### After\n${item.edit.after}`
        : "";
      return `${heading}${item.change}\n\n### Expected effect\n${item.expectedEffect}\n\n### Validation\n${item.validation}${editNote}`;
    })
    .join("\n\n---\n\n");

  const acceptanceCriteria = [
    ...(hasGuardrail
      ? [
          "Implement each guardrail in the repository's existing idiomatic linter, analyzer, or check toolchain wired into the standard repository check command.",
          "Add automated unit/contract tests proving both true positive (the defect pattern fails) and false positive (the canonical replacement and legitimate cases pass).",
          "Fix existing violations in the repository or add an explicit baseline/ratchet with a stale-entry check so removed exceptions cannot rot.",
          "Include the canonical replacement pattern in each diagnostic message, and add at most 1–2 concise lines in AGENTS.md if helpful for future agents.",
        ]
      : []),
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
    description,
    canonical: canonicalRequirementContent({ summary, acceptanceCriteria, nonGoals }),
  };
}

async function createProposalsTicket(
  db: LearningDrizzle,
  projectId: string,
  contents: readonly LearningProposal[],
  userId: string,
): Promise<string> {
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
      document: { id: crypto.randomUUID(), authorKind: "ai" },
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
  userId: string,
  raw: unknown,
): Promise<{ ticketId: string | null }> {
  const input = learningDecisionCommand.parse(raw);
  const isTicket = input.decision === "create-ticket";
  const ids = isTicket ? [...new Set(input.proposalIds)] : [input.proposalId];

  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const rows = await readProposalsWithReview(db, inArray(proposalRecord.id, ids));
    const projectId = rows[0]?.projectId;
    if (!projectId || rows.length !== ids.length)
      throw new CommandError(
        "not-found",
        isTicket ? "One or more selected improvements were not found" : "Improvement not found",
      );
    if (rows.some((item) => item.projectId !== projectId))
      throw new CommandError("conflict", "Bundled improvements must belong to the same project.");
    await learningAuthorityIn(sql, userId, projectId);
    const conflictMsg = isTicket
      ? "One or more selected improvements already have a decision."
      : "This improvement already has a decision";
    if (rows.some((item) => item.state !== "proposed"))
      throw new CommandError("conflict", conflictMsg);

    const ticketId = isTicket
      ? await createProposalsTicket(
          db,
          projectId,
          rows.map((item) => learningProposal.parse(item.content)),
          userId,
        )
      : null;

    const updated = await db
      .update(proposalRecord)
      .set({
        state: isTicket ? "ticket-created" : "dismissed",
        decidedBy: userId,
        decidedAt: typedSQL`now()`,
        ticketId,
      })
      .where(and(inArray(proposalRecord.id, ids), eq(proposalRecord.state, "proposed")))
      .returning({ id: proposalRecord.id });
    if (updated.length !== ids.length) throw new CommandError("conflict", conflictMsg);
    await notifyLearningInvalidation(db, projectId);
    return { ticketId };
  });
}

export function createLearningService(database: LearningDatabase, providedAccess?: LearningAccess) {
  const access = providedAccess ?? createAccessController(database);
  return {
    get: (userId: string, projectId: string | null) =>
      loadLearningView(database, userId, projectId, access),
    set: (userId: string, raw: unknown) => setLearningPolicy(database, userId, raw),
    reviewNow: (userId: string, raw: unknown) => requestReviewNow(database, userId, raw),
    decide: (userId: string, raw: unknown) => decideLearningProposal(database, userId, raw),
  };
}
