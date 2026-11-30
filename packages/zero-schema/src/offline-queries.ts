import { defineQueryWithType } from "@rocicorp/zero";
import { z } from "zod";
import { type FactoryZeroContext, type FactoryZeroSchema, zql } from "./schema";

const defineQuery = defineQueryWithType<FactoryZeroSchema, FactoryZeroContext>();
const projectIdInput = z.object({ projectId: z.uuid() });
const conversationIdInput = z.object({ conversationId: z.uuid() });
const ticketIdInput = z.object({ ticketId: z.uuid() });
const changeIdInput = z.object({ changeId: z.uuid() });

function authorizedConversation(ctx: FactoryZeroContext) {
  const visible = zql.ticketConversation.where(({ cmp, or }) =>
    or(cmp("ticketId", "IS NOT", null), cmp("createdBy", ctx.userId)),
  );
  return ctx.systemManager
    ? visible
    : visible.whereExists("members", (member) => member.where("userId", ctx.userId));
}

export const conversationQueries = {
  byProject: defineQuery(projectIdInput, ({ args, ctx }) =>
    authorizedConversation(ctx).where("projectId", args.projectId),
  ),
  entries: defineQuery(conversationIdInput, ({ args, ctx }) => {
    const base = zql.conversationEntry.where("conversationId", args.conversationId);
    const authorized = ctx.systemManager
      ? base.whereExists("conversation", (conversation) =>
          conversation.where(({ cmp, or }) =>
            or(cmp("ticketId", "IS NOT", null), cmp("createdBy", ctx.userId)),
          ),
        )
      : base.where(({ and, cmp, exists, or }) =>
          or(
            exists("conversation", (conversation) =>
              conversation
                .where(({ cmp: c, or: innerOr }) =>
                  innerOr(c("ticketId", "IS NOT", null), c("createdBy", ctx.userId)),
                )
                .whereExists("members", (member) =>
                  member.where("userId", ctx.userId).where("role", "developer"),
                ),
            ),
            and(
              cmp("visibility", "!=", "developer"),
              exists("conversation", (conversation) =>
                conversation
                  .where(({ cmp: c, or: innerOr }) =>
                    innerOr(c("ticketId", "IS NOT", null), c("createdBy", ctx.userId)),
                  )
                  .whereExists("members", (member) => member.where("userId", ctx.userId)),
              ),
            ),
          ),
        );
    return authorized.orderBy("ordinal", "asc");
  }),
};

export const requirementQueries = {
  byTicket: defineQuery(ticketIdInput, ({ args, ctx }) => {
    const query = zql.requirementRevision
      .where("ticketId", args.ticketId)
      .orderBy("ordinal", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("ticket", (ticket) =>
          ticket.whereExists("members", (member) => member.where("userId", ctx.userId)),
        );
  }),
};

export const changeQueries = {
  byProject: defineQuery(projectIdInput, ({ args, ctx }) => {
    const query = zql.change.where("projectId", args.projectId).orderBy("createdAt", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("members", (member) => member.where("userId", ctx.userId));
  }),
};

export const workspaceQueries = {
  byProject: defineQuery(projectIdInput, ({ args, ctx }) => {
    const base = zql.developmentWorkspace
      .where("projectId", args.projectId)
      .orderBy("updatedAt", "desc");
    if (ctx.systemManager) return base;
    return base
      .where(({ cmp, or }) => or(cmp("kind", "ticket"), cmp("ownerUserId", ctx.userId)))
      .whereExists("members", (member) => member.where("userId", ctx.userId));
  }),
};

export const runtimeQueries = {
  byProject: defineQuery(projectIdInput, ({ args, ctx }) => {
    const query = zql.runtimeAttempt
      .where("projectId", args.projectId)
      .orderBy("updatedAt", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("members", (member) => member.where("userId", ctx.userId));
  }),
};

export const verificationQueries = {
  byChange: defineQuery(changeIdInput, ({ args, ctx }) => {
    const query = zql.verification.where("changeId", args.changeId).orderBy("createdAt", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("change", (change) =>
          change.whereExists("members", (member) => member.where("userId", ctx.userId)),
        );
  }),
};

export const reviewQueries = {
  byChange: defineQuery(changeIdInput, ({ args, ctx }) => {
    const query = zql.candidateReview.where("changeId", args.changeId).orderBy("ordinal", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("change", (change) =>
          change.whereExists("members", (member) => member.where("userId", ctx.userId)),
        );
  }),
};

export const approvalQueries = {
  requirementByTicket: defineQuery(ticketIdInput, ({ args, ctx }) => {
    const query = zql.requirementApproval
      .where("ticketId", args.ticketId)
      .orderBy("approvedAt", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("ticket", (ticket) =>
          ticket.whereExists("members", (member) => member.where("userId", ctx.userId)),
        );
  }),
  deliveryByChange: defineQuery(changeIdInput, ({ args, ctx }) => {
    const query = zql.deliveryApproval
      .where("changeId", args.changeId)
      .orderBy("approvedAt", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("change", (change) =>
          change.whereExists("members", (member) => member.where("userId", ctx.userId)),
        );
  }),
};
