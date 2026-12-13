import { and, desc, eq, exists, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  attachment,
  attachmentReference,
  conversationEntry,
  epic,
  knowledgePage,
  ticket,
} from "#db/schema";
import { type ProjectAgentOutput, sourceCitationInput } from "#domain/conversation";
import type { TechnicalPlanningBase, technicalPlanningBaseInput } from "#domain/requirement";
import {
  prepareTechnicalDesignRenders,
  saveTechnicalDesignIn,
} from "../../planning/technical-design/api";
import { renderArchitectureDiagrams } from "../../planning/technical-design/diagrams";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { AgentTurnRecord } from "../agent/turn-record";
import {
  appendConversationEntry,
  type BroadcastPhraser,
  broadcastWorkerGateIn,
  type Citation,
  lockConversation,
} from "../conversations/api";
import { retainLearningArtifactsIn } from "../learning/api";
import {
  knownModelRejection,
  ModelExecutionBoundError,
  modelExecutionBound,
} from "../models/execution-policy";
import { ProjectContextLimitError } from "./context";
import { ProjectAgentOutputError } from "./structured-output";
import type {
  ProjectAgentDatabase,
  ProjectKnowledgeTools,
  ProjectTurnExecutionDeps,
} from "./turn-admission";
import type { TurnObservationState } from "./turn-tools";

async function resolveProposedTicket(
  db: ReturnType<typeof drizzleTransaction>,
  output: ProjectAgentOutput,
  current: NonNullable<Awaited<ReturnType<typeof lockConversation>>>,
  projectId: string,
  inputPayload: Record<string, unknown> | undefined,
) {
  if (output.kind !== "requirement") return null;
  const proposedTicket = output.ticket;
  if (!current.ticketId) return proposedTicket;
  const base = z
    .object({ id: z.uuid(), version: z.number().int().positive() })
    .safeParse(inputPayload?.["ticketContext"]);
  if (!base.success || base.data.id !== current.ticketId) return proposedTicket;
  const [request] = await db
    .select({ description: ticket.description })
    .from(ticket)
    .where(
      and(
        eq(ticket.id, current.ticketId),
        eq(ticket.projectId, projectId),
        eq(ticket.version, base.data.version),
      ),
    );
  // The summary and criteria are advisory. Keep authored Request details,
  // including diagnostics/attachments the model may omit, for confirmation
  // and the technical continuation. Read the full exact base, not its
  // potentially truncated model snapshot. Human edits remain authoritative.
  return request?.description.trim()
    ? { ...proposedTicket, description: request.description }
    : proposedTicket;
}

function buildStandardPayload(
  output: Exclude<ProjectAgentOutput, { kind: "technical-design" | "epic" | "round" }>,
  ticketId: string | null,
  proposedTicket: Extract<ProjectAgentOutput, { kind: "requirement" }>["ticket"] | null,
  inputPayload: Record<string, unknown> | undefined,
  visibility: Record<string, string>,
  fullPlanningSource?: string,
): Record<string, unknown> {
  if (output.kind === "question")
    return { message: output.message, question: output.question, ...visibility };
  if (output.kind === "requirement")
    return {
      ticketId,
      ticket: proposedTicket ?? output.ticket,
      requirement: output.requirement,
      base: inputPayload?.["ticketContext"] ?? null,
      ...(fullPlanningSource ? { fullPlanning: true, sourceCommit: fullPlanningSource } : {}),
      ...visibility,
    };
  return visibility;
}

