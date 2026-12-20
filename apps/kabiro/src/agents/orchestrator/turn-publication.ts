import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "#db/client";
import { conversationEntry, ticket } from "#db/schema";
import type { AgentTurnRecord } from "#domain/agent-execution";
import { type ProjectAgentOutput, sourceCitationInput } from "#domain/conversation";
import type { TechnicalPlanningBase, technicalPlanningBaseInput } from "#domain/requirement";
import type { JsonObject } from "#domain/schema-primitives";
import { saveTechnicalDesignIn } from "../../planning/technical-design/api";
import { CommandError } from "../../shared/command-error";
import {
  appendConversationEntry,
  broadcastWorkerGateIn,
  type Citation,
  lockConversation,
} from "../conversations/api";
import {
  knownModelRejection,
  ModelExecutionBoundError,
  modelExecutionBound,
} from "../models/execution-policy";
import { ProjectAgentOutputError } from "./adapter";
import { ProjectContextLimitError } from "./context";
import type { ProjectTurnExecutionDeps } from "./turn-admission";

export type PlanningKind = "interview" | "technical" | "general";
export type TurnObservationState = { codeRead: boolean; observedSources: Set<string> };

async function resolveProposedTicket(
  db: DbExecutor,
  output: ProjectAgentOutput,
  ticketId: string | null,
  projectId: string,
  inputPayload: JsonObject | undefined,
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

const buildStandardEntry = (
  output: Exclude<ProjectAgentOutput, { kind: "technical-design" | "epic" | "round" }>,
  ticketId: string | null,
  proposedTicket: Extract<ProjectAgentOutput, { kind: "requirement" }>["ticket"] | null,
  inputPayload: JsonObject | undefined,
  visibility: Record<string, string>,
  questionMeta: JsonObject,
  fullPlanningSource?: string,
) =>
  output.kind === "question"
    ? {
        kind: "question" as const,
        body: output.question.prompt,
        payload: {
          message: output.message,
          question: output.question,
          ...questionMeta,
          ...visibility,
        },
      }
    : output.kind === "requirement"
      ? {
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
        }
      : { kind: "agent-message" as const, body: output.message, payload: visibility };

export async function persistProjectOutput(
  db: DbExecutor,
  turn: AgentTurnRecord,
  output: ProjectAgentOutput,
  developerOnly = false,
  technical?: { base: TechnicalPlanningBase },
  fullPlanningSource?: string,
  planningKind: PlanningKind = technical ? "technical" : "general",
) {
  const { command, authority } = turn;
  if (authority.mode === "build" || !command.conversationId)
    throw new Error("Project turn required");
  const current = await lockConversation(db, command.conversationId, command.contextId);
  if (
    !current ||
    current.mode !== authority.mode ||
    current.version !== authority.conversationVersion
  )
    throw new CommandError(
      "conflict",
      "The conversation authority changed before the Agent response",
    );

  const appendAgentEntry = (
    kind: "agent-message" | "question" | "requirement",
    body: string,
    payload: JsonObject,
    mode: "plan" | "build" = current.mode,
  ) =>
    appendConversationEntry(db, current.id, {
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
    if (!technical || !command.ticketId)
      throw new Error("Technical designs require an admitted Technical Planning task.");
    await saveTechnicalDesignIn(db, {
      id: turn.id,
      ticketID: command.ticketId,
      userID: command.createdBy,
      base: technical.base,
      content: output.design,
      citations: output.citations,
      turnID: turn.id,
    });
    await appendAgentEntry(
      "agent-message",
      output.message,
      { visibility: "developer", technicalDesignRevisionId: turn.id },
      "plan",
    );
    return;
  }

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
    await appendAgentEntry("requirement", output.message, {
      epicProposal: output.proposal,
      base: input?.payload["ticketContext"] ?? null,
      ...visibility,
    });
    return;
  }

  const broadcastNeedsReply = (entryId: string, prompt: string) =>
    current.ticketId
      ? broadcastWorkerGateIn(db, {
          projectId: command.projectId,
          ticketId: current.ticketId,
          gate: "needs-reply",
          gateKey: `needs-reply:${current.ticketId}:${entryId}`,
          summary: prompt,
        })
      : undefined;
  const questionMeta: JsonObject = {
    planningKind,
    ...(technical ? { technicalBase: technical.base } : {}),
    ...(fullPlanningSource ? { fullPlanningSource } : {}),
  };

  if (output.kind === "round") {
    const question = output.questions[0];
    if (!question) throw new Error("An Interview Round needs a question");
    const created = await appendAgentEntry("question", question.prompt, {
      ...visibility,
      ...questionMeta,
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
  const entry = buildStandardEntry(
    output,
    current.ticketId,
    proposedTicket,
    input?.payload,
    visibility,
    questionMeta,
    fullPlanningSource,
  );
  const created = await appendAgentEntry(entry.kind, entry.body, entry.payload);
  if (output.kind === "question") await broadcastNeedsReply(created.id, output.question.prompt);
}

const markdownCodeOrCitation =
  /(?:^|\n)[ \t]*(?<fence>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\k<fence>[ \t]*(?=\n|$)|$)|(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|([ \t]*)\[\^(\d+)\]([ \t]*)/g;

const nextCharAfter = (source: string, index: number, supported: ReadonlySet<number>) => {
  let rest = source.slice(index);
  for (;;) {
    const next = /^\[\^(\d+)\]/.exec(rest);
    if (!next || supported.has(Number(next[1]))) break;
    rest = rest.slice(next[0].length);
  }
  return rest[0] ?? "";
};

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
      const [lead, trail] = [before ?? "", after ?? ""];
      if (lead && trail) return " ";
      if (lead) {
        const ch = nextCharAfter(source, offset + match.length, supported);
        return ch && !/[\n.,;:!?)\]}]/.test(ch) ? lead : "";
      }
      return trail && (offset === 0 || source[offset - 1] === "\n") ? "" : trail;
    },
  );
}

