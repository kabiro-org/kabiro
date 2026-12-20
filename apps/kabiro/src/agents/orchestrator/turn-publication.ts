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
  output: Extract<ProjectAgentOutput, { kind: "requirement" }>,
  ticketId: string | null,
  projectId: string,
  inputPayload: JsonObject | undefined,
) {
  if (!ticketId) return output.ticket;
  const base = z
    .object({ id: z.uuid(), version: z.number().int().positive() })
    .safeParse(inputPayload?.["ticketContext"]);
  if (!base.success || base.data.id !== ticketId) return output.ticket;
  const [req] = await db
    .select({ description: ticket.description })
    .from(ticket)
    .where(
      and(
        eq(ticket.id, ticketId),
        eq(ticket.projectId, projectId),
        eq(ticket.version, base.data.version),
      ),
    );
  return req?.description.trim()
    ? { ...output.ticket, description: req.description }
    : output.ticket;
}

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
  const current = await lockConversation(db, command.conversationId);
  if (
    !current ||
    current.mode !== authority.mode ||
    current.version !== authority.conversationVersion
  )
    throw new CommandError(
      "conflict",
      "The conversation authority changed before the Agent response",
    );

  const append = (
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
    await append(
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
  const vis = developerOnly ? { visibility: "developer" } : {};
  if (output.kind === "epic") {
    await append("requirement", output.message, {
      epicProposal: output.proposal,
      base: input?.payload["ticketContext"] ?? null,
      ...vis,
    });
    return;
  }

  const notifyReply = (entryId: string, prompt: string) =>
    current.ticketId
      ? broadcastWorkerGateIn(db, {
          projectId: command.projectId,
          ticketId: current.ticketId,
          gate: "needs-reply",
          gateKey: `needs-reply:${current.ticketId}:${entryId}`,
          summary: prompt,
        })
      : undefined;
  const qMeta: JsonObject = {
    planningKind,
    ...(technical ? { technicalBase: technical.base } : {}),
    ...(fullPlanningSource ? { fullPlanningSource } : {}),
  };

  if (output.kind === "round") {
    const q = output.questions[0];
    if (!q) throw new Error("An Interview Round needs a question");
    const created = await append("question", q.prompt, {
      ...vis,
      ...qMeta,
      message: output.message,
      question: q,
      roundId: command.commandId,
      roundQuestions: output.questions,
      roundIndex: 0,
    });
    await notifyReply(created.id, q.prompt);
    return;
  }
  if (output.kind === "question") {
    const created = await append("question", output.question.prompt, {
      message: output.message,
      question: output.question,
      ...qMeta,
      ...vis,
    });
    await notifyReply(created.id, output.question.prompt);
    return;
  }
  if (output.kind === "requirement") {
    const proposed = await resolveProposedTicket(
      db,
      output,
      current.ticketId,
      command.projectId,
      input?.payload,
    );
    await append("requirement", output.message, {
      ticketId: current.ticketId,
      ticket: proposed,
      requirement: output.requirement,
      base: input?.payload["ticketContext"] ?? null,
      ...(fullPlanningSource ? { fullPlanning: true, sourceCommit: fullPlanningSource } : {}),
      ...vis,
    });
    return;
  }
  await append("agent-message", output.message, vis);
}

const codeOrCitation =
  /(?:^|\n)[ \t]*(?<fence>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\k<fence>[ \t]*(?=\n|$)|$)|(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|([ \t]*)\[\^(\d+)\]([ \t]*)/g;

export function stripUnsupportedCitationReferences(
  message: string,
  citations: readonly Pick<Citation, "reference">[],
): string {
  const supported = new Set(
    citations.map((c) => c.reference).filter((r): r is number => typeof r === "number"),
  );
  return message.replace(
    codeOrCitation,
    (
      match,
      fence: string | undefined,
      ticks: string | undefined,
      before: string | undefined,
      ref: string | undefined,
      after: string | undefined,
      offset: number,
      src: string,
    ) => {
      if (
        fence !== undefined ||
        ticks !== undefined ||
        ref === undefined ||
        supported.has(Number(ref))
      )
        return match;
      const [lead, trail] = [before ?? "", after ?? ""];
      if (lead && trail) return " ";
      if (lead) {
        let rest = src.slice(offset + match.length);
        for (
          let m = /^\[\^(\d+)\]/.exec(rest);
          m && !supported.has(Number(m[1]));
          m = /^\[\^(\d+)\]/.exec(rest)
        )
          rest = rest.slice(m[0].length);
        return rest[0] && !/[\n.,;:!?)\]}]/.test(rest[0]) ? lead : "";
      }
      return trail && (offset === 0 || src[offset - 1] === "\n") ? "" : trail;
    },
  );
}

export const citationSourceKey = (c: Citation) =>
  c.source === "code" ? `code:${c.commitSha}:${c.path}` : `${c.source}:${c.id}`;

export const filterObservedCitations = (
  citations: readonly Citation[],
  opts: { projectID: string; allowCode: boolean; observedSources: ReadonlySet<string> },
): Citation[] =>
  citations
    .flatMap((v, idx) => {
      const r = sourceCitationInput.safeParse(v);
      return r.success ? [{ ...r.data, reference: r.data.reference ?? idx + 1 }] : [];
    })
    .filter(
      (c) =>
        opts.observedSources.has(citationSourceKey(c)) &&
        (c.source !== "code" || (c.id === opts.projectID && opts.allowCode)),
    );

function authorityFailure(cause: unknown) {
  for (let cur = cause, i = 0; i < 8 && cur && typeof cur === "object"; i++) {
    const e = cur as Record<string, unknown>;
    const code = e["code"];
    if (
      e["name"] === "CommandError" &&
      (code === "forbidden" || code === "not-found" || code === "conflict")
    )
      return new CommandError(
        code,
        typeof e["message"] === "string" ? e["message"] : "Project authority changed",
      );
    cur = e["cause"];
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
    const err = new ProjectTurnStoppedError();
    return { status: "stopped" as const, summary: err.message, errorToThrow: err };
  }
  const lost = authorityFailure(cause) ?? authorityFailure(abortReason);
  if (lost)
    return {
      status: "failed" as const,
      summary:
        "The Project Agent execution authority changed. Your input is saved; no response was published.",
      errorToThrow: lost,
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
  const rejected = cause instanceof ModelExecutionBoundError || knownModelRejection(cause);
  return {
    status: "failed" as const,
    summary: rejected
      ? "The provider rejected this request or a configured bound was reached. Your input is saved."
      : "The provider request did not complete. Your input is saved; send a new message to try again.",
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
  let step = "source validation";
  try {
    output.citations = filterObservedCitations(output.citations, {
      projectID: owner.command.projectId,
      allowCode: Boolean(deps.knowledge),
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
    const settled = await deps.turns.settle(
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
    await deps.turns.settle(owner.id, "failed", summary);
    console.error("Project response publication failed", { turnID: owner.id, step });
    throw cause;
  }
}
