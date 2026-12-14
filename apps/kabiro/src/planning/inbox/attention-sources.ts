import { and, desc, eq, inArray, isNotNull, isNull, ne, notInArray, or } from "drizzle-orm";
import {
  agentTurn,
  candidateReview,
  change,
  conversationEntry,
  reviewFeedback,
  ticket,
  ticketConversation,
  ticketRevision,
  verification,
} from "#db/schema";
import {
  ACTIVE_TURN_STATES,
  type AttentionSource,
  asRecord,
  CLOSED_TICKET_STATES,
  collectActivitySources,
  discussionTicketId,
  type InboxDatabase,
  type InboxQueryContext,
  type InboxTicket,
  type InboxTransactionDB,
  LIMIT,
  liveTicket,
  makeAction,
  matchesOnly,
  openTicket,
  type ParsedInboxItemId,
  type ProjectScope,
  parseInboxItemId,
  parseSpace,
  scopeIDs,
  str,
  uuidList,
} from "./attention-queries";

export {
  type AttentionSource,
  collectActivitySources,
  discussionTicketId,
  type InboxDatabase,
  type InboxQueryContext,
  type InboxTicket,
  type InboxTransactionDB,
  type ProjectScope,
  parseInboxItemId,
  uuidList,
};

// --- Action collectors (typed Drizzle) ---

async function collectQuestionAndRequirementActions(
  ctx: InboxQueryContext,
  devSet: ReadonlySet<string>,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  let filterConvId: string | undefined;
  if (only) {
    const [entry] = await ctx.db
      .select({ conversationId: conversationEntry.conversationId })
      .from(conversationEntry)
      .where(eq(conversationEntry.id, only.entityId))
      .limit(1);
    if (!entry) return [];
    filterConvId = entry.conversationId;
  }
  const rows = await ctx.db
    .select({
      id: conversationEntry.id,
      conversationId: conversationEntry.conversationId,
      ordinal: conversationEntry.ordinal,
      kind: conversationEntry.kind,
      body: conversationEntry.body,
      payload: conversationEntry.payload,
      createdAt: conversationEntry.createdAt,
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      convCreatedBy: ticketConversation.createdBy,
      space: ticketConversation.space,
      ticketState: ticket.state,
      ticketTrashedAt: ticket.trashedAt,
      ticketConverted: ticket.convertedToEpicId,
    })
    .from(conversationEntry)
    .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
    .leftJoin(ticket, eq(ticket.id, ticketConversation.ticketId))
    .where(
      and(
        inArray(ticketConversation.projectId, ctx.projectIDs),
        filterConvId ? eq(conversationEntry.conversationId, filterConvId) : undefined,
        or(isNotNull(ticketConversation.ticketId), eq(ticketConversation.createdBy, ctx.userID)),
        inArray(conversationEntry.kind, ["question", "requirement", "user-message"]),
      ),
    )
    .orderBy(desc(conversationEntry.ordinal));

  const latestByGroup = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (
      row.ticketId !== null &&
      (row.ticketTrashedAt !== null ||
        row.ticketConverted !== null ||
        CLOSED_TICKET_STATES.includes(row.ticketState as "done" | "cancelled"))
    )
      continue;
    const contextId = str(asRecord(row.payload)["contextId"]) ?? "";
    const key = `${row.conversationId}:${contextId}`;
    if (!latestByGroup.has(key)) latestByGroup.set(key, row);
  }

  const candidates = [...latestByGroup.values()].filter((r) => {
    if (r.kind !== "question" && r.kind !== "requirement") return false;
    if (only && (r.id !== only.entityId || r.kind !== only.prefix)) return false;
    if (r.ticketId === null && r.kind !== "question") return false;
    if (asRecord(r.payload)["visibility"] === "developer" && !devSet.has(r.projectId)) return false;
    return true;
  });
  if (!candidates.length) return [];

  const candidateIds = candidates.map((c) => c.id);
  const [answered, proposed] = await Promise.all([
    ctx.db
      .select({ ref: conversationEntry.inReplyToEntryId })
      .from(conversationEntry)
      .where(
        and(
          inArray(conversationEntry.inReplyToEntryId, candidateIds),
          eq(conversationEntry.kind, "answer"),
        ),
      ),
    ctx.db
      .select({ ref: ticketRevision.proposalEntryId })
      .from(ticketRevision)
      .where(
        and(
          inArray(ticketRevision.proposalEntryId, candidateIds),
          eq(ticketRevision.kind, "document"),
        ),
      ),
  ]);
  const resolved = new Set([
    ...answered.map((a) => a.ref).filter(Boolean),
    ...proposed.map((p) => p.ref).filter(Boolean),
  ]);

  return candidates
    .filter((c) => !resolved.has(c.id))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, LIMIT)
    .map((c) =>
      makeAction(c.kind as "question" | "requirement", {
        id: c.id,
        projectId: c.projectId,
        ticketId: c.ticketId,
        preview: c.body,
        createdAt: c.createdAt,
        targetId: c.id,
        contextId: str(asRecord(c.payload)["contextId"]),
        conversationSpace: parseSpace(c.space),
        capability: asRecord(c.payload)["visibility"] === "developer" ? "develop" : "contribute",
        addressedTo: c.ticketId === null ? c.convCreatedBy : null,
      }),
    );
}