export const citationSourceKey = (citation: Citation) =>
  citation.source === "code"
    ? `code:${citation.commitSha}:${citation.path}`
    : `${citation.source}:${citation.id}`;

export const filterObservedCitations = (
  citations: readonly Citation[],
  options: { projectID: string; allowCode: boolean; observedSources: ReadonlySet<string> },
): Citation[] =>
  citations
    .flatMap((v, idx) => {
      const res = sourceCitationInput.safeParse(v);
      return res.success ? [{ ...res.data, reference: res.data.reference ?? idx + 1 }] : [];
    })
    .filter((c) =>
      c.source === "code"
        ? c.id === options.projectID &&
          options.allowCode &&
          options.observedSources.has(citationSourceKey(c))
        : options.observedSources.has(citationSourceKey(c)),
    );

function authorityFailure(cause: unknown) {
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const err = current as Record<string, unknown>;
    const code = err["code"];
    if (
      err["name"] === "CommandError" &&
      (code === "forbidden" || code === "not-found" || code === "conflict")
    )
      return new CommandError(
        code,
        typeof err["message"] === "string" ? err["message"] : "Project authority changed",
      );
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
  if (lostAuthority)
    return {
      status: "failed" as const,
      summary:
        "The Project Agent execution authority changed. Your input is saved; no response was published.",
      errorToThrow: lostAuthority,
    };
  if (cause instanceof ProjectAgentOutputError)
    return { status: "failed" as const, summary: cause.retainedMessage, errorToThrow: cause };
  if (cause instanceof ProjectContextLimitError)
    return { status: "failed" as const, summary: cause.message, errorToThrow: cause };
  const bound = modelExecutionBound(cause);
  if (bound) {
    const summary = `The model ${bound === "input" ? "input limit" : "request allowance"} was reached before the next provider request. Your input is saved. No additional provider request was started.`;
    return {
      status: "failed" as const,
      summary,
      errorToThrow: new CommandError("unavailable", summary),
    };
  }
  if (cause instanceof ModelExecutionBoundError || knownModelRejection(cause))
    return {
      status: "failed" as const,
      summary:
        "The provider rejected this request or a configured bound was reached. Your input is saved.",
      errorToThrow: cause,
    };
  return {
    status: "failed" as const,
    summary:
      "The provider request did not complete. Your input is saved; send a new message to try again.",
    errorToThrow: cause,
  };
}

export async function publishProjectOutput(
  deps: Pick<ProjectTurnExecutionDeps, "database" | "turns" | "knowledge">,
  owner: AgentTurnRecord,
  output: ProjectAgentOutput,
  state: TurnObservationState,
  planningKind: PlanningKind,
  technicalPlanning?: z.infer<typeof technicalPlanningBaseInput>,
  fullPlanningSourceCommit?: string,
) {
  const { turns, knowledge } = deps;
  let step = "source validation";
  try {
    output.citations = filterObservedCitations(output.citations, {
      projectID: owner.command.projectId,
      allowCode: Boolean(knowledge),
      observedSources: state.observedSources,
    });
    step = "technical source validation";
    if (
      output.kind === "technical-design" &&
      (!technicalPlanning ||
        !output.citations.some((c) => c.source === "code") ||
        output.citations.some(
          (c) => c.source === "code" && c.commitSha !== technicalPlanning.sourceCommit,
        ))
    )
      throw new ProjectAgentOutputError();
    step = "citation reference validation";
    output.message = stripUnsupportedCitationReferences(output.message, output.citations);
    if (!output.message.trim()) throw new ProjectAgentOutputError();
    step = "saving the response";
    const settled = await turns.settle(
      owner.id,
      "completed",
      "Project Agent response saved.",
      (tx) =>
        persistProjectOutput(
          tx,
          owner,
          output,
          state.codeRead || Boolean(technicalPlanning),
          technicalPlanning ? { base: technicalPlanning } : undefined,
          fullPlanningSourceCommit,
          planningKind,
        ),
    );
    if (!settled) throw new CommandError("conflict", "The Agent turn no longer owns this response");
  } catch (cause) {
    const summary =
      cause instanceof ProjectAgentOutputError
        ? `${cause.retainedMessage} Step: ${step}.`
        : cause instanceof CommandError
          ? cause.message
          : `The Agent response could not be saved during ${step}. Your input is retained.`;
    await turns.settle(owner.id, "failed", summary);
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
