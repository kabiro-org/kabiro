import { z } from "zod";

const inboxItemKindSchema = z.enum([
  "conversation",
  "conversation-mention",
  "coding",
  "coding-mention",
  "feedback",
  "feedback-mention",
  "responsibility",
  "input",
  "question",
  "requirement",
  "design",
  "turn",
  "change",
  "recheck",
  "delivery",
  "review",
  "verification",
]);
export type InboxItemKind = z.infer<typeof inboxItemKindSchema>;

const inboxItemSchema = z.object({
  id: z.string(),
  kind: inboxItemKindSchema.optional(),
  eventId: z.string(),
  projectId: z.uuid(),
  projectName: z.string(),
  ticketId: z.uuid().nullable(),
  ticketTitle: z.string(),
  title: z.string(),
  preview: z.string(),
  createdAt: z.string(),
  needsAction: z.boolean(),
  unread: z.boolean(),
  archived: z.boolean(),
  updates: z.number().int().positive(),
  target: z.enum(["ticket", "conversation", "coding", "review", "inputs"]),
  targetId: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[a-zA-Z0-9:_-]+$/)
    .nullable(),
  contextId: z.uuid().nullable(),
});
export type InboxItem = z.infer<typeof inboxItemSchema>;
export const inboxViewSchema = z.object({
  items: z.array(inboxItemSchema),
  count: z.number().int().nonnegative(),
});
export type InboxView = z.infer<typeof inboxViewSchema>;
const attentionPersonSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  develop: z.boolean(),
  manage: z.boolean(),
});
export type AttentionPerson = z.infer<typeof attentionPersonSchema>;
export const ticketAttentionSchema = z.object({
  responsibleId: z.uuid().nullable(),
  version: z.number().int().positive(),
  following: z.boolean(),
  people: z.array(attentionPersonSchema),
});
export type TicketAttention = z.infer<typeof ticketAttentionSchema>;
export const responsibilityInput = z
  .object({
    commandId: z.uuid(),
    expectedVersion: z.number().int().positive(),
    responsibleId: z.uuid().nullable(),
  })
  .strict();
export const inboxReceiptInput = z
  .object({
    itemId: z.string().min(1).max(200),
    eventId: z.string().min(1).max(200),
    action: z.enum(["read", "unread", "archive"]),
  })
  .strict();

export type InboxSection = "action" | "activity" | "archive";

export type InboxPosition = {
  section: InboxSection;
  project: string;
  projectName: string;
  selectedId: string | undefined;
  index: number;
  scrollTop: number;
};

export const initialInboxPosition = (): InboxPosition => ({
  section: "action",
  project: "",
  projectName: "",
  selectedId: undefined,
  index: 0,
  scrollTop: 0,
});

export function inboxSectionItems(
  items: readonly InboxItem[],
  scope: Pick<InboxPosition, "section" | "project">,
) {
  return items.filter(
    (item) =>
      (!scope.project || item.projectId === scope.project) &&
      (scope.section === "action"
        ? item.needsAction
        : scope.section === "archive"
          ? item.archived
          : !item.needsAction && !item.archived),
  );
}

export type InboxQueue = {
  ids: readonly string[];
  current: InboxItem;
  section: InboxSection;
  project: string;
};

/** Keep the chosen order. New arrivals never move an in-progress queue's next item. */
export function nextInboxQueueItem(queue: InboxQueue, items: readonly InboxItem[]) {
  const remaining = new Map(inboxSectionItems(items, queue).map((item) => [item.id, item]));
  const index = queue.ids.indexOf(queue.current.id);
  if (index < 0) return undefined;
  for (const id of queue.ids.slice(index + 1)) {
    const item = remaining.get(id);
    if (item) return item;
  }
  return undefined;
}