async function latestRequirementByTicket(db: InboxTransactionDB, ticketIds: string[]) {
  if (!ticketIds.length) return new Map<string, string>();
  const rows = await db
    .select({ ticketId: ticketRevision.ticketId, id: ticketRevision.id })
    .from(ticketRevision)
    .where(and(inArray(ticketRevision.ticketId, ticketIds), eq(ticketRevision.kind, "requirement")))
    .orderBy(desc(ticketRevision.ordinal));
  const map = new Map<string, string>();
  for (const r of rows) if (!map.has(r.ticketId)) map.set(r.ticketId, r.id);
  return map;
}

async function activeTurnsByScope(
  db: InboxTransactionDB,
  column: typeof agentTurn.ticketId | typeof agentTurn.changeId,
  ids: string[],
) {
  if (!ids.length) return new Set<string>();
  const rows = await db
    .select({ id: column })
    .from(agentTurn)
    .where(and(inArray(column, ids), inArray(agentTurn.state, [...ACTIVE_TURN_STATES])));
  return new Set(rows.map((r) => r.id).filter((v): v is string => v !== null));
}

async function collectDesignActions(
  db: InboxTransactionDB,
  devIDs: string[],
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  let filterTicketId: string | undefined;
  if (only) {
    const [rev] = await db
      .select({ ticketId: ticketRevision.ticketId })
      .from(ticketRevision)
      .where(eq(ticketRevision.id, only.entityId))
      .limit(1);
    if (!rev) return [];
    filterTicketId = rev.ticketId;
  }
  const rows = await db
    .select({
      id: ticketRevision.id,
      projectId: ticket.projectId,
      ticketId: ticketRevision.ticketId,
      createdAt: ticketRevision.createdAt,
      reqId: ticketRevision.requirementRevisionId,
      approvedDesignId: ticket.approvedTechnicalDesignRevisionId,
    })
    .from(ticketRevision)
    .innerJoin(ticket, eq(ticket.id, ticketRevision.ticketId))
    .where(
      and(
        eq(ticketRevision.kind, "technical_design"),
        inArray(ticket.projectId, devIDs),
        filterTicketId ? eq(ticketRevision.ticketId, filterTicketId) : undefined,
        eq(ticket.state, "ready"),
        liveTicket(),
      ),
    )
    .orderBy(desc(ticketRevision.ordinal));

  const latestByTicket = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latestByTicket.has(r.ticketId)) latestByTicket.set(r.ticketId, r);
  const candidates = [...latestByTicket.values()].filter(
    (r) => r.approvedDesignId !== r.id && (!only || r.id === only.entityId),
  );
  if (!candidates.length) return [];
  const tIds = candidates.map((c) => c.ticketId);
  const [latestReqs, existingChanges, busyTickets] = await Promise.all([
    latestRequirementByTicket(db, tIds),
    db.select({ ticketId: change.ticketId }).from(change).where(inArray(change.ticketId, tIds)),
    activeTurnsByScope(db, agentTurn.ticketId, tIds),
  ]);
  const hasChange = new Set(existingChanges.map((c) => c.ticketId));
  return candidates
    .filter(
      (c) =>
        c.reqId === latestReqs.get(c.ticketId) &&
        !hasChange.has(c.ticketId) &&
        !busyTickets.has(c.ticketId),
    )
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, LIMIT)
    .map((c) =>
      makeAction("design", {
        id: c.id,
        projectId: c.projectId,
        ticketId: c.ticketId,
        createdAt: c.createdAt,
      }),
    );
}

