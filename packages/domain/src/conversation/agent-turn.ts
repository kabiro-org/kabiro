import { z } from "zod";
import { interviewAnswerInput, planningIntentInput } from "./conversation";
import { modelConnectionReference } from "./model-connection";
import { codingReasoningInput } from "./model-settings";
import { skillRevisionIDsInput } from "./skills";
import { nonTicketConversationSpaceInput, studioFocusInput } from "./studio-focus";

const changeAgentCommandInput = z
  .object({ commandId: z.uuid(), contextId: z.uuid().optional() })
  .strict();
export const changeAgentStartInput = changeAgentCommandInput
  .extend({
    codingReasoning: codingReasoningInput.optional(),
  })
  .strict();
export const changeAgentResumeInput = changeAgentCommandInput
  .extend({ pausedTurnId: z.uuid() })
  .strict();
export const changeAgentStopConfirmationInput = z.object({ stopId: z.uuid() }).strict();
export const changeAgentPromptInput = changeAgentCommandInput
  .extend({
    text: z.string().trim().min(1).max(8_000),
    contextId: z.uuid().optional(),
  })
  .strict();
// Internal check/reviewer feedback may contain several bounded findings.
// Human chat retains its smaller input bound.
export const changeAgentRepairInput = changeAgentCommandInput
  .extend({ text: z.string().trim().min(1).max(20_000) })
  .strict();

const commandFields = {
  commandId: z.uuid(),
  projectId: z.uuid(),
  createdBy: z.uuid(),
};
const projectFields = {
  ...commandFields,
  conversationId: z.uuid(),
  ticketId: z.uuid().nullable(),
  space: nonTicketConversationSpaceInput.optional(),
  contextId: z.uuid().optional(),
};
const changeFields = {
  ...commandFields,
  conversationId: z.uuid().nullable(),
  ticketId: z.uuid(),
  changeId: z.uuid(),
  contextId: z.uuid().optional(),
};

export const agentTurnCommandInput = z.discriminatedUnion("kind", [
  z
    .object({
      ...projectFields,
      kind: z.literal("project-message"),
      text: z.string().trim().min(1).max(12_000),
      intent: planningIntentInput.optional(),
      studioFocus: studioFocusInput.optional(),
      sourceCommit: z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      ...projectFields,
      kind: z.literal("project-answer"),
      questionEntryId: z.uuid(),
      answer: interviewAnswerInput,
    })
    .strict(),
  z
    .object({
      ...changeFields,
      kind: z.literal("change-start"),
      codingReasoning: codingReasoningInput.optional(),
    })
    .strict(),
  z
    .object({
      ...changeFields,
      kind: z.literal("change-prompt"),
      text: z.string().trim().min(1).max(8_000),
    })
    .strict(),
  z
    .object({
      ...changeFields,
      kind: z.literal("change-repair"),
      text: z.string().trim().min(1).max(20_000),
    })
    .strict(),
  z
    .object({
      ...changeFields,
      kind: z.literal("change-review"),
      reviewId: z.uuid(),
    })
    .strict(),
]);
export type AgentTurnCommand = z.infer<typeof agentTurnCommandInput>;

const projectAuthorityFields = {
  conversationVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  modelId: z.string().trim().min(1).max(200),
  modelConnection: modelConnectionReference.optional(),
  skillRevisionIds: skillRevisionIDsInput.default([]),
  requiredSkillRevisionIds: skillRevisionIDsInput.default([]),
};
export const agentTurnAuthorityInput = z.discriminatedUnion("mode", [
  z.object({ ...projectAuthorityFields, mode: z.literal("plan") }).strict(),
  z
    .object({
      mode: z.literal("build"),
      // Older immutable records may have no version. They remain readable,
      // but cannot authorize a versioned Conversation's execution.
      conversationVersion: projectAuthorityFields.conversationVersion.nullable().default(null),
      requirementRevisionId: z.uuid(),
      modelId: z.string().trim().min(1).max(200),
      modelConnection: modelConnectionReference.optional(),
      codingReasoning: codingReasoningInput.optional(),
      monitoringIncidentId: z.uuid().optional(),
      skillRevisionIds: skillRevisionIDsInput.default([]),
      requiredSkillRevisionIds: skillRevisionIDsInput.default([]),
      review: z
        .strictObject({
          reviewId: z.uuid(),
          verificationId: z.uuid(),
          commitSha: z.string().regex(/^[a-f0-9]{40}$/),
          baseSha: z.string().regex(/^[a-f0-9]{40}$/),
        })
        .optional(),
    })
    .strict(),
]);
export type AgentTurnAuthority = z.infer<typeof agentTurnAuthorityInput>;

export const agentTurnStates = [
  "pending",
  "dispatching",
  "running",
  "completed",
  "failed",
  "stopped",
  "uncertain",
] as const;
export type AgentTurnState = (typeof agentTurnStates)[number];

export type AgentTurnRecord = {
  id: string;
  commandId: string;
  command: AgentTurnCommand;
  authority: AgentTurnAuthority;
  state: AgentTurnState;
  ownerToken: string | null;
  ownerExpiresAt: string | null;
  outcomeSummary: string | null;
};

export function assertAgentTurnAuthority(
  command: AgentTurnCommand,
  authority: z.input<typeof agentTurnAuthorityInput>,
) {
  const projectCommand = command.kind === "project-message" || command.kind === "project-answer";
  if (projectCommand === (authority.mode === "build")) {
    throw new Error("Agent command and authority do not match");
  }
  if (command.kind === "project-answer" && authority.mode !== "plan") {
    throw new Error("Interview answers need Plan authority");
  }
  if (
    authority.mode === "build" &&
    ((command.kind === "change-review") !== Boolean(authority.review) ||
      (command.kind === "change-review" && command.reviewId !== authority.review?.reviewId))
  )
    throw new Error("Review command and exact candidate authority do not match");
}

export function agentTurnBoundary(command: AgentTurnCommand) {
  if (!("changeId" in command) && command.contextId)
    return `agent-turn:${command.projectId}:context:${command.contextId}`;
  return command.ticketId
    ? `agent-turn:${command.projectId}:ticket:${command.ticketId}`
    : `agent-turn:${command.projectId}:draft:${command.createdBy}`;
}
