import { z } from "zod";
import { buildToolCatalogue, nonEmpty, nonNegInt, posInt, trimmed } from "../schema-primitives";

export const reviewRegion = z
  .strictObject({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().positive().max(1),
    height: z.number().positive().max(1),
  })
  .refine((r) => r.x + r.width <= 1.001 && r.y + r.height <= 1.001);

const annotationPosition = {
  page: nonEmpty(4_096),
  region: reviewRegion.optional(),
  element: z.string().max(1_000).optional(),
};
export const annotationInput = z.discriminatedUnion("source", [
  z.strictObject({
    ...annotationPosition,
    source: z.literal("recording"),
    mediaId: z.uuid(),
    timestampMs: nonNegInt,
    recordingId: z.uuid().optional(),
  }),
  z.strictObject({
    source: z.literal("terminal"),
    page: nonEmpty(4_096),
    recordingId: z.uuid(),
    timestampMs: nonNegInt,
    excerpt: z.string().max(1_000).optional(),
    scenarioId: z.string().max(64).optional(),
  }),
  z
    .strictObject({
      ...annotationPosition,
      source: z.literal("preview"),
      mediaId: z.uuid().optional(),
      attemptId: z.uuid().optional(),
      documentId: z.uuid().optional(),
      selector: z.string().max(1_000).optional(),
      representation: z.enum(["original", "dom-reconstruction", "unavailable"]).optional(),
    })
    .refine((value) => Boolean(value.mediaId || value.attemptId), {
      message: "Preview feedback needs its Runtime Attempt, even without a context image",
    }),
]);

export const feedbackCreateInput = z.strictObject({
  commandId: z.uuid(),
  kind: z.enum(["comment", "thread"]),
  body: trimmed(2_000),
  annotation: annotationInput.optional(),
});
export const feedbackUpdateInput = z.strictObject({
  commandId: z.uuid(),
  feedbackId: z.uuid(),
  expectedVersion: posInt,
  action: z.enum(["reply", "resolve", "reopen"]),
  body: trimmed(2_000).optional(),
});
export const feedbackDispatchInput = z.strictObject({
  commandId: z.uuid(),
  feedback: z.array(z.strictObject({ id: z.uuid(), version: posInt })).min(1),
});
export const feedbackSchema = z.object({
  id: z.uuid(),
  kind: z.enum(["comment", "thread"]),
  state: z.enum(["open", "implemented", "resolved"]),
  version: posInt,
  authorId: z.string(),
  author: z.string(),
  commitSha: z.string(),
  annotation: annotationInput.nullable(),
  createdAt: z.string(),
  correctionState: z.enum(["pending", "running", "sent", "retry"]).nullish(),
  messages: z.array(
    z.object({ id: z.uuid(), author: z.string(), body: z.string(), createdAt: z.string() }),
  ),
});
export type ReviewFeedback = z.infer<typeof feedbackSchema>;

// The UI has no per-item selection. This is the complete batch a person can
// explicitly commission, excluding notes and work already awaiting rechecking.
export function pendingReviewThreads(feedback: readonly ReviewFeedback[]) {
  return feedback.filter(
    (item) =>
      item.kind === "thread" &&
      item.state === "open" &&
      (!item.correctionState || ["pending", "retry"].includes(item.correctionState)),
  );
}

export const visualReviewSchema = z.object({
  feedback: z.array(feedbackSchema),
  readOnly: z.boolean().optional(),
  currentCommitSha: z.string().optional(),
  canSendCorrections: z.boolean().optional(),
  recordingCurrent: z.boolean().optional(),
  recording: z
    .object({
      id: z.uuid(),
      state: z.enum(["intended", "recording", "complete", "unavailable", "deleted"]),
      format: z.enum(["video", "terminal"]).optional(),
      liveVncSessionId: z.uuid().nullable().optional(),
      commitSha: z.string(),
      durationMs: z.number().nonnegative().nullable(),
      reason: z.string().nullable(),
    })
    .nullable(),
  scenarios: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      category: z.enum(["normal", "error", "boundary"]),
      observationKind: z.enum(["app", "source"]).nullish(),
      startedMs: z.number().nonnegative(),
      endedMs: z.number().nonnegative().nullable(),
      status: z.enum(["passed", "failed", "unverified"]).nullable(),
      expected: z.string().optional(),
      observed: z.string().nullable().optional(),
      hasRecordingPosition: z.boolean().optional(),
    }),
  ),
});
export type VisualReview = z.infer<typeof visualReviewSchema>;

export const feedbackToolCallInput = z.discriminatedUnion("name", [
  z.strictObject({ name: z.literal("feedback_list"), arguments: z.strictObject({}) }),
  z.strictObject({
    name: z.literal("feedback_read"),
    arguments: z.strictObject({ feedbackId: z.uuid() }),
  }),
  z.strictObject({
    name: z.literal("feedback_implemented"),
    arguments: z.strictObject({ feedbackId: z.uuid() }),
  }),
]);
export const feedbackToolCatalogue = buildToolCatalogue(
  feedbackToolCallInput,
  {
    feedback_list:
      "List the complete, explicitly admitted revision batch. Read each Thread before making changes.",
    feedback_read:
      "Read a Thread in this revision batch, including its discussion and original saved frame.",
    feedback_implemented:
      "Mark a Thread in this revision batch implemented, awaiting human recheck. This does not resolve it or permit Delivery.",
  },
  "input",
);