async function collectTurnActions(
  ctx: InboxQueryContext,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await ctx.db
    .select({
      id: agentTurn.id,
      projectId: agentTurn.projectId,
      ticketId: agentTurn.ticketId,
      changeId: agentTurn.changeId,
      conversationId: agentTurn.conversationId,
      createdBy: agentTurn.createdBy,
      outcomeSummary: agentTurn.outcomeSummary,
      input: agentTurn.input,
      authority: agentTurn.authority,
      createdAt: agentTurn.createdAt,
      updatedAt: agentTurn.updatedAt,
      ticketState: ticket.state,
      ticketTrashedAt: ticket.trashedAt,
      ticketConverted: ticket.convertedToEpicId,
    })
    .from(agentTurn)
    .leftJoin(ticket, eq(ticket.id, agentTurn.ticketId))
    .where(
      and(
        inArray(agentTurn.projectId, ctx.projectIDs),
        eq(agentTurn.state, "failed"),
        only ? eq(agentTurn.id, only.entityId) : undefined,
        or(isNotNull(agentTurn.ticketId), eq(agentTurn.createdBy, ctx.userID)),
      ),
    )
    .orderBy(desc(agentTurn.updatedAt))
    .limit(LIMIT * 2);

  const openRows = rows.filter(
    (r) =>
      r.ticketId === null ||
      (r.ticketTrashedAt === null &&
        r.ticketConverted === null &&
        !CLOSED_TICKET_STATES.includes(r.ticketState as "done" | "cancelled")),
  );
  if (!openRows.length) return [];

  const changeIds = [...new Set(openRows.map((r) => r.changeId).filter((v): v is string => !!v))];
  const convIds = [
    ...new Set(
      openRows
        .filter((r) => !r.changeId && r.conversationId)
        .map((r) => r.conversationId as string),
    ),
  ];
  const [failedChanges, changeTurns, convTurns] = await Promise.all([
    changeIds.length
      ? ctx.db
          .select({ id: change.id })
          .from(change)
          .where(and(inArray(change.id, changeIds), eq(change.state, "failed")))
      : Promise.resolve([]),
    changeIds.length
      ? ctx.db
          .select({
            id: agentTurn.id,
            changeId: agentTurn.changeId,
            createdAt: agentTurn.createdAt,
          })
          .from(agentTurn)
          .where(inArray(agentTurn.changeId, changeIds))
      : Promise.resolve([]),
    convIds.length
      ? ctx.db
          .select({
            id: agentTurn.id,
            conversationId: agentTurn.conversationId,
            ticketId: agentTurn.ticketId,
            createdBy: agentTurn.createdBy,
            input: agentTurn.input,
            createdAt: agentTurn.createdAt,
          })
          .from(agentTurn)
          .where(and(inArray(agentTurn.conversationId, convIds), isNull(agentTurn.changeId)))
      : Promise.resolve([]),
  ]);
  const failedChangeSet = new Set(failedChanges.map((c) => c.id));
  const isNewer = (a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }) =>
    a.createdAt.getTime() > b.createdAt.getTime() ||
    (a.createdAt.getTime() === b.createdAt.getTime() && a.id > b.id);

  return openRows
    .filter((r) => {
      if (r.changeId) {
        if (failedChangeSet.has(r.changeId)) return false;
        return !changeTurns.some((t) => t.changeId === r.changeId && isNewer(t, r));
      }
      if (r.conversationId) {
        const ctxId = str(asRecord(r.input)["contextId"]);
        return !convTurns.some(
          (t) =>
            t.conversationId === r.conversationId &&
            str(asRecord(t.input)["contextId"]) === ctxId &&
            (t.ticketId !== null || t.createdBy === ctx.userID) &&
            isNewer(t, r),
        );
      }
      return true;
    })
    .slice(0, LIMIT)
    .map((r) => {
      const inp = asRecord(r.input);
      const auth = asRecord(r.authority);
      const isDev =
        auth["mode"] === "build" ||
        auth["visibility"] === "developer" ||
        inp["intent"] === "technical-planning" ||
        inp["intent"] === "full-planning";
      return makeAction("turn", {
        id: r.id,
        projectId: r.projectId,
        ticketId: r.ticketId,
        preview: r.outcomeSummary,
        createdAt: r.updatedAt,
        contextId: str(inp["contextId"]),
        conversationSpace: parseSpace(inp["space"]),
        capability: isDev ? "develop" : "contribute",
        addressedTo: r.ticketId === null ? r.createdBy : null,
      });
    });
}