export async function persistProjectOutput(
  transaction: DatabaseTransaction,
  turn: AgentTurnRecord,
  output: ProjectAgentOutput,
  developerOnly = false,
  technical?: {
    base: TechnicalPlanningBase;
    renders: (string | null)[];
    preparedRenders?: (string | null)[];
  },
  fullPlanningSource?: string,
  broadcastPhraser?: BroadcastPhraser,
) {
  const { command, authority } = turn;
  if (authority.mode === "build" || !command.conversationId)
    throw new Error("Project turn required");
  const current = await lockConversation(transaction, command.conversationId, command.contextId);
  if (
    !current ||
    current.mode !== authority.mode ||
    current.version !== authority.conversationVersion
  )
    throw new CommandError(
      "conflict",
      "The conversation authority changed before the Agent response",
    );
  if (output.kind === "requirement" && current.mode !== "plan")
    throw new Error("Requirement proposals need Plan mode");

  const appendAgentEntry = (
    kind: "agent-message" | "question" | "requirement",
    body: string,
    payload: Record<string, unknown>,
    mode: "plan" | "build" = current.mode,
  ) =>
    appendConversationEntry(transaction, current.id, {
      kind,
      actor: "project-agent",
      mode: mode as "plan",
      body,
      payload,
      citations: output.citations,
      inReplyToEntryId: null,
      requirementRevisionId: null,
      ...(command.contextId ? { contextId: command.contextId } : {}),
    });

  if (output.kind === "technical-design") {
    if (!technical || !command.ticketId || current.mode !== "plan")
      throw new Error("Technical designs require an admitted Technical Planning task.");
    await saveTechnicalDesignIn(transaction, {
      id: turn.id,
      ticketID: command.ticketId,
      userID: command.createdBy,
      base: technical.base,
      content: output.design,
      citations: output.citations,
      renders: technical.renders,
      preparedRenders: technical.preparedRenders,
      turnID: turn.id,
    });
    await appendAgentEntry(
      "agent-message",
      technical.renders.some((render) => render === null)
        ? `${output.message}\n\nAn optional architecture diagram could not be rendered. Its source is retained in the Technical design.`
        : output.message,
      { visibility: "developer", technicalDesignRevisionId: turn.id },
      "plan",
    );
    return;
  }

  const db = drizzleTransaction(transaction);
  const [input] = await db
    .select({ payload: conversationEntry.payload })
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, current.id),
        eq(sql<string>`${conversationEntry.payload}->>'commandId'`, command.commandId),
      ),
    )
    .orderBy(desc(conversationEntry.ordinal))
    .limit(1);
  const visibility = developerOnly ? { visibility: "developer" } : {};

  if (output.kind === "epic") {
    if (current.mode !== "plan") throw new Error("Epic proposals require planning authority");
    await appendAgentEntry("requirement", output.message, {
      epicProposal: output.proposal,
      base: input?.payload["ticketContext"] ?? null,
      ...visibility,
    });
    return;
  }

  const broadcastNeedsReply = (entryId: string, prompt: string) =>
    current.ticketId
      ? broadcastWorkerGateIn(
          transaction,
          {
            projectId: command.projectId,
            ticketId: current.ticketId,
            gate: "needs-reply",
            gateKey: `needs-reply:${current.ticketId}:${entryId}`,
            summary: prompt,
          },
          broadcastPhraser,
        )
      : undefined;

  if (output.kind === "round") {
    const question = output.questions[0];
    if (!question) throw new Error("An Interview Round needs a question");
    const created = await appendAgentEntry("question", question.prompt, {
      ...visibility,
      message: output.message,
      question,
      roundId: command.commandId,
      roundQuestions: output.questions,
      roundIndex: 0,
    });
    await broadcastNeedsReply(created.id, question.prompt);
    return;
  }

  const proposedTicket = await resolveProposedTicket(
    db,
    output,
    current,
    command.projectId,
    input?.payload,
  );
  // A model response is a proposal, never authority to replace an authored document.
  const entryKind =
    output.kind === "question"
      ? "question"
      : output.kind === "requirement"
        ? "requirement"
        : "agent-message";
  const created = await appendAgentEntry(
    entryKind,
    output.kind === "question" ? output.question.prompt : output.message,
    buildStandardPayload(
      output,
      current.ticketId,
      proposedTicket,
      input?.payload,
      visibility,
      fullPlanningSource,
    ),
  );
  if (output.kind === "question") await broadcastNeedsReply(created.id, output.question.prompt);
}

const markdownCodeOrCitation =
  /(?:^|\n)[ \t]*(?<fence>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\k<fence>[ \t]*(?=\n|$)|$)|(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|([ \t]*)\[\^(\d+)\]([ \t]*)/g;

function nextCharAfterUnsupportedCitations(
  source: string,
  startIndex: number,
  supported: ReadonlySet<number>,
): string {
  let lookahead = source.slice(startIndex);
  for (;;) {
    const next = /^\[\^(\d+)\]/.exec(lookahead);
    if (!next || supported.has(Number(next[1]))) break;
    lookahead = lookahead.slice(next[0].length);
  }
  return lookahead[0] ?? "";
}

export function stripUnsupportedCitationReferences(
  message: string,
  citations: readonly Pick<Citation, "reference">[],
): string {
  const supported = new Set(
    citations
      .map((citation) => citation.reference)
      .filter((reference): reference is number => typeof reference === "number"),
  );
  return message.replace(
    markdownCodeOrCitation,
    (
      match,
      fence: string | undefined,
      ticks: string | undefined,
      before: string | undefined,
      ref: string | undefined,
      after: string | undefined,
      offset: number,
      source: string,
    ) => {
      if (fence !== undefined || ticks !== undefined || ref === undefined) return match;
      if (supported.has(Number(ref))) return match;
      const lead = before ?? "";
      const trail = after ?? "";
      if (lead && trail) return " ";
      if (lead) {
        const nextChar = nextCharAfterUnsupportedCitations(
          source,
          offset + match.length,
          supported,
        );
        return nextChar && !/[\n.,;:!?)\]}]/.test(nextChar) ? lead : "";
      }
      if (trail && (offset === 0 || source[offset - 1] === "\n")) return "";
      return trail;
    },
  );
}

