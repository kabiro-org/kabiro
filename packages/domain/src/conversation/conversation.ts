import { z } from "zod";
import { requirementContentInput } from "../requirement/content";
import { technicalDesignContentInput } from "../requirement/technical-design";
import { gitCommitSha, nonEmpty, trimmed, trimmedOpt } from "../schema-primitives";
import { epicProposalInput } from "./epic-proposal";
import { nonTicketConversationSpaceInput, studioFocusInput } from "./studio-focus";

export {
  type NonTicketConversationSpace,
  nonTicketConversationSpaceInput,
  type StudioFocus,
  studioFocusInput,
} from "./studio-focus";

export const planningIntentInput = z.enum([
  "requirements-interview",
  "full-planning",
  "technical-planning",
]);
export type PlanningIntent = z.infer<typeof planningIntentInput>;

export const conversationModeInput = z.enum(["plan", "build"]);
export type ConversationMode = z.infer<typeof conversationModeInput>;

export const sourceCitationInput = z
  .strictObject({
    source: z.enum(["knowledge", "ticket", "epic", "code", "attachment"]),
    id: z.uuid(),
    label: trimmed(200),
    reference: z.int().min(1).max(12).optional(),
    commitSha: gitCommitSha.optional(),
    path: nonEmpty(1000).optional(),
  })
  .refine((value) => value.source !== "code" || (!!value.commitSha && !!value.path), {
    message: "Code citations require an exact commit and path",
  });
export type SourceCitation = z.infer<typeof sourceCitationInput>;

const questionOptionInput = z.strictObject({
  id: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  label: trimmed(160),
  description: trimmedOpt(320).default(""),
});

const choiceQuestionFields = {
  prompt: trimmed(1_000),
  options: z
    .array(questionOptionInput)
    .min(2)
    .max(8)
    .refine((options) => new Set(options.map((o) => o.id)).size === options.length, {
      message: "Question option identities must be unique",
    }),
  allowCustom: z.boolean().default(true),
};

export const interviewQuestionInput = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("single-select"), ...choiceQuestionFields }),
  z.strictObject({ type: z.literal("multi-select"), ...choiceQuestionFields }),
  z.strictObject({
    type: z.literal("free-text"),
    prompt: trimmed(1_000),
    placeholder: trimmedOpt(200).default("Write your answer"),
  }),
]);
export type InterviewQuestion = z.infer<typeof interviewQuestionInput>;

export const interviewAnswerInput = z.strictObject({
  selectedOptionIds: z.array(z.string()).max(8).default([]),
  customText: trimmedOpt(4_000).default(""),
});
export type InterviewAnswer = z.infer<typeof interviewAnswerInput>;

const conversationTargetFields = {
  commandId: z.uuid(),
  ticketId: z.uuid().optional(),
  space: nonTicketConversationSpaceInput.optional(),
};

export const conversationMessageInput = z
  .strictObject({
    ...conversationTargetFields,
    contextId: z.uuid().optional(),
    text: trimmed(12_000),
    intent: planningIntentInput.optional(),
    studioFocus: studioFocusInput.optional(),
  })
  .refine((value) => !value.intent || !!value.ticketId, {
    message: "An Interview requires a Ticket",
  });

export const newConversationInput = z.strictObject(conversationTargetFields);

export const interviewAnswerCommandInput = z.strictObject({
  ...conversationTargetFields,
  questionEntryId: z.uuid(),
  contextId: z.uuid().optional(),
  answer: interviewAnswerInput,
});

const citations = () => z.array(sourceCitationInput).max(12).default([]);

export const projectAgentOutput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("answer"), message: trimmed(12_000), citations: citations() }),
  z.strictObject({
    kind: z.literal("question"),
    message: trimmedOpt(2_000).default(""),
    question: interviewQuestionInput,
    citations: citations(),
  }),
  z.strictObject({
    kind: z.literal("round"),
    message: trimmedOpt(2_000).default(""),
    questions: z.array(interviewQuestionInput).min(1).max(4),
    citations: citations(),
  }),
  z.strictObject({
    kind: z.literal("requirement"),
    message: trimmed(2_000),
    ticket: z.strictObject({ title: trimmed(200), description: trimmedOpt(10_000).default("") }),
    requirement: requirementContentInput,
    citations: citations(),
  }),
  z.strictObject({
    kind: z.literal("epic"),
    message: trimmed(2000),
    proposal: epicProposalInput,
    citations: citations(),
  }),
  z.strictObject({
    kind: z.literal("technical-design"),
    message: trimmed(12_000).describe(
      "A concise human explanation. Put the complete technical design in design, without repeating it here.",
    ),
    design: technicalDesignContentInput,
    citations: citations(),
  }),
]);
export type ProjectAgentOutput = z.infer<typeof projectAgentOutput>;

export function normalizeInterviewAnswer(question: InterviewQuestion, value: InterviewAnswer) {
  const answer = interviewAnswerInput.parse(value);
  const selected = [...new Set(answer.selectedOptionIds)];
  if (question.type === "free-text") {
    if (selected.length) throw new Error("A free-text question has no selectable options");
    if (!answer.customText) throw new Error("An answer is required");
    return { selectedOptionIds: [], customText: answer.customText, labels: [answer.customText] };
  }
  const options = new Map(question.options.map((option) => [option.id, option.label]));
  if (options.size !== question.options.length)
    throw new Error("Question option identities must be unique");
  if (selected.some((id) => !options.has(id)))
    throw new Error("The answer contains an unknown option");
  if (question.type === "single-select" && selected.length > 1)
    throw new Error("Choose one option");
  if (answer.customText && !question.allowCustom) throw new Error("A custom answer is not allowed");
  if (question.type === "single-select" && answer.customText && selected.length)
    throw new Error("Choose an option or write a custom answer");
  if (!selected.length && !answer.customText) throw new Error("An answer is required");
  return {
    selectedOptionIds: selected,
    customText: answer.customText,
    labels: [
      ...selected.map((id) => options.get(id) ?? id),
      ...(answer.customText ? [answer.customText] : []),
    ],
  };
}