async function collectChangeActions(
  db: InboxTransactionDB,
  devIDs: string[],
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  let filterTicketId: string | undefined;
  if (only) {
    const [ch] = await db
      .select({ ticketId: change.ticketId })
      .from(change)
      .where(eq(change.id, only.entityId))
      .limit(1);
    if (!ch) return [];
    filterTicketId = ch.ticketId;
  }
  const rows = await db
    .select({
      id: change.id,
      projectId: change.projectId,
      ticketId: change.ticketId,
      version: change.version,
      failure: change.failure,
      createdAt: change.createdAt,
      state: change.state,
    })
    .from(change)
    .innerJoin(ticket, eq(ticket.id, change.ticketId))
    .where(
      and(
        inArray(change.projectId, devIDs),
        filterTicketId ? eq(change.ticketId, filterTicketId) : undefined,
        openTicket(),
      ),
    )
    .orderBy(desc(change.createdAt), desc(change.id));

  const latestByTicket = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latestByTicket.has(r.ticketId)) latestByTicket.set(r.ticketId, r);
  return [...latestByTicket.values()]
    .filter((r) => r.state === "failed" && (!only || r.id === only.entityId))
    .slice(0, LIMIT)
    .map((r) =>
      makeAction("change", {
        id: r.id,
        eventId: `${r.id}:${r.version}`,
        projectId: r.projectId,
        ticketId: r.ticketId,
        preview: r.failure,
        createdAt: r.createdAt,
      }),
    );
}

async function collectRecheckActions(
  ctx: InboxQueryContext,
  devSet: ReadonlySet<string>,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await ctx.db
    .select({
      id: reviewFeedback.id,
      version: reviewFeedback.version,
      projectId: change.projectId,
      ticketId: change.ticketId,
      createdAt: reviewFeedback.createdAt,
      authorId: reviewFeedback.authorId,
    })
    .from(reviewFeedback)
    .innerJoin(change, eq(change.id, reviewFeedback.changeId))
    .innerJoin(ticket, eq(ticket.id, change.ticketId))
    .where(
      and(
        inArray(change.projectId, ctx.projectIDs),
        only ? eq(reviewFeedback.id, only.entityId) : undefined,
        openTicket(),
        eq(reviewFeedback.kind, "thread"),
        eq(reviewFeedback.state, "implemented"),
        notInArray(change.state, ["cancelled", "delivered"]),
      ),
    )
    .orderBy(desc(reviewFeedback.createdAt))
    .limit(LIMIT);

  return rows
    .filter((r) => devSet.has(r.projectId) || r.authorId === ctx.userID)
    .map((r) =>
      makeAction("recheck", {
        id: r.id,
        eventId: `${r.id}:${r.version}`,
        projectId: r.projectId,
        ticketId: r.ticketId,
        createdAt: r.createdAt,
        targetId: r.id,
        authorID: r.authorId,
      }),
    );
}

