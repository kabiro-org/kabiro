import { z } from "zod";

export type InboxItemKind =
  | "conversation"
  | "conversation-mention"
  | "coding"
  | "coding-mention"
  | "feedback"
  | "feedback-mention"
  | "responsibility"
  | "input"
  | "question"
  | "requirement"
  | "design"
  | "turn"
  | "change"
  | "recheck"
  | "delivery"
  | "review"
  | "verification";

export type InboxItem = {
  id: string;
  kind?: InboxItemKind;
  eventId: string;
  projectId: string;
  projectName: string;
  ticketId: string | null;
  ticketTitle: string;
  title: string;
  preview: string;
  createdAt: string;
  needsAction: boolean;
  unread: boolean;
  archived: boolean;
  updates: number;
  target: "ticket" | "conversation" | "coding" | "review" | "inputs";
  targetId: string | null;
};

export type InboxView = {
  items: InboxItem[];
  count: number;
};

export type AttentionPerson = {
  id: string;
  name: string;
  develop: boolean;
  manage: boolean;
};

export type TicketAttention = {
  responsibleId: string | null;
  version: number;
  following: boolean;
  people: AttentionPerson[];
};

export const responsibilityInput = z
  .object({
    commandId: z.uuid(),
    responsibleId: z.uuid().nullable(),
  })
  .strict();

export const inboxStateInput = z
  .object({
    itemId: z.string().min(1).max(200),
    action: z.enum(["read", "unread", "archive"]),
  })
  .strict();

export type InboxSection = "action" | "activity" | "archive";

export function inboxSectionItems(
  items: readonly InboxItem[],
  scope: { readonly section: InboxSection; readonly project: string },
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
