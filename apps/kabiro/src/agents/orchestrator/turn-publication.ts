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

function standardEntryFor(
  output: Exclude<ProjectAgentOutput, { kind: "technical-design" | "epic" | "round" }>,
  ticketId: string | null,
  proposedTicket: Extract<ProjectAgentOutput, { kind: "requirement" }>["ticket"] | null,
  inputPayload: Record<string, unknown> | undefined,
  visibility: Record<string, string>,
  fullPlanningSource?: string,
) {
  if (output.kind === "question") {
    return {
      kind: "question" as const,
      body: output.question.prompt,
      payload: { message: output.message, question: output.question, ...visibility },
    };
  }
  if (output.kind === "requirement") {
    return {
      kind: "requirement" as const,
      body: output.message,
      payload: {
        ticketId,
        ticket: proposedTicket ?? output.ticket,
        requirement: output.requirement,
        base: inputPayload?.["ticketContext"] ?? null,
        ...(fullPlanningSource ? { fullPlanning: true, sourceCommit: fullPlanningSource } : {}),
        ...visibility,
      },
    };
  }
  return { kind: "agent-message" as const, body: output.message, payload: visibility };
}

function nextCharAfterCitations(
  source: string,
  startIndex: number,
  supported: ReadonlySet<number>,
): string {
  let rest = source.slice(startIndex);
  for (;;) {
    const next = /^\[\^(\d+)\]/.exec(rest);
    if (!next || supported.has(Number(next[1]))) break;
    rest = rest.slice(next[0].length);
  }
  return rest[0] ?? "";
}

async function resolveProposedTicket(
  db: ReturnType<typeof drizzleTransaction>,
  output: ProjectAgentOutput,
  ticketId: string | null,
  projectId: string,
  inputPayload: Record<string, unknown> | undefined,
) {
  if (output.kind !== "requirement") return null;
  if (!ticketId) return output.ticket;
  const base = z
    .object({ id: z.uuid(), version: z.number().int().positive() })
    .safeParse(inputPayload?.["ticketContext"]);
  if (!base.success || base.data.id !== ticketId) return output.ticket;
  const [request] = await db
    .select({ description: ticket.description })
    .from(ticket)
    .where(
      and(
        eq(ticket.id, ticketId),
        eq(ticket.projectId, projectId),
        eq(ticket.version, base.data.version),
      ),
    );
  return request?.description.trim()
    ? { ...output.ticket, description: request.description }
    : output.ticket;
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
) {
  const { command, authority } = turn;
  if (authority.mode === "build" || !command.conversationId) {
    throw new Error("Project turn required");
  }
  const current = await lockConversation(transaction, command.conversationId, command.contextId);
  if (
    !current ||
    current.mode !== authority.mode ||
    current.version !== authority.conversationVersion
  ) {
    throw new CommandError(
      "conflict",
      "The conversation authority changed before the Agent response",
    );
  }
  if (output.kind === "requirement" && current.mode !== "plan") {
    throw new Error("Requirement proposals need Plan mode");
  }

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
    if (!technical || !command.ticketId || current.mode !== "plan") {
      throw new Error("Technical designs require an admitted Technical Planning task.");
    }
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
      technical.renders.some((r) => r === null)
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
      ? broadcastWorkerGateIn(transaction, {
          projectId: command.projectId,
          ticketId: current.ticketId,
          gate: "needs-reply",
          gateKey: `needs-reply:${current.ticketId}:${entryId}`,
          summary: prompt,
        })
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
    current.ticketId,
    command.projectId,
    input?.payload,
  );
  const entry = standardEntryFor(
    output,
    current.ticketId,
    proposedTicket,
    input?.payload,
    visibility,
    fullPlanningSource,
  );
  const created = await appendAgentEntry(entry.kind, entry.body, entry.payload);
  if (output.kind === "question") await broadcastNeedsReply(created.id, output.question.prompt);
}

const markdownCodeOrCitation =
  /(?:^|\n)[ \t]*(?<fence>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\k<fence>[ \t]*(?=\n|$)|$)|(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|([ \t]*)\[\^(\d+)\]([ \t]*)/g;

export function stripUnsupportedCitationReferences(
  message: string,
  citations: readonly Pick<Citation, "reference">[],
): string {
  const supported = new Set(
    citations.map((c) => c.reference).filter((ref): ref is number => typeof ref === "number"),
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
        const nextChar = nextCharAfterCitations(source, offset + match.length, supported);
        return nextChar && !/[\n.,;:!?)\]}]/.test(nextChar) ? lead : "";
      }
      return trail && (offset === 0 || source[offset - 1] === "\n") ? "" : trail;
    },
  );
}

