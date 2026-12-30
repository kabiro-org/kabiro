import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "#db/client";
import { knowledgePage, project, ticket, ticketConversation, verification } from "#db/schema";
import {
  buildBrowserInstructions,
  changeAgentPromptInput,
  changeAgentRepairInput,
  changeAgentStartInput,
  codingAdmissionInput,
} from "#domain/agent-execution";
import type { CodingReasoning, ModelConnectionReference, PlanningReasoning } from "#domain/models";
import {
  candidateReviewInstructions,
  candidateReviewResultInput,
  correctionReviewInstructions,
} from "#domain/review";
import { type ForgeClient, observeCandidateChecks } from "../../coding/delivery/state";
import { searchExpression } from "../../planning/knowledge/page-operations";
import { requireDeliveredPrerequisites } from "../../planning/tickets/service";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { admitTokenUsageIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { type ActiveRun, activeRuns } from "../active-runs";
import { ensureConversationIn } from "../conversations/api";
import type { createModelsController } from "../models/api";
import { createSkillController, nativeInputSkills, nativeSkillManifest } from "../skills/api";
import type { BuildIntent, Database, PreparedRun } from "./controller";
import { isReviewSessionId, openCodePromptId, openCodeReviewSessionId } from "./view";

export type BuildRunInput =
  | { kind: "change-start"; codingReasoning?: CodingReasoning; text?: string; personal?: boolean }
  | {
      kind: "change-prompt";
      commandId: string;
      text: string;
      personal?: boolean;
      humanContext?: string;
    }
  | { kind: "change-repair"; commandId?: string; text: string; personal?: boolean };

export type BuildRunOptions = {
  model: (
    tx: DbExecutor,
    ctx: { projectID: string; userID: string; personal?: boolean },
  ) => ReturnType<ReturnType<typeof createModelsController>["resolveRole"]>;
};

const specSchema = z.object({
  summary: z.string(),
  acceptanceCriteria: z.array(z.string()).min(1),
});
const BUILD_REQUIRED = "Build requires an active Change and the latest approved Requirements";
const PRESERVE_NOTICE =
  "Preserve existing human edits in this checkout. Inspect the diff before editing; do not discard unrelated work.";

export function buildGoalInstructions(criteria: number) {
  if (!Number.isSafeInteger(criteria) || criteria < 1 || criteria > 100)
    throw new Error("Build goal requires between 1 and 100 approved criteria");
  return [
    `You are Kabiro, working in this project workspace to satisfy ${criteria} acceptance ${criteria === 1 ? "criterion" : "criteria"}.`,
    "Implement the requested change cleanly without unrelated edits. Read root and nested AGENTS.md files before editing, and preserve existing uncommitted human work.",
    "Keep working until the implementation and repository checks pass (or a genuine blocker stops you). For UI changes, exercise the running app in Kabiro's browser (happy path, edge states, console, screenshot). Preserve MERGE_HEAD when resolving merge conflicts.",
    "Do not commit, push, approve, or merge—Kabiro creates the commit and runs CI and QA review automatically after your reply. Finish with a concise, natural summary for a teammate without internal IDs or status diaries.",
  ].join("\n");
}

async function makePreparedRun(
  tx: DbExecutor,
  run: Omit<ActiveRun, "promptId" | "abort" | "startedAt" | "changeId"> & {
    ticketId: string;
    sessionId: string;
  },
  intent: Omit<BuildIntent, "sessionID" | "promptID">,
): Promise<PreparedRun> {
  const promptId = openCodePromptId(run.id);
  const admitted = await tx
    .update(ticket)
    .set({
      codingAdmission: codingAdmissionInput.parse(run),
      opencodeSessionId: run.sessionId,
      codingStoppedAt: null,
      humanControl: null,
      deliveryError: null,
    })
    .where(
      and(
        eq(ticket.id, run.ticketId),
        isNull(ticket.codingAdmission),
        isNull(ticket.trashedAt),
        isNull(ticket.mergeSha),
        isNull(ticket.deliveryApproval),
        ne(ticket.state, "cancelled"),
        ...(run.kind === "review" ? [eq(ticket.headSha, run.commitSha ?? "")] : []),
        or(
          isNull(ticket.humanControl),
          eq(query<string>`${ticket.humanControl}->>'userId'`, run.userId),
        ),
      ),
    )
    .returning({ id: ticket.id });
  if (!admitted.length)
    throw new CommandError("conflict", "A Coding request or another developer owns this Ticket.");
  return {
    run: {
      ...run,
      changeId: run.ticketId,
      promptId,
      abort: new AbortController(),
      startedAt: Date.now(),
    },
    intent: { sessionID: run.sessionId, promptID: promptId, ...intent },
  };
}

export async function buildKnowledgeContext(db: DbExecutor, projectID: string, queryText: string) {
  const text = searchExpression(queryText);
  const title = query<string>`left(${knowledgePage.title},200)`;
  const vector = query`kabiro.research_vector(${knowledgePage.title}, ${knowledgePage.currentBody})`;
  const terms = query`to_tsquery('simple',${text})`;
  const pages = text
    ? await db
        .select({
          id: knowledgePage.id,
          title,
          excerpt: query<string>`CASE WHEN length(${knowledgePage.currentBody})<=1800 THEN ${knowledgePage.currentBody} ELSE left(ts_headline('simple',${knowledgePage.currentBody},${terms},'MaxWords=90, MinWords=20, MaxFragments=2, StartSel="", StopSel=""'),1800) END`,
        })
        .from(knowledgePage)
        .where(and(eq(knowledgePage.projectId, projectID), query`${vector} @@ ${terms}`))
        .orderBy(desc(query`ts_rank(${vector},${terms})`), title, knowledgePage.id)
        .limit(8)
    : [];
  return `Project Wiki snapshot for reference (cite page and revision IDs when used):\n${pages.length ? JSON.stringify(pages) : "No matching Knowledge excerpts."}`;
}

async function resolveBuildModel(
  tx: DbExecutor,
  projectID: string,
  userID: string,
  requested: CodingReasoning | undefined,
  options: BuildRunOptions,
  personal: boolean,
) {
  const {
    modelId,
    modelConnection,
    provider,
    reasoning,
    subagentModelId,
    subagentModelConnection,
    subagentReasoning,
  } = await options.model(tx, {
    projectID,
    userID,
    personal,
  });
  if (requested && provider !== "openai")
    throw new CommandError(
      "conflict",
      "Reasoning selection is available for OpenAI Coding models only.",
    );
  return {
    modelID: modelId,
    modelConnection,
    subagentModelId,
    subagentModelConnection,
    subagentReasoning,
    codingReasoning: provider === "openai" ? (requested ?? reasoning.build) : undefined,
  };
}

async function loadAuthorizedBuildTicket(
  tx: DbExecutor,
  ticketID: string,
  userID: string,
  requireDev: boolean,
) {
  const [row] = await tx
    .select({
      projectID: ticket.projectId,
      title: ticket.title,
      description: ticket.description,
      trashedAt: ticket.trashedAt,
      currentContent: ticket.currentContent,
      requirementApprovedAt: ticket.requirementApprovedAt,
      mergeSha: ticket.mergeSha,
      deliveryApproval: ticket.deliveryApproval,
      opencodeSessionId: ticket.opencodeSessionId,
    })
    .from(ticket)
    .where(eq(ticket.id, ticketID))
    .limit(1);
  if (
    !row ||
    row.trashedAt ||
    !row.requirementApprovedAt ||
    !row.currentContent ||
    row.mergeSha ||
    row.deliveryApproval
  )
    throw new CommandError("conflict", BUILD_REQUIRED);
  await (requireDev ? projectDevelopmentAuthorityIn : projectAuthorityIn)(
    tx,
    userID,
    row.projectID,
  );
  const conversation = await ensureConversationIn(tx, row.projectID, ticketID, userID);
  if (conversation.mode !== "build") throw new CommandError("conflict", "Build mode is required");
  await requireDeliveredPrerequisites(tx, row.projectID, ticketID);
  return { row, specification: row.currentContent, conversation };
}

function composeBuildUserPrompt(
  input: BuildRunInput,
  row: { title: string; description: string },
  canonicalContent: string,
): { userText: string | null; userPrompt: string } {
  if (input.kind !== "change-start") return { userText: input.text, userPrompt: input.text };
  const startGuidance = input.text?.trim() || null;
  const base = `Implement the approved ticket: ${row.title}\n\n${row.description}\n\nApproved specification:\n${canonicalContent}\n\nWork only in the current checkout. Run local checks. Do not commit or push.`;
  return {
    userText: startGuidance,
    userPrompt: startGuidance ? `${base}\n\nAdditional user guidance:\n${startGuidance}` : base,
  };
}

export async function prepareBuildRunIn(
  database: Database,
  tx: DbExecutor,
  ticketID: string,
  userID: string,
  input: BuildRunInput,
  options: BuildRunOptions,
): Promise<PreparedRun> {
  if (input.kind === "change-start")
    changeAgentStartInput.parse({
      codingReasoning: input.codingReasoning,
      ...(input.text ? { text: input.text } : {}),
    });
  else if (input.kind === "change-repair") changeAgentRepairInput.parse({ text: input.text });
  else changeAgentPromptInput.parse({ commandId: input.commandId, text: input.text });
  if (activeRuns.hasActiveChange(ticketID))
    throw new CommandError("conflict", "The Change Agent already owns active Build work");

  const requestedReasoning = input.kind === "change-start" ? input.codingReasoning : undefined;
  const { row, specification, conversation } = await loadAuthorizedBuildTicket(
    tx,
    ticketID,
    userID,
    Boolean(requestedReasoning),
  );
  const existingSession =
    row.opencodeSessionId && !isReviewSessionId(row.opencodeSessionId)
      ? row.opencodeSessionId
      : null;
  const skills = createSkillController(database);
  const personal = input.personal ?? true;
  const [
    {
      modelID,
      modelConnection,
      codingReasoning,
      subagentModelId,
      subagentModelConnection,
      subagentReasoning,
    },
    assigned,
  ] = await Promise.all([
    resolveBuildModel(tx, row.projectID, userID, requestedReasoning, options, personal),
    skills.resolveAssignment("build", tx, { projectID: row.projectID, userID, personal }),
  ]);
  const runID = crypto.randomUUID();
  const isStart = input.kind === "change-start";
  const { userText, userPrompt } = composeBuildUserPrompt(input, row, specification);
  const spec = specSchema.parse(JSON.parse(specification));
  const [admittedSkills, knowledge] = [
    assigned.revisions,
    await buildKnowledgeContext(
      tx,
      row.projectID,
      isStart
        ? [row.title, row.description, spec.summary, ...spec.acceptanceCriteria].join("\n")
        : userPrompt,
    ),
  ];
  const isBootstrap = isStart || !existingSession;
  const humanContext = input.kind === "change-prompt" ? input.humanContext : undefined;
  const text = (
    isBootstrap || input.kind === "change-repair"
      ? [
          humanContext,
          userPrompt,
          PRESERVE_NOTICE,
          ...(isStart ? [] : ["Approved specification:", specification]),
          knowledge,
          buildBrowserInstructions(runID),
          buildGoalInstructions(spec.acceptanceCriteria.length),
        ]
      : [humanContext, userPrompt, PRESERVE_NOTICE, knowledge, buildBrowserInstructions(runID)]
  )
    .filter(Boolean)
    .join("\n\n");

  return makePreparedRun(
    tx,
    {
      id: runID,
      commandId: isStart ? runID : (input.commandId ?? runID),
      kind: input.kind === "change-repair" ? "repair" : "build",
      projectId: row.projectID,
      ticketId: ticketID,
      conversationId: conversation.id,
      userId: userID,
      modelId: modelID,
      subagentModelId,
      subagentModelConnection,
      subagentReasoning,
      ...(modelConnection && { modelConnection }),
      ...(codingReasoning && { codingReasoning }),
      skillRevisionIds: assigned.revisionIds,
      sessionId: existingSession ?? `ses_kabiro_${ticketID.replaceAll("-", "")}`,
      ...(userText !== null && { promptText: userText }),
    },
    {
      bootstrap: isBootstrap,
      title: row.title,
      text,
      userText,
      skillManifest: nativeSkillManifest(admittedSkills),
      skills: nativeInputSkills(userPrompt, admittedSkills),
      isReview: false,
    },
  );
}

export async function prepareBuildRun(
  database: Database,
  ticketID: string,
  userID: string,
  input: BuildRunInput,
  options: BuildRunOptions,
) {
  const [target] = await database.db
    .select({ projectId: ticket.projectId })
    .from(ticket)
    .where(eq(ticket.id, ticketID))
    .limit(1);
  if (target) {
    await projectAuthorityIn(database.db, userID, target.projectId);
    await admitTokenUsageIn(database.db, target.projectId);
  }
  return database.db.transaction((tx) =>
    prepareBuildRunIn(database, tx, ticketID, userID, input, options),
  );
}

function formatVerificationJobs(
  jobs:
    | readonly { name: string; status: string; steps?: readonly { name: string }[] }[]
    | undefined,
): string | undefined {
  if (!jobs?.length) return undefined;
  return jobs
    .map(
      (j) =>
        `- ${j.name} (${j.status})${j.steps?.length ? `: ${j.steps.map((s) => s.name).join(", ")}` : ""}`,
    )
    .join("\n");
}

function extractFailedScenarios(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (s) => s && typeof s === "object" && (s as Record<string, unknown>)["status"] === "failed",
    )
    .map((s) => {
      const r = s as Record<string, unknown>;
      return {
        title: String(r["title"] ?? ""),
        expected: String(r["expected"] ?? ""),
        observed: typeof r["observed"] === "string" ? r["observed"] : null,
      };
    });
}

