import { z } from "zod";
import { safePosInt, sha1Hex, trimmed } from "../schema-primitives";
import { interviewAnswerInput, planningIntentInput } from "./conversation";
import { modelConnectionReference } from "./model-connection";
import { codingReasoningInput } from "./model-settings";
import { skillRevisionIDsInput } from "./skills";
import { nonTicketConversationSpaceInput, studioFocusInput } from "./studio-focus";

const changeAgentCommandInput = z.strictObject({
  commandId: z.uuid(),
  contextId: z.uuid().optional(),
});
export const changeAgentStartInput = changeAgentCommandInput
  .extend({ codingReasoning: codingReasoningInput.optional() })
  .strict();
export const changeAgentStopConfirmationInput = z.strictObject({ stopId: z.uuid() });
export const changeAgentPromptInput = changeAgentCommandInput
  .extend({ text: trimmed(8_000), contextId: z.uuid().optional() })
  .strict();
// Internal check/reviewer feedback may contain several bounded findings.
// Human chat retains its smaller input bound.
export const changeAgentRepairInput = changeAgentCommandInput
  .extend({ text: trimmed(20_000) })
  .strict();

const commandFields = { commandId: z.uuid(), projectId: z.uuid(), createdBy: z.uuid() };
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
  z.strictObject({
    ...projectFields,
    kind: z.literal("project-message"),
    text: trimmed(12_000),
    intent: planningIntentInput.optional(),
    studioFocus: studioFocusInput.optional(),
    sourceCommit: sha1Hex.optional(),
  }),
  z.strictObject({
    ...projectFields,
    kind: z.literal("project-answer"),
    questionEntryId: z.uuid(),
    answer: interviewAnswerInput,
  }),
  z.strictObject({
    ...changeFields,
    kind: z.literal("change-start"),
    codingReasoning: codingReasoningInput.optional(),
  }),
  z.strictObject({ ...changeFields, kind: z.literal("change-prompt"), text: trimmed(8_000) }),
  z.strictObject({ ...changeFields, kind: z.literal("change-repair"), text: trimmed(20_000) }),
  z.strictObject({ ...changeFields, kind: z.literal("change-review"), reviewId: z.uuid() }),
]);
export type AgentTurnCommand = z.infer<typeof agentTurnCommandInput>;

const commonAuthorityFields = {
  modelId: trimmed(200),
  modelConnection: modelConnectionReference.optional(),
  skillRevisionIds: skillRevisionIDsInput.default([]),
  requiredSkillRevisionIds: skillRevisionIDsInput.default([]),
};
export const agentTurnAuthorityInput = z.discriminatedUnion("mode", [
  z.strictObject({
    conversationVersion: safePosInt,
    ...commonAuthorityFields,
    mode: z.literal("plan"),
  }),
  z.strictObject({
    mode: z.literal("build"),
    // Older immutable records may have no version. They remain readable,
    // but cannot authorize a versioned Conversation's execution.
    conversationVersion: safePosInt.nullable().default(null),
    requirementRevisionId: z.uuid(),
    ...commonAuthorityFields,
    codingReasoning: codingReasoningInput.optional(),
    monitoringIncidentId: z.uuid().optional(),
    review: z
      .strictObject({
        reviewId: z.uuid(),
        verificationId: z.uuid(),
        commitSha: sha1Hex,
        baseSha: sha1Hex,
      })
      .optional(),
  }),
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
  if (projectCommand === (authority.mode === "build"))
    throw new Error("Agent command and authority do not match");
  if (command.kind === "project-answer" && authority.mode !== "plan")
    throw new Error("Interview answers need Plan authority");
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