async function collectDeliveryAndReviewActions(
  ctx: InboxQueryContext,
  devSet: ReadonlySet<string>,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const wantDelivery = matchesOnly(only, ["delivery"]) && devSet.size > 0;
  const wantReview = matchesOnly(only, ["review"]);
  if (!wantDelivery && !wantReview) return [];

  let filterVerId: string | undefined;
  if (only) {
    const [cr] = await ctx.db
      .select({ verificationId: candidateReview.verificationId })
      .from(candidateReview)
      .where(eq(candidateReview.id, only.entityId))
      .limit(1);
    if (!cr) return [];
    filterVerId = cr.verificationId;
  }

  const rows = await ctx.db
    .select({
      id: candidateReview.id,
      verificationId: candidateReview.verificationId,
      ordinal: candidateReview.ordinal,
      state: candidateReview.state,
      result: candidateReview.result,
      createdAt: candidateReview.createdAt,
      completedAt: candidateReview.completedAt,
      reviewCommitSha: candidateReview.commitSha,
      changeId: change.id,
      projectId: change.projectId,
      ticketId: change.ticketId,
      headSha: change.headSha,
      cancelRequestedAt: change.cancelRequestedAt,
      sessionState: change.sessionState,
      sessionStopPending: change.sessionStopPending,
      deliveryApproval: change.deliveryApproval,
      changeApprovedReqId: change.approvedRequirementRevisionId,
      ticketApprovedReqId: ticket.approvedRequirementRevisionId,
      verState: verification.state,
      verCommitSha: verification.commitSha,
    })
    .from(candidateReview)
    .innerJoin(change, eq(change.id, candidateReview.changeId))
    .innerJoin(ticket, eq(ticket.id, change.ticketId))
    .leftJoin(verification, eq(verification.id, candidateReview.verificationId))
    .where(
      and(
        inArray(change.projectId, ctx.projectIDs),
        eq(change.state, "active"),
        filterVerId ? eq(candidateReview.verificationId, filterVerId) : undefined,
        openTicket(),
      ),
    )
    .orderBy(desc(candidateReview.ordinal));

  const latestByVer = new Map<string, (typeof rows)[number]>();
  for (const r of rows)
    if (!latestByVer.has(r.verificationId)) latestByVer.set(r.verificationId, r);
  const latest = [...latestByVer.values()];
  if (!latest.length) return [];

  const changeIds = [...new Set(latest.map((r) => r.changeId))];
  const ticketIds = [...new Set(latest.map((r) => r.ticketId))];
  const [busyChanges, openThreads, latestReqs] = await Promise.all([
    activeTurnsByScope(ctx.db, agentTurn.changeId, changeIds),
    wantDelivery
      ? ctx.db
          .select({ changeId: reviewFeedback.changeId })
          .from(reviewFeedback)
          .where(
            and(
              inArray(reviewFeedback.changeId, changeIds),
              eq(reviewFeedback.kind, "thread"),
              ne(reviewFeedback.state, "resolved"),
            ),
          )
      : Promise.resolve([]),
    wantDelivery ? latestRequirementByTicket(ctx.db, ticketIds) : Promise.resolve(new Map()),
  ]);
  const threadedChanges = new Set(openThreads.map((t) => t.changeId));
  const out: AttentionSource[] = [];

  const isDeliveryReady = (r: (typeof latest)[number]) =>
    wantDelivery &&
    r.state === "passed" &&
    devSet.has(r.projectId) &&
    r.verState === "succeeded" &&
    r.verCommitSha === r.headSha &&
    r.cancelRequestedAt === null &&
    r.sessionState === "committed" &&
    !r.sessionStopPending &&
    r.deliveryApproval?.verificationId !== r.verificationId &&
    r.ticketApprovedReqId === r.changeApprovedReqId &&
    r.ticketApprovedReqId === latestReqs.get(r.ticketId) &&
    !threadedChanges.has(r.changeId) &&
    (!only || (only.prefix === "delivery" && r.id === only.entityId));

  const isReviewIncomplete = (r: (typeof latest)[number]) =>
    wantReview &&
    r.state === "incomplete" &&
    r.reviewCommitSha === r.headSha &&
    (!only || (only.prefix === "review" && r.id === only.entityId));

  for (const r of latest) {
    if (busyChanges.has(r.changeId)) continue;
    const summary = str(asRecord(r.result)["summary"]);
    if (isDeliveryReady(r)) {
      out.push(
        makeAction("delivery", {
          id: r.id,
          projectId: r.projectId,
          ticketId: r.ticketId,
          preview: summary,
          createdAt: r.completedAt ?? r.createdAt,
        }),
      );
    }
    if (isReviewIncomplete(r)) {
      out.push(
        makeAction("review", {
          id: r.id,
          projectId: r.projectId,
          ticketId: r.ticketId,
          preview: summary,
          createdAt: r.completedAt ?? r.createdAt,
          capability: "contribute",
        }),
      );
    }
  }
  return out.slice(0, LIMIT);
}