function buildReviewPromptText(input: {
  commitSHA: string;
  baseSHA: string;
  verificationID: string;
  specification: string;
  verificationJobs?: string | undefined;
  changedFiles?: string | undefined;
  prev?:
    | {
        reviewId: string | null;
        commitSha: string;
        reviewResult: unknown;
        reviewScenarios: unknown;
      }
    | undefined;
  runID: string;
}): string {
  const parsedPrev = input.prev?.reviewResult
    ? candidateReviewResultInput.safeParse(input.prev.reviewResult)
    : null;
  const failedScenarios = extractFailedScenarios(input.prev?.reviewScenarios);
  return [
    candidateReviewInstructions({
      commitSHA: input.commitSHA,
      baseSHA: input.baseSHA,
      verificationID: input.verificationID,
      specification: input.specification,
      ...(input.verificationJobs ? { verificationJobs: input.verificationJobs } : {}),
    }),
    "Inspect the verified clean workspace checkout directly using OpenCode's native read-only file and search tools (read, glob, grep, list). Use review_scenario, review_scenario_result, and review_report for Evidence Deck cards, safetyProof, and your final verdict.",
    ...(input.changedFiles ? [input.changedFiles] : []),
    ...(input.prev?.reviewId && parsedPrev?.success
      ? [
          correctionReviewInstructions({
            reviewId: input.prev.reviewId,
            commit: input.prev.commitSha,
            report: parsedPrev.data,
            ...(failedScenarios.length ? { failedScenarios } : {}),
          }),
        ]
      : []),
    buildBrowserInstructions(input.runID),
  ].join("\n\n");
}

