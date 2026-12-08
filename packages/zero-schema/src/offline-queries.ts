import { defineQueryWithType, type ReadonlyJSONObject } from "@rocicorp/zero";
import { z } from "zod";
import { type KabiroZeroContext, type KabiroZeroSchema, zql } from "./schema";
import { integer, record, uuid, validator } from "./validation";

const defineQuery = defineQueryWithType<KabiroZeroSchema, KabiroZeroContext>();
const projectIdInput = z.object({ projectId: z.uuid() });
const projectIdLimitInput = validator<ReadonlyJSONObject & { projectId: string; limit?: number }>(
  (value) => {
    const input = record(value);
    const projectId = uuid(input["projectId"], "projectId");
    const limit = input["limit"];
    if (limit === undefined) return { projectId };
    const parsed = integer(limit, "limit");
    if (parsed < 1 || parsed > 500) throw new RangeError("limit must be between 1 and 500");
    return { projectId, limit: parsed };
  },
);
const conversationIdInput = z.object({ conversationId: z.uuid() });
const ticketIdInput = z.object({ ticketId: z.uuid() });
const changeIdInput = z.object({ changeId: z.uuid() });

function authorizedConversation(ctx: KabiroZeroContext) {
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
      .where(({ cmp, or }) => or(cmp("kind", "ticket"), cmp("ownerUserId", ctx.userId)))
      .orderBy("updatedAt", "desc");
    if (ctx.systemManager) return base;
    return base.whereExists("members", (member) => member.where("userId", ctx.userId));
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
    const query = zql.ticket.where("id", args.ticketId);
    return ctx.systemManager
      ? query
      : query.whereExists("members", (member) => member.where("userId", ctx.userId));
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

export const projectAgentQueries = {
  byProject: defineQuery(projectIdInput, ({ args, ctx }) => {
    const query = zql.projectAgent.where("projectId", args.projectId).orderBy("updatedAt", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("members", (member) => member.where("userId", ctx.userId));
  }),
  evalsByProject: defineQuery(projectIdInput, ({ args, ctx }) => {
    const query = zql.projectAgentEval
      .where("projectId", args.projectId)
      .orderBy("createdAt", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("members", (member) => member.where("userId", ctx.userId));
  }),
  runsByProject: defineQuery(projectIdLimitInput, ({ args, ctx }) => {
    const query = zql.projectAgentRun
      .where("projectId", args.projectId)
      .orderBy("createdAt", "desc")
      .limit(args.limit ?? 120);
    return ctx.systemManager
      ? query
      : query.whereExists("members", (member) => member.where("userId", ctx.userId));
  }),
};

export const deployQueries = {
  targetsByProject: defineQuery(projectIdInput, ({ args, ctx }) => {
    const query = zql.deployTarget.where("projectId", args.projectId).orderBy("createdAt", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("members", (member) =>
          member
            .where("userId", ctx.userId)
            .where(({ cmp, or }) => or(cmp("role", "developer"), cmp("manageProject", true))),
        );
  }),
  promotionsByProject: defineQuery(projectIdLimitInput, ({ args, ctx }) => {
    const query = zql.deployPromotion
      .where("projectId", args.projectId)
      .orderBy("createdAt", "desc")
      .limit(args.limit ?? 50);
    return ctx.systemManager
      ? query
      : query.whereExists("members", (member) =>
          member
            .where("userId", ctx.userId)
            .where(({ cmp, or }) => or(cmp("role", "developer"), cmp("manageProject", true))),
        );
  }),
};

export const releaseQueries = {
  byProject: defineQuery(projectIdInput, ({ args, ctx }) => {
    const query = zql.projectRelease
      .where("projectId", args.projectId)
      .orderBy("createdAt", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("members", (member) => member.where("userId", ctx.userId));
  }),
};

export const monitoringQueries = {
  incidentsByProject: defineQuery(projectIdLimitInput, ({ args, ctx }) => {
    const query = zql.monitoringIncident
      .where("projectId", args.projectId)
      .orderBy("lastSeenAt", "desc")
      .limit(args.limit ?? 50);
    return ctx.systemManager
      ? query
      : query.whereExists("members", (member) => member.where("userId", ctx.userId));
  }),
};

export const inboxQueries = {
  myFollowers: defineQuery(({ ctx }) => zql.ticketFollower.where("userId", ctx.userId)),
  myReceipts: defineQuery(({ ctx }) => zql.inboxReceipt.where("userId", ctx.userId)),
};

export const stagingQueries = {
  promotionsByProject: defineQuery(projectIdInput, ({ args, ctx }) => {
    const query = zql.stagingPromotion
      .where("projectId", args.projectId)
      .orderBy("requestedAt", "desc");
    return ctx.systemManager
      ? query
      : query.whereExists("members", (member) => member.where("userId", ctx.userId));
  }),
};

export const codingQueries = {
  personalSessionsByProject: defineQuery(projectIdInput, ({ args, ctx }) =>
    zql.workspaceCodingSession
      .whereExists("workspace", (workspace) => {
        const owned = workspace
          .where("projectId", args.projectId)
          .where("kind", "personal")
          .where("ownerUserId", ctx.userId);
        return ctx.systemManager
          ? owned
          : owned.whereExists("members", (member) =>
              member.where("userId", ctx.userId).where("role", "developer"),
            );
      })
      .orderBy("updatedAt", "desc"),
  ),
};

export const libraryQueries = {
  itemsByProject: defineQuery(projectIdInput, ({ args, ctx }) =>
    zql.libraryItem.where(({ and, cmp, exists, or }) =>
      or(
        cmp("scope", "system"),
        and(cmp("scope", "personal"), cmp("ownerId", ctx.userId)),
        ctx.systemManager
          ? and(cmp("scope", "project"), cmp("projectId", args.projectId))
          : and(
              cmp("scope", "project"),
              cmp("projectId", args.projectId),
              exists("members", (member) => member.where("userId", ctx.userId)),
            ),
      ),
    ),
  ),
  choicesByProject: defineQuery(projectIdInput, ({ args, ctx }) =>
    zql.libraryChoice.where(({ and, cmp, exists, or }) =>
      or(
        cmp("scope", "system"),
        and(cmp("scope", "personal"), cmp("contextId", args.projectId), cmp("userId", ctx.userId)),
        ctx.systemManager
          ? and(cmp("scope", "project"), cmp("contextId", args.projectId))
          : and(
              cmp("scope", "project"),
              cmp("contextId", args.projectId),
              exists("members", (member) => member.where("userId", ctx.userId)),
            ),
      ),
    ),
  ),
};