function citationKey(citation: Citation) {
  return citation.source === "code"
    ? `code:${citation.id}:${citation.commitSha}:${citation.path}`
    : `${citation.source}:${citation.id}`;
}

async function validateCitations(
  database: ProjectAgentDatabase,
  knowledge: ProjectKnowledgeTools | undefined,
  input: {
    projectID: string;
    citations: Citation[];
    userID: string;
    readCodeSources: Set<string>;
    projectSources: Set<string>;
  },
) {
  const { projectID, citations, userID, readCodeSources, projectSources } = input;
  const parsed = citations.flatMap((value, index) => {
    const result = sourceCitationInput.safeParse(value);
    return result.success
      ? [{ ...result.data, reference: result.data.reference ?? index + 1 }]
      : [];
  });
  if (!parsed.length) return [];

  const idsFor = (source: "knowledge" | "ticket" | "epic") =>
    parsed.filter((value) => value.source === source).map((value) => value.id);

  const knowledgeIDs = idsFor("knowledge");
  const ticketIDs = idsFor("ticket");
  const epicIDs = idsFor("epic");
  const rows =
    knowledgeIDs.length || ticketIDs.length || epicIDs.length
      ? await database.db
          .select({ source: sql<string>`'knowledge'::text`, id: knowledgePage.id })
          .from(knowledgePage)
          .where(
            and(
              eq(knowledgePage.projectId, projectID),
              eq(knowledgePage.state, "active"),
              inArray(knowledgePage.id, knowledgeIDs),
            ),
          )
          .unionAll(
            database.db
              .select({ source: sql<string>`'ticket'::text`, id: ticket.id })
              .from(ticket)
              .where(
                and(
                  eq(ticket.projectId, projectID),
                  isNull(ticket.trashedAt),
                  ne(ticket.state, "cancelled"),
                  isNull(ticket.convertedToEpicId),
                  inArray(ticket.id, ticketIDs),
                ),
              ),
          )
          .unionAll(
            database.db
              .select({ source: sql<string>`'epic'::text`, id: epic.id })
              .from(epic)
              .where(and(eq(epic.projectId, projectID), inArray(epic.id, epicIDs))),
          )
      : [];

  const allowed = new Set(
    rows.map((row) => `${row.source}:${row.id}`).filter((key) => projectSources.has(key)),
  );

  const attachmentCitationIDs = [
    ...new Set(
      parsed
        .filter(
          (citation) =>
            citation.source === "attachment" && projectSources.has(`attachment:${citation.id}`),
        )
        .map((citation) => citation.id),
    ),
  ];
  if (attachmentCitationIDs.length) {
    const readyAttachments = await database.client.begin(async (tx) => {
      await projectAuthorityIn(tx, userID, projectID);
      const db = drizzleTransaction(tx);
      return db
        .select({ id: attachment.id })
        .from(attachment)
        .where(
          and(
            eq(attachment.projectId, projectID),
            eq(attachment.state, "ready"),
            inArray(attachment.id, attachmentCitationIDs),
            or(
              eq(attachment.ownerId, userID),
              exists(
                db
                  .select({ attachmentId: attachmentReference.attachmentId })
                  .from(attachmentReference)
                  .where(
                    and(
                      eq(attachmentReference.attachmentId, attachment.id),
                      eq(attachmentReference.shared, true),
                    ),
                  ),
              ),
            ),
          ),
        );
    });
    for (const asset of readyAttachments) allowed.add(`attachment:${asset.id}`);
  }

  for (const citation of parsed) {
    if (
      citation.source === "code" &&
      citation.id === projectID &&
      knowledge &&
      readCodeSources.has(`${citation.commitSha}:${citation.path}`)
    ) {
      allowed.add(citationKey(citation));
    }
  }

  return parsed.filter((value) => allowed.has(citationKey(value)));
}

function authorityFailure(cause: unknown) {
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const error = current as Record<string, unknown>;
    // Native steps can preserve the name/code without the CommandError prototype.
    const code = error["code"];
    if (
      error["name"] === "CommandError" &&
      (code === "forbidden" || code === "not-found" || code === "conflict")
    )
      return new CommandError(
        code,
        typeof error["message"] === "string" ? error["message"] : "Project authority changed",
      );
    current = error["cause"];
  }
  return undefined;
}

export class ProjectTurnStoppedError extends Error {
  constructor() {
    super("Stopped by user. Your input is saved.");
    this.name = "ProjectTurnStoppedError";
  }
}

function isProjectTurnStopped(cause: unknown, abortReason: unknown): boolean {
  return cause instanceof ProjectTurnStoppedError || abortReason instanceof ProjectTurnStoppedError;
}