async function collectVerificationActions(
  db: InboxTransactionDB,
  devIDs: string[],
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  let filterChangeId: string | undefined;
  if (only) {
    const [vf] = await db
      .select({ changeId: verification.changeId })
      .from(verification)
      .where(eq(verification.id, only.entityId))
      .limit(1);
    if (!vf) return [];
    filterChangeId = vf.changeId;
  }
  const rows = await db
    .select({
      id: verification.id,
      changeId: verification.changeId,
      projectId: change.projectId,
      ticketId: change.ticketId,
      state: verification.state,
      summary: verification.summary,
      updatedAt: verification.updatedAt,
      commitSha: verification.commitSha,
      headSha: change.headSha,
      meta: verification.meta,
    })
    .from(verification)
    .innerJoin(change, eq(change.id, verification.changeId))
    .innerJoin(ticket, eq(ticket.id, change.ticketId))
    .where(
      and(
        inArray(change.projectId, devIDs),
        eq(change.state, "active"),
        filterChangeId ? eq(verification.changeId, filterChangeId) : undefined,
        openTicket(),
      ),
    )
    .orderBy(desc(verification.createdAt), desc(verification.id));

  const latestByChange = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latestByChange.has(r.changeId)) latestByChange.set(r.changeId, r);
  const candidates = [...latestByChange.values()].filter(
    (r) =>
      r.state === "failed" &&
      r.commitSha === r.headSha &&
      str(asRecord(r.meta)["repairPromptedAt"]) !== null &&
      (!only || r.id === only.entityId),
  );
  if (!candidates.length) return [];
  const busyChanges = await activeTurnsByScope(
    db,
    agentTurn.changeId,
    candidates.map((c) => c.changeId),
  );
  return candidates
    .filter((c) => !busyChanges.has(c.changeId))
    .slice(0, LIMIT)
    .map((c) =>
      makeAction("verification", {
        id: c.id,
        projectId: c.projectId,
        ticketId: c.ticketId,
        preview: c.summary,
        createdAt: c.updatedAt,
      }),
    );
}

// --- Public collectors ---

export async function collectActionSources(
  ctx: InboxQueryContext,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const devIDs = scopeIDs(ctx.scopes, "develop");
  const devSet = new Set(devIDs);
  const groups = await Promise.all([
    matchesOnly(only, ["question", "requirement"])
      ? collectQuestionAndRequirementActions(ctx, devSet, only)
      : Promise.resolve([]),
    devIDs.length > 0 && matchesOnly(only, ["design"])
      ? collectDesignActions(ctx.db, devIDs, only)
      : Promise.resolve([]),
    matchesOnly(only, ["turn"]) ? collectTurnActions(ctx, only) : Promise.resolve([]),
    devIDs.length > 0 && matchesOnly(only, ["change"])
      ? collectChangeActions(ctx.db, devIDs, only)
      : Promise.resolve([]),
    matchesOnly(only, ["recheck"]) ? collectRecheckActions(ctx, devSet, only) : Promise.resolve([]),
    collectDeliveryAndReviewActions(ctx, devSet, only),
    devIDs.length > 0 && matchesOnly(only, ["verification"])
      ? collectVerificationActions(ctx.db, devIDs, only)
      : Promise.resolve([]),
  ]);
  return groups.flat();
}

export async function collectSingleSource(
  ctx: InboxQueryContext,
  parsed: ParsedInboxItemId,
): Promise<AttentionSource | null> {
  const sources = parsed.needsAction
    ? await collectActionSources(ctx, parsed)
    : await collectActivitySources(ctx, parsed);
  return sources[0] ?? null;
}