export async function prepareReviewRun(
  database: Database,
  ticketID: string,
  reviewID: string,
  userID: string,
  resolveModel: (
    tx: DbExecutor,
    ctx: { projectID: string; userID: string },
  ) => Promise<{
    modelId: string;
    modelConnection?: ModelConnectionReference | undefined;
    subagentModelId?: string | undefined;
    subagentModelConnection?: ModelConnectionReference | undefined;
    subagentReasoning?: PlanningReasoning | undefined;
  }>,
  forge: ForgeClient | undefined,
  changedFiles?: string,
): Promise<PreparedRun> {
  const tx = database.db;
  const busyMsg = "Wait for the implementation and Stop to settle before review";
  if (activeRuns.hasActiveChange(ticketID)) throw new CommandError("conflict", busyMsg);
  const [row] = await tx
    .select({
      projectID: ticket.projectId,
      title: ticket.title,
      baseSHA: ticket.baseSha,
      specification: ticket.currentContent,
      admission: ticket.codingAdmission,
      conversationID: ticketConversation.id,
      commitSHA: verification.commitSha,
      verificationID: verification.id,
      actionRunID: verification.actionRunId,
      repositoryURL: project.repositoryUrl,
    })
    .from(ticket)
    .innerJoin(project, eq(project.id, ticket.projectId))
    .innerJoin(
      verification,
      and(eq(verification.ticketId, ticket.id), eq(verification.reviewId, reviewID)),
    )
    .leftJoin(ticketConversation, eq(ticketConversation.ticketId, ticket.id))
    .where(
      and(
        eq(ticket.id, ticketID),
        isNull(ticket.trashedAt),
        isNotNull(ticket.requirementApprovedAt),
        isNotNull(ticket.currentContent),
        isNull(verification.cancelledAt),
        isNull(verification.executionError),
        isNull(ticket.mergeSha),
        isNull(ticket.deliveryApproval),
        eq(verification.commitSha, ticket.headSha),
        or(isNull(ticketConversation.id), eq(ticketConversation.mode, "build")),
      ),
    )
    .limit(1);
  if (!row?.baseSHA || !row.specification)
    throw new CommandError("conflict", "Review needs the current verified candidate");
  const baseSHA = row.baseSHA;
  const specification = row.specification;
  await projectAuthorityIn(tx, userID, row.projectID);
  if (row.admission) throw new CommandError("conflict", busyMsg);
  if (!forge) throw new CommandError("unavailable", "Review verification is not configured");
  const checks = await observeCandidateChecks(forge, row.repositoryURL, row);
  if (checks.state !== "succeeded")
    throw new CommandError(
      "conflict",
      "Review needs passed CI checks for the current verified candidate",
    );

  await admitTokenUsageIn(database.db, row.projectID);
  return database.db.transaction(async (tx) => {
    await projectAuthorityIn(tx, userID, row.projectID);
    const [current] = await tx
      .select({ id: verification.id })
      .from(verification)
      .innerJoin(ticket, eq(ticket.id, verification.ticketId))
      .where(
        and(
          eq(verification.id, row.verificationID),
          eq(ticket.headSha, row.commitSHA),
          isNull(verification.cancelledAt),
          isNull(verification.executionError),
        ),
      );
    if (!current)
      throw new CommandError("conflict", "Review candidate changed during CI observation");
    const [
      [prev],
      { modelId, modelConnection, subagentModelId, subagentModelConnection, subagentReasoning },
    ] = await Promise.all([
      tx
        .select({
          reviewId: verification.reviewId,
          commitSha: verification.commitSha,
          reviewResult: verification.reviewResult,
          reviewScenarios: verification.reviewScenarios,
        })
        .from(verification)
        .where(
          and(
            eq(verification.ticketId, ticketID),
            ne(verification.id, row.verificationID),
            inArray(verification.reviewState, ["passed", "changes-requested"]),
          ),
        )
        .orderBy(desc(verification.createdAt))
        .limit(1),
      resolveModel(tx, { projectID: row.projectID, userID }),
    ]);

    const runID = crypto.randomUUID();
    const text = buildReviewPromptText({
      commitSHA: row.commitSHA,
      baseSHA,
      verificationID: row.verificationID,
      specification,
      verificationJobs: formatVerificationJobs(checks.diagnosis?.receipt?.jobs),
      changedFiles,
      prev,
      runID,
    });

    return makePreparedRun(
      tx,
      {
        id: runID,
        commandId: reviewID,
        kind: "review",
        projectId: row.projectID,
        ticketId: ticketID,
        conversationId: row.conversationID ?? null,
        userId: userID,
        modelId,
        ...(subagentModelId && { subagentModelId }),
        ...(subagentModelConnection && { subagentModelConnection }),
        subagentReasoning,
        ...(modelConnection && { modelConnection }),
        skillRevisionIds: [],
        sessionId: openCodeReviewSessionId(reviewID),
        reviewId: reviewID,
        verificationId: row.verificationID,
        commitSha: row.commitSHA,
        baseSha: baseSHA,
      },
      {
        bootstrap: true,
        title: `Review: ${row.title}`.slice(0, 200),
        text,
        userText: null,
        skillManifest: { digest: "", files: [] },
        skills: [],
        isReview: true,
      },
    );
  });
}