export function classifyExecutionFailure(cause: unknown, abortReason: unknown) {
  if (isProjectTurnStopped(cause, abortReason)) {
    const error = new ProjectTurnStoppedError();
    return {
      status: "stopped" as const,
      summary: error.message,
      errorToThrow: error,
    };
  }
  const lostAuthority = authorityFailure(cause) ?? authorityFailure(abortReason);
  if (lostAuthority) {
    return {
      status: "failed" as const,
      summary:
        "The Project Agent execution authority changed. Your input is saved; no response was published.",
      errorToThrow: lostAuthority,
    };
  }
  if (cause instanceof ProjectAgentOutputError) {
    return { status: "failed" as const, summary: cause.retainedMessage, errorToThrow: cause };
  }
  if (cause instanceof ProjectContextLimitError) {
    return { status: "failed" as const, summary: cause.message, errorToThrow: cause };
  }
  const bound = modelExecutionBound(cause);
  if (bound) {
    const summary = `The model ${bound === "input" ? "input limit" : "request allowance"} was reached before the next provider request. Your input is saved. No additional provider request was started.`;
    return {
      status: "failed" as const,
      summary,
      errorToThrow: new CommandError("unavailable", summary),
    };
  }
  if (cause instanceof ModelExecutionBoundError || knownModelRejection(cause)) {
    return {
      status: "failed" as const,
      summary:
        "The provider rejected this request or a configured bound was reached. Your input is saved.",
      errorToThrow: cause,
    };
  }
  return {
    status: "uncertain" as const,
    summary:
      "The provider outcome could not be established. The same command will not be submitted again.",
    errorToThrow: cause,
  };
}

function publicationFailureSummary(cause: unknown, step: string) {
  if (cause instanceof ProjectAgentOutputError) return `${cause.retainedMessage} Step: ${step}.`;
  if (cause instanceof CommandError) return cause.message;
  return `The Agent response could not be saved during ${step}. Your input is retained.`;
}

export async function publishProjectOutput(
  deps: Pick<ProjectTurnExecutionDeps, "database" | "turns" | "knowledge" | "broadcastPhraser">,
  owner: AgentTurnRecord,
  token: string,
  output: ProjectAgentOutput,
  state: TurnObservationState,
  technicalPlanning?: z.infer<typeof technicalPlanningBaseInput>,
  fullPlanningSourceCommit?: string,
) {
  const { database, turns, knowledge } = deps;
  const { command } = owner;
  let publicationStep = "source validation";
  try {
    output.citations = await validateCitations(database, knowledge, {
      projectID: command.projectId,
      citations: output.citations,
      userID: command.createdBy,
      readCodeSources: state.readCodeSources,
      projectSources: state.projectSources,
    });

    publicationStep = "technical source validation";
    if (
      output.kind === "technical-design" &&
      (!technicalPlanning ||
        !output.citations.some((citation) => citation.source === "code") ||
        output.citations.some(
          (citation) =>
            citation.source === "code" && citation.commitSha !== technicalPlanning.sourceCommit,
        ))
    )
      throw new ProjectAgentOutputError();

    publicationStep = "architecture diagram rendering";
    const technical =
      output.kind === "technical-design" && technicalPlanning
        ? await (async () => {
            const renders = await renderArchitectureDiagrams(output.design, {
              allowUnrendered: true,
            });
            const preparedRenders = await prepareTechnicalDesignRenders(renders);
            return { base: technicalPlanning, renders, preparedRenders };
          })()
        : undefined;

    publicationStep = "citation reference validation";
    output.message = stripUnsupportedCitationReferences(output.message, output.citations);
    if (!output.message.trim()) throw new ProjectAgentOutputError();

    publicationStep = "saving the response";
    const settled = await turns.settle(
      owner.id,
      token,
      "completed",
      "Project Agent response saved.",
      async (transaction) => {
        await persistProjectOutput(
          transaction,
          owner,
          output,
          state.codeRead || Boolean(technicalPlanning),
          technical,
          fullPlanningSourceCommit,
          deps.broadcastPhraser,
        );
        await retainLearningArtifactsIn(transaction, owner, state.learningArtifacts);
      },
    );
    if (!settled) throw new CommandError("conflict", "The Agent turn no longer owns this response");
  } catch (cause) {
    await turns.settle(
      owner.id,
      token,
      "failed",
      publicationFailureSummary(cause, publicationStep),
    );
    // Keep diagnostics content-free. Provider/generated content and raw SDK
    // errors may contain private source or credentials.
    console.error("Project response publication failed", {
      turnID: owner.id,
      step: publicationStep,
      category:
        cause instanceof ProjectAgentOutputError
          ? "invalid-output"
          : cause instanceof CommandError
            ? cause.code
            : "persistence-or-renderer",
    });
    throw cause;
  }
}
