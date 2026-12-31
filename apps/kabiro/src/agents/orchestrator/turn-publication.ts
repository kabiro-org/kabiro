import { AIError } from "@opencode/ai";
import { and, eq } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { ticket } from "#db/schema";
import {
  type ContextItem,
  type InterviewAnswer,
  type PlanningIntent,
  type ProjectAgentOutput,
  type ProjectAgentProgress,
  type ResponseLocale,
  sourceCitationInput,
  type TurnObservation,
} from "#domain/conversation";
import type { ModelConnectionReference } from "#domain/models";
import type { JsonObject } from "#domain/schema-primitives";
import type { createKnowledgeController } from "../../planning/knowledge/controller";
import { CommandError } from "../../shared/command-error";
import {
  appendConversationEntry,
  type Citation,
  type ConversationEntry,
  readConversation,
} from "../conversations/api";
import type { createModelsController } from "../models/api";
import type { createSkillController } from "../skills/api";
import { ProjectAgentOutputError } from "./adapter";
import { ProjectContextLimitError } from "./context";

export function knownModelRejection(cause: unknown): boolean {
  const statuses = [400, 401, 403, 404, 413, 422, 429];
  const tags = ["InvalidRequest", "Authentication", "RateLimit", "QuotaExceeded", "ContentPolicy"];
  for (let i = 0, cur = cause; i < 8 && cur && typeof cur === "object"; i++) {
    if (
      cur instanceof AIError &&
      (tags.includes(cur.reason._tag) ||
        (typeof cur.status === "number" && statuses.includes(cur.status)))
    )
      return true;
    const rec = cur as Record<string, unknown>;
    const status = rec["statusCode"] ?? rec["status"];
    if (typeof status === "number" && statuses.includes(status)) return true;
    cur = rec["cause"];
  }
  return false;
}

export type ProjectAgentDatabase = ReturnType<typeof createDatabase>;
export type ProjectResponseObserver = {
  admitted(turnId: string): void;
  progress?(turnId: string, progress: ProjectAgentProgress): void;
  answerText?(turnId: string, text: string): void;
};
export type WorkerCoordinator = {
  readChecks?(ticketID: string): Promise<{
    verificationState?: string | undefined;
    verificationSummary?: string | undefined;
  } | null>;
  promptWorker(changeID: string, text: string, userID: string, commandID: string): Promise<unknown>;
  stopWorker(changeID: string): Promise<unknown>;
};
export type ProjectKnowledgeTools = Pick<
  ReturnType<typeof createKnowledgeController>,
  "codePaths" | "code"
> &
  Partial<Pick<ReturnType<typeof createKnowledgeController>, "codeGrep">>;

type ProjectCommandBase = {
  commandId: string;
  projectId: string;
  ticketId: string | null;
  conversationId: string;
  createdBy: string;
  createNew?: boolean | undefined;
  locale?: ResponseLocale | undefined;
};
type ProjectMessageCommand = ProjectCommandBase & {
  kind: "project-message";
  text: string;
  contextItems?: readonly ContextItem[] | undefined;
  intent?: PlanningIntent | undefined;
};
export type ProjectAnswerCommand = ProjectCommandBase & {
  kind: "project-answer";
  questionEntryId: string;
  answer: InterviewAnswer;
};
export type ProjectTurnCommand = ProjectMessageCommand | ProjectAnswerCommand;
export type ProjectTurnRequest =
  | (Omit<ProjectMessageCommand, "conversationId"> & { conversationId?: string | undefined })
  | (Omit<ProjectAnswerCommand, "conversationId"> & { conversationId?: string | undefined });

export type TicketBaseRef = { id: string; version: number };

export type ProjectTurn = {
  id: string;
  command: ProjectTurnCommand;
  authority: {
    mode: "plan";
    modelId: string;
    modelConnection?: ModelConnectionReference | undefined;
    skillRevisionIds: string[];
  };
  context: {
    project: unknown;
    ticket?: (TicketBaseRef & Record<string, unknown>) | undefined;
  };
};
export type LiveTurnState = {
  progress?: ProjectAgentProgress;
  skills: TurnObservation["skills"];
  outcome?: { state: "completed" | "failed" | "stopped"; summary: string };
};
export type ProjectTurnExecutionDeps = {
  listRepoPaths?: (userID: string, projectID: string) => Promise<string[]>;
  database: ProjectAgentDatabase;
  models: ReturnType<typeof createModelsController>;
  skills: ReturnType<typeof createSkillController>;
  isClosed: () => boolean;
  knowledge?: ProjectKnowledgeTools;
  coordinator?: WorkerCoordinator;
};

