import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "#db/client";
import {
  knowledgePage,
  modelConnection as modelConnectionTable,
  ticket,
  ticketConversation,
  verification,
} from "#db/schema";
import {
  buildBrowserInstructions,
  changeAgentPromptInput,
  changeAgentRepairInput,
  changeAgentStartInput,
} from "#domain/agent-execution";
import type { CodingReasoning, ModelConnectionReference } from "#domain/models";
import {
  candidateReviewInstructions,
  candidateReviewResultInput,
  correctionReviewInstructions,
} from "#domain/review";
import { searchExpression } from "../../planning/knowledge/api";
import { requireDeliveredPrerequisites } from "../../planning/tickets/service";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { type ActiveRun, activeRuns } from "../active-runs";
import { ensureConversationIn } from "../conversations/api";
import { codingReasoningIn } from "../models/api";
import { createSkillController, nativeInputSkills, nativeSkillManifest } from "../skills/api";
import type { BuildIntent, Database, PreparedRun } from "./controller";

export type BuildRunInput =
  | { kind: "change-start"; codingReasoning?: CodingReasoning; text?: string }
  | { kind: "change-prompt"; commandId: string; text: string }
  | { kind: "change-repair"; commandId?: string; text: string };

export type BuildRunOptions = {
  model:
    | string
    | ((
        tx: DbExecutor,
        ctx: { projectID: string; userID: string; personal?: boolean },
      ) => Promise<string>);
  resolveConnection?: (tx: DbExecutor) => Promise<ModelConnectionReference | undefined>;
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

const formatTechnicalDesign = (content: string | null, sourceCommit: string | null) =>
  content
    ? JSON.stringify({ sourceCommit: sourceCommit ?? null, content: JSON.parse(content) })
    : null;

function makePreparedRun(
  run: Omit<ActiveRun, "promptId" | "abort" | "startedAt" | "changeId"> & {
    ticketId: string;
    sessionId: string;
  },
  intent: Omit<BuildIntent, "sessionID" | "promptID">,
): PreparedRun {
  const promptId = `msg_kabiro_${run.id.replaceAll("-", "")}`;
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
  const vector = query`to_tsvector('simple',${knowledgePage.title}||' '||${knowledgePage.currentBody})`;
  const terms = query`to_tsquery('simple',${text})`;
  const pages = text
    ? await db
        .select({
          id: knowledgePage.id,
          title,
          excerpt: query<string>`CASE WHEN length(${knowledgePage.currentBody})<=1800 THEN ${knowledgePage.currentBody} ELSE left(ts_headline('simple',${knowledgePage.currentBody},${terms},'MaxWords=90, MinWords=20, MaxFragments=2, StartSel="", StopSel=""'),1800) END`,
        })
        .from(knowledgePage)
        .where(
          and(
            eq(knowledgePage.projectId, projectID),
            eq(knowledgePage.state, "active"),
            query`${vector} @@ ${terms}`,
          ),
        )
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
) {
  const [modelID, modelConnection, fallbackReasoning] = await Promise.all([
    typeof options.model === "string"
      ? options.model
      : options.model(tx, { projectID, userID, personal: true }),
    options.resolveConnection?.(tx),
    requested ?? codingReasoningIn(tx),
  ]);
  const [conn] = modelConnection
    ? await tx
        .select({ provider: modelConnectionTable.provider })
        .from(modelConnectionTable)
        .where(eq(modelConnectionTable.id, modelConnection.connectionID))
    : [];
  const provider = conn?.provider ?? process.env["KABIRO_MODEL_PROVIDER"] ?? "openai";
  if (requested && provider !== "openai")
    throw new CommandError(
      "conflict",
      "Reasoning selection is available for OpenAI Coding models only.",
    );
  return {
    modelID,
    modelConnection,
    codingReasoning: provider === "openai" ? fallbackReasoning : undefined,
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
      technicalDesign: ticket.technicalDesign,
      technicalDesignCommit: ticket.technicalDesignCommit,
      deliveryState: ticket.deliveryState,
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
    row.deliveryState === "delivered" ||
    row.deliveryState === "delivering"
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
    row.opencodeSessionId && !row.opencodeSessionId.startsWith("ses_kabiro_review_")
      ? row.opencodeSessionId
      : null;
  const skills = createSkillController(database);
  const [{ modelID, modelConnection, codingReasoning }, assigned] = await Promise.all([
    resolveBuildModel(tx, row.projectID, userID, requestedReasoning, options),
    skills.resolveAssignment("build", tx, { projectID: row.projectID, userID, personal: true }),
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
  const td = formatTechnicalDesign(row.technicalDesign, row.technicalDesignCommit);
  const text = (
    isBootstrap || input.kind === "change-repair"
      ? [
          userPrompt,
          ...(td ? ["Approved technical design:", td] : []),
          PRESERVE_NOTICE,
          ...(isStart ? [] : ["Approved specification:", specification]),
          knowledge,
          buildBrowserInstructions(runID),
          buildGoalInstructions(spec.acceptanceCriteria.length),
        ]
      : [userPrompt, PRESERVE_NOTICE, knowledge, buildBrowserInstructions(runID)]
  )
    .filter(Boolean)
    .join("\n\n");

  return makePreparedRun(
    {
      id: runID,
      commandId: isStart ? runID : (input.commandId ?? runID),
      kind: input.kind === "change-repair" ? "repair" : "build",
      projectId: row.projectID,
      ticketId: ticketID,
      conversationId: conversation.id,
      userId: userID,
      modelId: modelID,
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

export const prepareBuildRun = (
  database: Database,
  ticketID: string,
  userID: string,
  input: BuildRunInput,
  options: BuildRunOptions,
) =>
  database.db.transaction((tx) =>
    prepareBuildRunIn(database, tx, ticketID, userID, input, options),
  );

export function prepareReviewRun(
  database: Database,
  ticketID: string,
  reviewID: string,
  userID: string,
  resolveModel: (
    tx: DbExecutor,
    ctx: { projectID: string; userID: string },
  ) => Promise<{ modelId: string; modelConnection?: ModelConnectionReference }>,
): Promise<PreparedRun> {
  return database.db.transaction(async (tx) => {
    const busyMsg = "Wait for the implementation and Stop to settle before review";
    if (activeRuns.hasActiveChange(ticketID)) throw new CommandError("conflict", busyMsg);
    const [row] = await tx
      .select({
        projectID: ticket.projectId,
        title: ticket.title,
        baseSHA: ticket.baseSha,
        deliveryState: ticket.deliveryState,
        specification: ticket.currentContent,
        technicalDesign: ticket.technicalDesign,
        technicalDesignCommit: ticket.technicalDesignCommit,
        conversationID: ticketConversation.id,
        commitSHA: verification.commitSha,
        verificationID: verification.id,
      })
      .from(ticket)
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
          eq(verification.state, "succeeded"),
          isNull(verification.runnerId),
          eq(verification.commitSha, ticket.headSha),
          or(isNull(ticketConversation.id), eq(ticketConversation.mode, "build")),
        ),
      )
      .limit(1);
    if (!row?.baseSHA || !row.specification)
      throw new CommandError(
        "conflict",
        "Review needs the current verified candidate and confirmed Verification cleanup",
      );
    await projectAuthorityIn(tx, userID, row.projectID);
    if (row.deliveryState === "building") throw new CommandError("conflict", busyMsg);

    const [[prev], { modelId, modelConnection }] = await Promise.all([
      tx
        .select({
          reviewId: verification.reviewId,
          commitSha: verification.commitSha,
          reviewResult: verification.reviewResult,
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
    const parsedPrev = prev?.reviewResult
      ? candidateReviewResultInput.safeParse(prev.reviewResult)
      : null;
    const td = formatTechnicalDesign(row.technicalDesign, row.technicalDesignCommit);
    const text = [
      candidateReviewInstructions({
        commitSHA: row.commitSHA,
        baseSHA: row.baseSHA,
        verificationID: row.verificationID,
        specification: row.specification,
      }),
      "Inspect the verified clean workspace checkout directly using OpenCode's native read-only file and search tools (read, glob, grep, list). Use review_scenario, review_scenario_result, and review_report for QA chapters and your final verdict.",
      ...(prev?.reviewId && parsedPrev?.success
        ? [
            correctionReviewInstructions({
              reviewId: prev.reviewId,
              commit: prev.commitSha,
              report: parsedPrev.data,
            }),
          ]
        : []),
      ...(td
        ? [
            `Approved technical design. Check the implementation and evidence against these commitments as well:\n${td}`,
          ]
        : []),
      buildBrowserInstructions(runID),
    ].join("\n\n");

    return makePreparedRun(
      {
        id: runID,
        commandId: reviewID,
        kind: "review",
        projectId: row.projectID,
        ticketId: ticketID,
        conversationId: row.conversationID ?? null,
        userId: userID,
        modelId,
        ...(modelConnection && { modelConnection }),
        skillRevisionIds: [],
        sessionId: `ses_kabiro_review_${reviewID.replaceAll("-", "")}`,
        reviewId: reviewID,
        verificationId: row.verificationID,
        commitSha: row.commitSHA,
        baseSha: row.baseSHA,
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