const citationKey = (c: Citation) =>
  c.source === "code" ? `code:${c.id}:${c.commitSha}:${c.path}` : `${c.source}:${c.id}`;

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
  const parsed = citations.flatMap((v, idx) => {
    const res = sourceCitationInput.safeParse(v);
    return res.success ? [{ ...res.data, reference: res.data.reference ?? idx + 1 }] : [];
  });
  if (!parsed.length) return [];

  const idsFor = (src: "knowledge" | "ticket" | "epic") =>
    parsed.filter((v) => v.source === src).map((v) => v.id);
  const [knowledgeIDs, ticketIDs, epicIDs] = [
    idsFor("knowledge"),
    idsFor("ticket"),
    idsFor("epic"),
  ];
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
    rows.map((r) => `${r.source}:${r.id}`).filter((k) => projectSources.has(k)),
  );
  const attachmentIDs = [
    ...new Set(
      parsed
        .filter((c) => c.source === "attachment" && projectSources.has(`attachment:${c.id}`))
        .map((c) => c.id),
    ),
  ];
  if (attachmentIDs.length) {
    const ready = await database.client.begin(async (tx) => {
      await projectAuthorityIn(tx, userID, projectID);
      const db = drizzleTransaction(tx);
      return db
        .select({ id: attachment.id })
        .from(attachment)
        .where(
          and(
            eq(attachment.projectId, projectID),
            eq(attachment.state, "ready"),
            inArray(attachment.id, attachmentIDs),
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
    for (const asset of ready) allowed.add(`attachment:${asset.id}`);
  }
  for (const c of parsed) {
    if (
      c.source === "code" &&
      c.id === projectID &&
      knowledge &&
      readCodeSources.has(`${c.commitSha}:${c.path}`)
    ) {
      allowed.add(citationKey(c));
    }
  }
  return parsed.filter((v) => allowed.has(citationKey(v)));
}

function authorityFailure(cause: unknown) {
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const err = current as Record<string, unknown>;
    const code = err["code"];
    if (
      err["name"] === "CommandError" &&
      (code === "forbidden" || code === "not-found" || code === "conflict")
    ) {
      return new CommandError(
        code,
        typeof err["message"] === "string" ? err["message"] : "Project authority changed",
      );
    }
    current = err["cause"];
  }
  return undefined;
}

export class ProjectTurnStoppedError extends Error {
  constructor() {
    super("Stopped by user. Your input is saved.");
    this.name = "ProjectTurnStoppedError";
  }
}

export function classifyExecutionFailure(cause: unknown, abortReason: unknown) {
  if (cause instanceof ProjectTurnStoppedError || abortReason instanceof ProjectTurnStoppedError) {
    const error = new ProjectTurnStoppedError();
    return { status: "stopped" as const, summary: error.message, errorToThrow: error };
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

export async function publishProjectOutput(
  deps: Pick<ProjectTurnExecutionDeps, "database" | "turns" | "knowledge">,
  owner: AgentTurnRecord,
  token: string,
  output: ProjectAgentOutput,
  state: TurnObservationState,
  technicalPlanning?: z.infer<typeof technicalPlanningBaseInput>,
  fullPlanningSourceCommit?: string,
) {
  const { database, turns, knowledge } = deps;
  const { command } = owner;
  let step = "source validation";
  try {
    output.citations = await validateCitations(database, knowledge, {
      projectID: command.projectId,
      citations: output.citations,
      userID: command.createdBy,
      readCodeSources: state.readCodeSources,
      projectSources: state.projectSources,
    });
    step = "technical source validation";
    if (
      output.kind === "technical-design" &&
      (!technicalPlanning ||
        !output.citations.some((c) => c.source === "code") ||
        output.citations.some(
          (c) => c.source === "code" && c.commitSha !== technicalPlanning.sourceCommit,
        ))
    ) {
      throw new ProjectAgentOutputError();
    }
    step = "architecture diagram rendering";
    const technical =
      output.kind === "technical-design" && technicalPlanning
        ? await (async () => {
            const renders = await renderArchitectureDiagrams(output.design, {
              allowUnrendered: true,
            });
            return {
              base: technicalPlanning,
              renders,
              preparedRenders: await prepareTechnicalDesignRenders(renders),
            };
          })()
        : undefined;
    step = "citation reference validation";
    output.message = stripUnsupportedCitationReferences(output.message, output.citations);
    if (!output.message.trim()) throw new ProjectAgentOutputError();
    step = "saving the response";
    const settled = await turns.settle(
      owner.id,
      token,
      "completed",
      "Project Agent response saved.",
      async (tx) => {
        await persistProjectOutput(
          tx,
          owner,
          output,
          state.codeRead || Boolean(technicalPlanning),
          technical,
          fullPlanningSourceCommit,
        );
        await retainLearningArtifactsIn(tx, owner, state.learningArtifacts);
      },
    );
    if (!settled) throw new CommandError("conflict", "The Agent turn no longer owns this response");
  } catch (cause) {
    const summary =
      cause instanceof ProjectAgentOutputError
        ? `${cause.retainedMessage} Step: ${step}.`
        : cause instanceof CommandError
          ? cause.message
          : `The Agent response could not be saved during ${step}. Your input is retained.`;
    await turns.settle(owner.id, token, "failed", summary);
    console.error("Project response publication failed", {
      turnID: owner.id,
      step,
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