export const filterVisibleEntries = (history: ConversationEntry[], developer: boolean) =>
  developer
    ? history
    : history.filter(
        (e) =>
          e.payload["visibility"] !== "developer" && !e.citations.some((c) => c.source === "code"),
      );

export type TurnObservationState = { codeRead: boolean; observedSources: Set<string> };

async function resolveProposedTicket(
  db: DbExecutor,
  output: Extract<ProjectAgentOutput, { kind: "requirement" }>,
  ticketId: string | null,
  projectId: string,
  ticketBase: TicketBaseRef | null,
) {
  if (!ticketId || !ticketBase || ticketBase.id !== ticketId) return output.ticket;
  const [req] = await db
    .select({ description: ticket.description })
    .from(ticket)
    .where(
      and(
        eq(ticket.id, ticketId),
        eq(ticket.projectId, projectId),
        eq(ticket.version, ticketBase.version),
      ),
    );
  return req?.description.trim()
    ? { ...output.ticket, description: req.description }
    : output.ticket;
}

async function persistProjectOutput(
  db: DbExecutor,
  turn: ProjectTurn,
  output: ProjectAgentOutput,
  developerOnly: boolean,
  requirementsInterview: boolean,
  ticketBase: TicketBaseRef | null,
) {
  const { command, authority } = turn;
  const current = await readConversation(db, command.conversationId);
  if (!current || current.mode !== authority.mode)
    throw new CommandError(
      "conflict",
      "The conversation authority changed before the Agent response",
    );

  const append = (
    kind: "agent-message" | "question" | "requirement",
    body: string,
    payload: JsonObject,
  ) =>
    appendConversationEntry(db, current.id, {
      kind,
      actor: "project-agent",
      mode: "plan",
      body,
      payload,
      citations: output.citations,
      inReplyToEntryId: null,
    });

  const vis = developerOnly ? { visibility: "developer" } : {};
  if (output.kind === "round" || output.kind === "question") {
    const q = output.kind === "round" ? output.questions[0] : output.question;
    if (!q) throw new Error("An Interview Round needs a question");
    return void (await append("question", q.prompt, {
      ...vis,
      ...(requirementsInterview && { intent: "requirements-interview" }),
      message: output.message,
      question: q,
      ...(output.kind === "round" && {
        roundId: command.commandId,
        roundQuestions: output.questions,
        roundIndex: 0,
      }),
    }));
  }
  if (output.kind === "requirement") {
    const proposed = await resolveProposedTicket(
      db,
      output,
      current.ticketId,
      command.projectId,
      ticketBase,
    );
    return void (await append("requirement", output.message, {
      ticketId: current.ticketId,
      ticket: proposed,
      requirement: output.requirement,
      base: ticketBase,
      ...vis,
    }));
  }
  await append("agent-message", output.message, vis);
}

export const citationSourceKey = (c: Citation) =>
  c.source === "code" ? `code:${c.commitSha}:${c.path}` : `${c.source}:${c.id}`;

const filterObservedCitations = (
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
  const rejected = knownModelRejection(cause);
  return {
    status: "failed" as const,
    summary: rejected
      ? "The provider rejected this request or a configured bound was reached. Your input is saved."
      : "The provider request did not complete. Your input is saved; send a new message to try again.",
    errorToThrow: cause,
  };
}

export async function publishProjectOutput(
  deps: Pick<ProjectTurnExecutionDeps, "database" | "knowledge">,
  owner: ProjectTurn,
  live: LiveTurnState,
  output: ProjectAgentOutput,
  state: TurnObservationState,
  requirementsInterview: boolean,
  ticketBase: TicketBaseRef | null,
) {
  let step = "source validation";
  try {
    output.citations = filterObservedCitations(output.citations, {
      projectID: owner.command.projectId,
      allowCode: Boolean(deps.knowledge),
      observedSources: state.observedSources,
    });
    step = "message validation";
    if (!output.message.trim()) throw new ProjectAgentOutputError();
    step = "saving the response";
    await deps.database.db.transaction((tx) =>
      persistProjectOutput(tx, owner, output, state.codeRead, requirementsInterview, ticketBase),
    );
    live.outcome = { state: "completed", summary: "Project Agent response saved." };
  } catch (cause) {
    live.outcome = {
      state: "failed",
      summary:
        cause instanceof ProjectAgentOutputError
          ? `${cause.retainedMessage} Step: ${step}.`
          : cause instanceof CommandError
            ? cause.message
            : `The Agent response could not be saved during ${step}. Your input is retained.`,
    };
    console.error("Project response publication failed", { turnID: owner.id, step });
    throw cause;
  }
}
